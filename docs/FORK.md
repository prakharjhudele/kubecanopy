# srelens-freelens: Freelens UI on the srelens backend

This repository is a fork of [srelens](https://github.com/srelens/srelens) whose
desktop app serves the **Freelens** renderer UI while keeping srelens's
low-footprint Rust/Tauri backend (`apps/desktop/src-tauri` + `crates/*`).

- `crates/`, `apps/desktop/src-tauri`: srelens's Rust core and Tauri host.
  The only fork addition here is `freelens_bridge.rs` (read-only Kube API
  bridge commands) registered in `lib.rs`.
- `freelens-ui/`: the vendored Freelens monorepo (its own pnpm workspace,
  lockfile and catalog). The Electron main process is **not** used.
- `freelens-ui/srelens-renderer/`: fork-owned Vite app that builds the
  Freelens renderer bundle for the Tauri WebView (`index.html` for the root
  frame, `cluster-frame.html` for cluster view iframes).

The Tauri config (`apps/desktop/src-tauri/tauri.conf.json`) points
`frontendDist` at `freelens-ui/srelens-renderer/dist` and runs the renderer's
Vite dev server (`http://localhost:1450`) for `tauri dev`.

## How the bridge works

Freelens's renderer is **unchanged Freelens code**: the same DI container,
features, MobX stores, KubeApi/JsonApi clients and components. What changes is
the layer underneath it, which in Freelens is Electron's main process plus
`freelens-proxy`:

| Freelens expects | In this fork |
| --- | --- |
| `electron` module in the renderer | `src/shims/electron.ts` (Vite alias): `ipcRenderer` is the bridge IPC; `shell`/`webFrame`/`clipboard` are browser shims; main-only exports are `undefined` |
| Node builtins in the renderer (`assert`, `url`, `events`, `buffer`, `querystring`, `os`, `tls`) and a `process`/`Buffer` global | `src/polyfills.ts` and `src/shims/*.ts`, aliased in `vite.config.ts` |
| `ipcRenderer.invoke/send/on` channels handled by main-process features | `src/bridge/handlers.ts`: the "main-process shim", implemented in TypeScript on top of srelens capabilities (`invoke("invoke_capability", …)`), Tauri commands and `localStorage` |
| `fetch` to `https://<clusterId>.renderer.freelens.app/api-kube/…` routed by `freelens-proxy` to the cluster | `src/bridge/fetch.ts` overrides `fetchImplementationInjectionToken` and forwards the parsed Kubernetes API path to Rust commands in `apps/desktop/src-tauri/src/freelens_bridge.rs` |
| Cluster frames served from `<clusterId>.renderer.freelens.app` (a separate Electron frame with nodeIntegration) | Same-origin iframe `/cluster-frame.html?clusterId=…`; the iframe has no Tauri IPC, so `src/bridge/transport.ts` relays its `invoke`/stream requests through `window.postMessage` to the root frame |
| `clusterId` from kubeconfig-derived cluster store | Deterministic hostname-safe id derived from srelens's context key: `ctx` + 16 hex chars (`src/bridge/cluster-id.ts`) |
| `freelens-proxy` certificate, custom proxy origins | DI overrides in `src/bridge/register.ts` (`hostedClusterId`, `apiBaseServerAddress`, `clusterApiAddress`, `fetchImplementationInjectionToken`) |

### Main-process shim handlers (`src/bridge/handlers.ts`)

- **Clusters / persistent storage**: `core-persistent-storage-state` for
  `lens-cluster-store` is derived from srelens's `k8s.listContexts`; other
  stores (`lens-user-store`, hotbar, favorites, weblinks, extensions) live in
  `localStorage`. Renderer-side store updates are accepted on
  `store-sync-main:core:<name>`.
- **Catalog**: `catalog:init` publishes `catalog:items` with one
  `KubernetesCluster` entity per kubeconfig context.
- **Cluster lifecycle**: `activate-cluster` discovers the cluster's listable
  kinds via `k8s.listApiKinds`, fills `knownResources`/`resourcesToShow` and
  broadcasts `cluster-state-sync` (state is persisted in `localStorage` so
  cluster iframes see it through `initial-cluster-state-sync`);
  `deactivate-cluster` disconnects.
- **App basics**: `app-paths`, `user-directory-paths`, theme channels
  (`initial-imported-themes`, `initial-system-theme-type`), extension loader
  state (no extensions installed yet), window actions (no-ops), and benign
  no-op sinks for log/frame message channels.

### Kube API bridge (Rust, `apps/desktop/src-tauri/src/freelens_bridge.rs`)

All commands use srelens's shared `ClientCache` (the same kubeconfig
credentials, exec plugins and OIDC handling every capability uses) and only
ever issue **read-only** requests:

| Tauri command | Purpose | Renderer mapping |
| --- | --- | --- |
| `freelens_kube_get` | `GET` any `/api/…` or `/apis/…` path (list or single object); non-2xx answers come back as `{status, body}` Kubernetes `Status` objects | Any non-watch, non-log `/api-kube` request |
| `freelens_kube_watch` / `freelens_kube_watch_stop` | Generic kube-rs `watcher` over the parsed API path (label/field selectors supported); frames `{type: ADDED\|MODIFIED\|DELETED, object}`, `ERROR` ends the stream so Freelens reconnects | `?watch=true` requests, streamed as NDJSON into a `ReadableStream` |
| `freelens_pod_logs` | One-shot pod log read (`container`, `previous`, `timestamps`, `tailLines`, `sinceSeconds`, `sinceTime`) | Non-follow `…/pods/<pod>/log` requests |
| `freelens_kube_logs` / `freelens_kube_logs_stop` | Follow-mode pod log stream (`{kind: chunk\|end\|error}` frames) | `…/pods/<pod>/log?follow=true` |

Writes (`POST`/`PUT`/`PATCH`/`DELETE`) are **not** proxied: the fetch bridge
answers them with HTTP 501. Mutating actions are meant to go through srelens
capabilities (`k8s.applyManifest`, `k8s.deleteResource`, `k8s.scale`,
`k8s.rolloutRestart`, …) so they stay audited and confirmation-gated, and be
wired feature by feature in the bridge.

Vendored Freelens changes (kept minimal, marked `srelens-freelens fork`):

- `packages/core/src/common/utils/cluster-id-url-parsing.ts`:
  `getClusterFrameUrl` returns `/cluster-frame.html?clusterId=…` instead of a
  `<clusterId>.<proxy host>` URL.
- `freelens/package.json`, `packages/core/package.json`: engines accept Node 26
  as well as 24.

Other fork-touched files outside the renderer:

- `apps/desktop/src-tauri/Cargo.toml`: adds `http`, `futures` and `kube` as
  direct dependencies for `freelens_bridge.rs` (all were already in the
  workspace dependency graph).
- `crates/server/Cargo.toml`, `crates/server/src/bin/srelens-server.rs`:
  jemalloc stays enabled for every non-MSVC Unix target but is skipped for
  Windows GNU toolchains too, where `tikv-jemalloc-sys` cannot build;
  behaviour on MSVC Windows and on Unix is unchanged.

## What works (first milestone: vertical slice)

Verified in the browser harness (see below) with a mocked backend, and wired
end-to-end to Rust commands for real clusters:

1. **App shell**: Freelens welcome screen, top bar, hotbar, status bar.
2. **Cluster list**: catalog page lists the kubeconfig contexts discovered by
   srelens (`k8s.listContexts`), with distribution labels.
3. **Cluster view**: clicking a cluster activates it
   (`k8s.listApiKinds`), opens the cluster-frame iframe, and renders the
   Freelens cluster sidebar (Favorites, Workloads, Network, Namespaces, Events,
   Helm, …), namespace picker and tabs.
4. **Resource lists**: Pods, Deployments, Daemon Sets, Replica Sets, etc. use
   Freelens's `KubeApi` list + watch over the fetch bridge; counts, columns,
   ages and statuses are real cluster data.
5. **Resource detail**: clicking a pod opens the Freelens detail drawer
   (labels, status, node, IPs, conditions, containers, events, …); YAML and
   logs views use the same bridged KubeApi.
6. **Pod logs**: non-follow reads through `freelens_pod_logs`, follow streams
   through `freelens_kube_logs`.

Because the bridge is generic over Kubernetes API paths, every read-only
Freelens list/detail/YAML screen using `KubeApi`/`KubeJsonApi` works the same
way without per-kind code.

## Not bridged yet (roadmap)

- **Mutations** (edit/apply, delete, scale, cordon/drain, rollout restart, …):
  map to srelens capabilities with srelens's confirmation/audit model.
- **`/api/*` proxy routes**: Prometheus/metrics panel, Helm chart repository
  proxy, extension installs.
- **Streaming tool windows**: pod exec terminal, attach, port-forward, local
  terminal (srelens already has `start_pod_exec`, `start_port_forward`,
  `start_terminal` Tauri commands / managers to map onto Freelens's
  `/api-kube` upgrade routes and `/api` WebSocket protocol).
- **Extensions**: extension discovery/install/loading and the extension API
  host (currently the loader is told there are zero installed extensions).
- **Cluster management**: add/paste kubeconfig, delete contexts, cluster
  settings persistence (srelens capabilities exist for adding/deleting
  contexts: `k8s.deleteContext`, files commands `save_pasted_kubeconfig`).
- **Preferences**: stores persist in `localStorage` only; wiring them to
  srelens settings/capabilities would make preferences shared across windows
  and with the backend.
- **Helm**: Helm UI screens render; reads need `k8s.listHelmReleases` /
  `k8s.getHelmRelease` mapped onto Helm API paths, writes onto
  `k8s.helmInstall/Upgrade/Rollback/Uninstall`.
- **Multi-window / tray / deep links / menus**: window actions are no-ops.
- **User-facing error reporting for unbridged channels**: unknown channels log
  once (`[bridge] no handler for …`) and reject; they show up in Freelens's
  error notifications or console.

## Development

Prerequisites: Node 24 or 26, the pnpm version in `freelens-ui/package.json`
(pnpm switches to it automatically), and the Tauri/Rust prerequisites for the
desktop host (stable Rust; on Windows MSVC or a GNU toolchain with MinGW).

```sh
# 1. Frontend dependencies (vendored Freelens workspace + the fork renderer)
cd freelens-ui
pnpm install
cd ..

# 2. Renderer only: build, typecheck, tests
pnpm -C freelens-ui/srelens-renderer build      # -> freelens-ui/srelens-renderer/dist
pnpm -C freelens-ui/srelens-renderer typecheck
pnpm -C freelens-ui/srelens-renderer test

# 3. Desktop app (Tauri host serving freelens-ui/srelens-renderer)
pnpm install                       # repository root: srelens workspace deps (@tauri-apps/cli, ...)
pnpm tauri dev                     # runs tauri dev; beforeDevCommand starts the renderer Vite server
```

The srelens root scripts and workspace remain in place; the srelens React UI
in `apps/desktop/src` and `packages/ui-next` is still present but is no longer
the Tauri app's frontend. The Tauri backend, capabilities, CLI (`srectl`) and
MCP server are untouched by the fork apart from the bridge module.

### Browser harness (no Tauri required)

The renderer bundle runs in a plain browser against a mocked bridge backend,
which is how the shell and cluster-frame flows are checked without a cluster.
The harness lives outside the repository (a scratch Playwright script that
serves `srelens-renderer/dist`, injects
`globalThis.__SRELENS_BRIDGE_MOCK__ = { invoke, listen }`, and answers the
prompted Tauri commands: `invoke_capability` for `k8s.listContexts` /
`k8s.listApiKinds`, `freelens_kube_get` with Kubernetes list objects,
optionally `freelens_kube_watch`). Set
`globalThis.__SRELENS_BRIDGE_DEBUG__ = true` to log every bridged fetch
request.

Useful checks in the harness: welcome screen renders; Catalog lists the
context; clicking it opens the cluster frame; Pods tab lists pods; clicking a
pod opens its detail drawer.

## Security notes

- The bridge never exposes arbitrary file system, process or network access to
  the renderer beyond what the bridge commands implement: `freelens_kube_get`
  only accepts relative `/api/` or `/apis/` paths, refuses traversal/absolute
  URLs, and is read-only. Cluster credentials stay in the Rust backend; the
  WebView never sees tokens or kubeconfig contents (except what a cluster's
  own API returns).
- srelens's ungated Secret redaction does not apply to the raw Kube API
  bridge: a Secret read through `freelens_kube_get` returns the API server's
  full object, exactly as Freelens displays it. Do not route untrusted callers
  (MCP/agents) through this command; it is the desktop UI's own cluster
  connection. When writes and sensitive actions are bridged, route them
  through srelens capabilities (`k8s.getSecret`, `k8s.applyManifest`, …) so
  audit and consent gating apply.
