# KubeCanopy: Freelens UI on the srelens backend

This repository is **KubeCanopy**, an independent fork of
[srelens](https://github.com/srelens/srelens) whose desktop app serves the
**Freelens** renderer UI while keeping srelens's low-footprint Rust/Tauri
backend (`apps/desktop/src-tauri` + `crates/*`). The desktop UI is therefore
the real Freelens UI — its look, navigation and workflows — not the srelens
React UI in `apps/desktop/src` and `packages/ui-next`. The fork ships under its own
product name, binary (`kubecanopy`), bundle identifier
(`io.github.kubecanopy.desktop`), deep-link scheme (`kubecanopy`) and icons;
upstream attribution and MIT licence texts are in `NOTICE.md` and `LICENSES/`.

- `crates/`, `apps/desktop/src-tauri`: srelens's Rust core and Tauri host.
  The fork additions here are `freelens_bridge.rs` (Kube API, Prometheus and
  Helm bridge commands) registered in `lib.rs`, and the extra frontend
  dependencies in the desktop crate's `Cargo.toml`.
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
| `ipcRenderer.invoke/send/on` channels handled by main-process features | `src/bridge/handlers.ts` and `src/bridge/helm-ipc.ts`: the "main-process shim", implemented in TypeScript on top of srelens capabilities (`invoke("invoke_capability", …)`), Tauri commands and `localStorage` |
| `fetch` to `https://<clusterId>.renderer.freelens.app/api-kube/…` routed by `freelens-proxy` to the cluster | `src/bridge/fetch.ts`: GETs go to Rust bridge commands; writes go to srelens capabilities (`src/bridge/mutations.ts`) |
| `fetch` to `https://<clusterId>.renderer.freelens.app/api/…` (old freelens-proxy main routes) | `src/bridge/proxy-api.ts`: port-forward, metrics and Helm routes over srelens commands/capabilities and the local `helm` CLI |
| Cluster frames served from `<clusterId>.renderer.freelens.app` (a separate Electron frame with nodeIntegration) | Same-origin iframe `/cluster-frame.html?clusterId=…`; `src/bridge/transport.ts` relays its `invoke`, listener and stream requests through `window.postMessage` to the root frame. Tauri can inject `__TAURI_INTERNALS__` into the iframe, but channel callbacks registered there are unreachable: Rust delivers `Channel` frames via the webview's main frame, so `hasTauri()` is false inside cluster frames |
| `clusterId` from kubeconfig-derived cluster store | Deterministic hostname-safe id derived from srelens's context key: `ctx` + 16 hex chars (`src/bridge/cluster-id.ts`) |
| WebSocket shell terminal (`TerminalApi` → `/api?shellToken=…`) | `src/bridge/terminal.ts`: `BridgeTerminalApi` runs `start_pod_exec`/`start_terminal` sessions and feeds their Channel frames into Freelens's `TerminalApi` event protocol |
| `freelens-proxy` certificate, custom proxy origins | DI overrides in `src/bridge/register.ts` (`hostedClusterId`, `apiBaseServerAddress`, `clusterApiAddress`, `fetchImplementationInjectionToken`, `createTerminalApiInjectable`, `createStandaloneTerminalApiInjectable`) |
| Browser save dialog (`openSaveFileDialogInjectable`) | `src/bridge/save-file.ts`: native Save dialog + write through `save_text_file` (text) or `save_bytes_file` (binary); Tauri ignores the renderer's blob `<a download>` |

### Main-process shim handlers

Freelens runs each cluster view in its own Electron WebContents; the main
process pushes host messages (`cluster-state-sync`, `catalog:items`, store
updates) to every renderer. Here cluster views are same-origin iframes in one
Tauri WebView, each with its own IPC shim, so `emitFromHost` in the root
frame also posts each host message to child frames (and child frames dispatch
received host messages to their own `ipcRenderer.on` listeners). Without
that broadcast a cluster frame that finished booting before activation
completed never saw `cluster-state-sync`: its `hostedCluster.ready` stayed
false, `initClusterFrame` waited forever, and the frame stayed blank even
though activation succeeded. If activation finishes before the frame boots,
its `initial-cluster-state-sync` reads the state already persisted in
`localStorage`.

- **Clusters / persistent storage**: `core-persistent-storage-state` for
  `lens-cluster-store` is derived from srelens's `k8s.listContexts`; other
  stores (`lens-user-store`, hotbar, favorites, weblinks, extensions) live in
  `localStorage`. Renderer-side store updates are accepted on
  `store-sync-main:core:<name>`.
- **Catalog**: `catalog:init` publishes `catalog:items` with one
  `KubernetesCluster` entity per kubeconfig context plus Freelens's DI-registered
  General entities (Welcome Page, Catalog, Terminal, Extensions, Preferences).
  Each cluster carries `labels.distro` and `labels.file` (the source kubeconfig
  path with the home directory abbreviated to `~`, as Freelens's kubeconfig
  catalog source does), so the catalog's Labels column shows where the cluster
  came from.
  Those app entities are what the catalog's General category lists and what the
  hotbar's default pinned Welcome Page / Catalog icons run; without them the
  icons render disabled and clicks do nothing.
- **Shared core stores**: a `store-sync-main:core:<name>` update in any frame is
  persisted and re-emitted as `store-sync-renderer:core:<name>`. Updates made
  inside a cluster frame are relayed through the root frame to every other
  frame (Freelens main pushes store changes to each WebContents), so "Add to
  Hotbar" in a cluster frame updates the root frame's hotbar and vice versa.
- **Cluster lifecycle**: `activate-cluster` discovers the cluster's listable
  kinds via `k8s.listApiKinds` and fills `knownResources`/`resourcesToShow`.
  Discovery tries aggregated discovery first (two requests); when that is
  unavailable or fails it follows Freelens's classic discovery: `/api` and
  `/apis` are retried, then each group's resource list is fetched
  concurrently (limit 5) with its own 30 s cap, and a failing group only drops
  that group's kinds. The bridge broadcasts `cluster-state-sync` (and persists
  the state in `localStorage` for `initial-cluster-state-sync`). If discovery
  fails outright, the built-in resource list is used so the frame still has
  routes and a sidebar, and the error banner explains what failed.
  Successful discovery is cached per cluster for five minutes (cleared by
  kubeconfig changes), so reopening a cluster does not repeat the API
  round-trips. `deactivate-cluster` disconnects.
- **Helm**: `list-helm-releases` / `get-helm-release` map to
  `k8s.listHelmReleases` / `k8s.getHelmRelease` (release Secrets, no helm
  binary needed); repository preference channels list/remove local Helm
  repositories through bridge commands and add repositories through the
  `k8s.helmRepoAdd` capability.
- **Renderer broadcast**: `ipc:broadcast-main` mirrors Electron main's
  `broadcastMessage`: the message is delivered once to every frame (the root
  dispatches locally and posts to child frames; a cluster iframe relays to the
  root without a local echo). This is what makes the catalog / cluster context
  menu's `renderer:navigate` actions work — **Settings** opens
  `/entity/<clusterId>/settings` and **Disconnect** returns to `/catalog`.
- **App basics**: `app-paths`, `user-directory-paths`, theme channels
  (`initial-imported-themes`, `initial-system-theme-type`), extension loader
  state (no extensions installed yet), window actions (no-ops), and benign
  no-op sinks for log/frame message channels.

### Kube API bridge (Rust, `apps/desktop/src-tauri/src/freelens_bridge.rs`)

All cluster commands use srelens's shared `ClientCache` (the same kubeconfig
credentials, exec plugins and OIDC handling every capability uses). Read
requests use Freelens's 30 s default request budget at minimum rather than
srelens's 8 s single-call budget, so a slow cluster's list is not cut off.

Performance choices on the read path:

- **GET responses stay raw JSON.** `freelens_kube_get` uses
  `Client::request_text` and returns the API server's JSON as text; the fetch
  bridge puts that text straight into the `Response`. Large ConfigMap, Pod and
  Deployment lists are parsed once by Freelens's `response.json()` instead of
  being parsed into a Rust `Value`, re-serialised, stringified in JS and parsed
  again.
- **Watches resume from the list's resourceVersion.** `freelens_kube_watch`
  reads `resourceVersion` from the watch URL and calls `Api::watch` from that
  version. It sends only changes after the loaded list instead of running a
  second full list (the old `watcher` path replayed every object as `ADDED`).
  On the API server's watch timeout it silently reconnects from the last seen
  version; a Kubernetes `ERROR` event (for example 410 Gone) is forwarded so
  Freelens reloads and retries.
- **Watch events use raw NDJSON lines.** The watch command sends string frames
  (`D` + raw event JSON, `E` + stream error, `C` + clean end) and the fetch
  bridge appends them to the NDJSON stream without parsing and re-stringifying
  every event in JS.

When a cluster request or kubeconfig lookup fails, the bridge shows the error
(status, path, server URL and the full Kubernetes/bridge cause chain) in a
dismissible banner in the affected page and logs it to
`globalThis.__KUBECANOPY_BRIDGE_ERRORS__`, so a failed list or watch is not
mistaken for an empty cluster. As kubectl does, cluster connections bypass an
`HTTPS_PROXY` from the environment for loopback and `NO_PROXY` destinations;
an explicit kubeconfig `proxy-url` is still honored. When a request fails
with a TLS certificate verification failure (for example `BadSignature`,
`UnknownIssuer` or an expired certificate), the bridge automatically skips TLS
verification for that cluster context: the per-context choice is stored in
`localStorage`, pushed to Rust (whose `freelens_set_tls_insecure` invalidates
that context's cached client), and the failed discovery/list/log request is
retried once without a button click. A dismissible notice explains that TLS
verification is off for the cluster and offers **Verify TLS again**; clusters
whose certificates verify keep normal TLS checking.

| Tauri command | Purpose | Renderer mapping |
| --- | --- | --- |
| `freelens_kube_get` | `GET` any `/api/…` or `/apis/…` path (list or single object); body is raw JSON text; non-2xx answers come back as `{status, body}` Kubernetes `Status` JSON text | Any non-watch, non-log `/api-kube` GET, including `…/scale` |
| `freelens_kube_watch` / `freelens_kube_watch_stop` | kube-rs `Api::watch` over the parsed API path (label/field selectors and the list's `resourceVersion` supported), reconnecting on watch timeout; string frames `D` + `{type: ADDED\|MODIFIED\|DELETED, object}` JSON, or `D` + `{type: ERROR, object: Status}` then `C`, or `E` + message | `?watch=true` requests, streamed as NDJSON into a `ReadableStream` |
| `freelens_pod_logs` | One-shot pod log read (`container`, `previous`, `timestamps`, `tailLines`, `sinceSeconds`, `sinceTime`) | Non-follow `…/pods/<pod>/log` requests |
| `freelens_kube_logs` / `freelens_kube_logs_stop` | Follow-mode pod log stream (`{kind: chunk\|end\|error}` frames) | `…/pods/<pod>/log?follow=true` |
| `freelens_prometheus_range` | Prometheus `query_range` through the Kubernetes API server's Service proxy (`/api/v1/namespaces/<ns>/services/<svc>:<port>/proxy/api/v1/query_range`), returning Prometheus's own JSON | `POST /api/metrics` queries after `k8s.prometheusDiscover` picks a backend |
| `freelens_helm_repo_list` | `helm repo list -o json` | `get-helm-active-list-repositories` IPC channel (Preferences → Helm) |
| `freelens_helm_repo_charts` | `helm search repo --versions -o json`, grouped into Freelens's `{repo: {chart: [rawChart, …]}}` shape | `GET /api/v2/charts` and `…/versions` |
| `freelens_helm_show` | `helm show values\|readme <repo>/<chart> [--version <v>]` | `GET /api/v2/charts/:repo/:chart/values\|readme` |
| `freelens_helm_repo_remove` | `helm repo remove <name>` | `remove-helm-repository-channel` IPC channel |

### Mutations: through srelens capabilities, never a raw write proxy

Freelens's KubeApi writes are parsed by `src/bridge/mutations.ts` and mapped
onto registered srelens capabilities. `invoke_capability` records mutating
calls in srelens's audit trail; Freelens's own confirm/scale/edit dialogs are
the confirmation step in front of them. Capability failures are turned back
into Kubernetes `Status` responses with best-effort HTTP status codes.

| Freelens request | srelens capability | Notes |
| --- | --- | --- |
| `DELETE /api-kube/…/<resource>/<name>` | `k8s.deleteResource` | Kind/group/version/plural resolved from cached `k8s.listApiKinds` discovery; custom resources pass their GVK/plural |
| `POST …/pods/<name>/eviction` | `k8s.evictPod` | Pod eviction (respects PodDisruptionBudgets) |
| `PATCH …/<workload>/<name>/scale` | `k8s.scale` | Body `spec.replicas`; answers with an `autoscaling/v1` `Scale` object |
| `PATCH …/<workload>/<name>` with Freelens's `kubectl.kubernetes.io/restartedAt` template annotation patch | `k8s.rolloutRestart` | Returns the refreshed workload object |
| `PATCH /api/v1/nodes/<name>` with `{spec:{unschedulable}}` | `k8s.cordonNode` | Cordon / uncordon from the node menu |
| `PUT` full object, or `POST` collection | `k8s.applyManifest` | Manifest serialized as YAML; field conflicts come back as HTTP 409 with the conflict message; the refreshed object is fetched for the response |
| `PATCH` object with an RFC 6902 JSON Patch array (Freelens's YAML editor save) | `k8s.patchResource` | Sends the operations as `application/json-patch+json` to the API server, matching Freelens; fields owned by another manager (for example `kubectl-client-side-apply`) update without a server-side-apply conflict, and the updated object is returned |

Other partial patches (for example arbitrary label/finalizer merge patches),
the Pod `/resize` subresource, and unimplemented routes answer HTTP 501 with
an explicit message instead of being approximated. The JSON Patch capability
redacts its `operations` payload in the audit trail because operation values
can carry Secret data.

### `/api/*` proxy routes

- **Port-forward** — `GET/POST/DELETE /api/pods/port-forward/<ns>/<kind>/<name>`
  map to `list_forwards`, `start_port_forward` and `stop_port_forward`.
  `kind` is normalized to `Pod` / `Service`; `port` is the remote port;
  `forwardPort=0` asks for an ephemeral local port. Existing forwards are
  found via `list_forwards` (and a per-frame map for forwards started this
  session), so saved forwards reattach after a reload. srelens binds loopback
  only, so Freelens's custom listen-address option is ignored.
- **Metrics** — `GET /api/metrics/providers` reports one synthetic provider
  (`srelens`, auto-detected). `POST /api/metrics` accepts a PromQL string, an
  array of strings, or Freelens's `{metricName: opts}` map. Object queries are
  turned into PromQL with Freelens's own Helm-style query builder
  (`getHelmLikeQueryFor` from `@freelensapp/prometheus`, reused through the
  `@freelens-prometheus` alias); the backend comes from
  `k8s.prometheusDiscover` (first candidate, cached briefly) and each query
  runs through `freelens_prometheus_range`. With no Prometheus discovered the
  route answers `{}` like Freelens's own route; a partially failing query set
  substitutes empty matrices and an all-failing set answers `{}`.
- **Helm releases** — `POST /api/v2/releases`, `PUT/DELETE
  /api/v2/releases/:namespace/:name`, `PUT …/rollback` map to
  `k8s.helmInstall`, `k8s.helmUpgrade`, `k8s.helmUninstall` and
  `k8s.helmRollback`. A missing release name on install gets a generated
  DNS-safe name because the capability requires one. `GET …/values` and
  `…/history` read `k8s.getHelmRelease` (`valuesYaml` /
  `computedValuesYaml` and the revision history). `forceConflicts` and
  server-side-apply toggles are not forwarded (the capability runs plain
  `helm install/upgrade`).
- **Helm charts** — `GET /api/v2/charts` and `…/versions` come from
  `freelens_helm_repo_charts` (versions sorted newest-first in the bridge);
  `…/values` and `…/readme` come from `freelens_helm_show`.
  `helm search repo` does not provide a chart creation timestamp, so the raw
  charts carry `1970-01-01T00:00:00Z` as `created` (Freelens's chart schema
  requires a non-empty string).

### Terminals (`src/bridge/terminal.ts`)

`BridgeTerminalApi` subclasses Freelens's `TerminalApi` and replaces the
WebSocket connection; the DI factories `createTerminalApiInjectable` and
`createStandaloneTerminalApiInjectable` are overridden to build it.

- **Pod Shell** (query `type=pod-exec`, namespace, pod, container, optional
  `os=windows`) → `start_pod_exec` with `shell: "powershell"` for Windows
  pods and `null` (srelens's interactive bash/sh fallback) otherwise. Channel
  `exec:out:<channel>` / `exec:exit:<channel>` frames become
  `TerminalApi` stdout/status/close events; stdin and resize go to
  `exec_input` / `exec_resize`; closing or destroying the tab calls
  `exec_close`.
- **Local terminal** (cluster frame plain terminal tab, or the standalone
  Terminal page) → `start_terminal` with the current context, and
  `terminal_input` / `terminal_resize` / `terminal_close` for I/O.
- **Not supported** — pod attach, debug-container, node shell and node-drain
  tabs show a sticky error status in the terminal tab and do not open a
  session.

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

## What works

Verified in the browser harness (see below) with a mocked backend, and wired
end-to-end to Rust commands/capabilities for real clusters:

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
5. **Resource detail**: clicking a pod or deployment opens the Freelens detail
   drawer (labels, status, node, IPs, conditions, containers, events, …); YAML
   and logs views use the same bridged KubeApi.
6. **Pod logs**: non-follow reads through `freelens_pod_logs`, follow streams
   through `freelens_kube_logs`; the log dock's **Download → Visible logs / All
   logs** use the native Save dialog and Rust write (`save_text_file`) via an
   override of Freelens's `openSaveFileDialogInjectable` (the default blob
   `<a download>` is ignored in a Tauri WebView).
7. **Mutations**: deleting a pod, scaling a deployment, restarting a
   deployment/statefulset/daemonset, cordoning a node, evicting a pod, and
   saving edited YAML all call the matching srelens capability (see the table
   above).
8. **Pod shell and local terminal**: the Pod Shell menu opens a working xterm
   session through `start_pod_exec`; the standalone/local terminal uses
   `start_terminal`.
9. **Port-forward**: forwarding a pod container port starts a srelens
   port-forward, updates the Freelens port button, and stops it again.
10. **Metrics**: pod/container/resource graphs query the discovered in-cluster
    Prometheus through `k8s.prometheusDiscover` +
    `freelens_prometheus_range` and the reused Freelens PromQL builders.
11. **Helm releases**: Releases list, release detail (values, notes, resources,
    history) and install/upgrade/rollback/uninstall routes.
12. **Helm charts**: Charts list, chart detail (versions, README, default
    values) and repository list/add/remove from Preferences, using the local
    `helm` CLI where srelens has no capability.
13. **Add clusters from kubeconfig**: the Freelens Add Cluster page parses and
    validates pasted YAML in the renderer, saves it through
    `save_pasted_kubeconfig` into the managed kubeconfigs folder, and refreshes
    the catalog. Monaco runs with `editContext: false` because the WebView's
    EditContext input path dropped paste events. The `process` shim also leaves
    `versions.node`/`versions.electron` unset: Monaco treats a process with a
    string `versions.node` as native Electron and binds Ctrl+C/V to its native
    clipboard actions, which cannot read the WebView2 clipboard. Without them
    Monaco takes its web path and native textarea copy/paste works.
14. **Sync kubeconfig folder(s)/file(s)**: the catalog add menu opens a native
    picker (`freelens_pick_paths`); selected entries persist in the
    `lens-user-store` preference and are expanded by
    `freelens_expand_kubeconfig_paths` into the additional `paths` passed to
    `k8s.listContexts`. Folder discovery validates each file's content rather
    than its extension, so valid kubeconfigs with custom names such as
    `*.kfg` / `*.config` are picked up just like `config` / `*.yaml`
    (Freelens also keys folder sync on content). Files are decoded like
    Freelens's kubeconfig reader: UTF-8, UTF-8 with BOM, and UTF-16 LE/BE with
    BOM (Windows PowerShell 5.1 `>` redirection writes UTF-16 LE); dotfiles
    and Freelens's ignored metadata/editor/backup names are skipped. The host watcher
    scans synced folders and direct synced files and emits
    `kubeconfig-changed` when files appear, refresh, or disappear. With no
    stored sync preference the whole `~/.kube` folder is synced (Freelens's
    production default), so a kubeconfig added there while the app runs is
    discovered by the watcher and appears without a restart; an explicitly
    emptied sync list syncs nothing.
15. **Window actions and the hamburger menu**: minimize/maximize/close requests
    (including double-clicking the Freelens top bar) go to the host through
    `freelens_window_action`; the hamburger opens a native Tauri popup menu
    with Back, Forward, Reload, Toggle Full Screen, Toggle Developer Tools and
    Close Window. The KubeCanopy window keeps its native OS title bar, so the
    renderer's own minimize/maximize/close buttons are hidden to avoid a second
    set.
16. **Hotbar and catalog shortcuts**: the default Welcome Page and Catalog
    hotbar icons run the real General entities; adding/removing a cluster from
    the catalog pin or the cluster-sidebar menu updates the root hotbar from
    either frame, and pinned icons navigate back to their entity. Catalog rows
    show `labels.file` (kubeconfig path with `~` home); the row's three-dot
    **Settings** item opens the entity settings page, and **Disconnect** returns
    to the catalog.
17. **Automatic TLS fallback**: certificate-verification failures on a cluster
    context automatically switch that context to insecure TLS, invalidate the
    cached Rust client, retry once, and persist the choice; a notice in the
    error banner says TLS verification was skipped and offers **Verify TLS
    again**. No manual click is needed to connect.
18. **Security view**: a per-cluster **Security** sidebar item (`/security`)
    backed by the read-only `k8s.securityOverview` capability. The **Images**
    tab reads Trivy Operator `VulnerabilityReport` resources
    (`aquasecurity.github.io/v1alpha1`), showing severity totals per
    workload/container image with expandable CVE details and fixed counts;
    when Trivy Operator is absent it shows setup guidance and keeps the
    built-in checks available. Failed checks from Trivy `ConfigAuditReport`
    and `RbacAssessmentReport` are merged into the **Posture** tab alongside
    built-in posture checks over workload pod templates (privileged
    containers, added capabilities, host namespaces, HostPath volumes, root
    and privilege-escalation settings, unpinned image tags) and RBAC
    (wildcard rules, escalate/bind/impersonate verbs, pod exec/attach,
    Secret reads, RBAC writes, cluster-admin and broad-group bindings). Every
    source is best-effort: unreadable sources become warnings and the other
    findings still render. Severity cards filter the active tab and search is
    client-side.

Because the read bridge is generic over Kubernetes API paths, every read-only
Freelens list/detail/YAML screen using `KubeApi`/`KubeJsonApi` works the same
way without per-kind code.

## Not bridged yet (roadmap)

- **Remaining mutations**: arbitrary partial merge/strategic patches, Pod
  `/resize` subresource, Pod force-delete from the delete dialog (the delete
  options are ignored; the capability uses default deletion), and any write
  action without a capability mapping yet. Other partial patches answer 501.
- **Remaining terminals**: pod attach, debug containers, node shells (debug
  pods), node drain tabs. Only pod exec and local host terminals are bridged.
- **Metrics configuration**: cluster Prometheus preferences (custom
  service/URL, bearer token, prefix, GET/POST choice, provider kind) are not
  read; the bridge always picks the first `k8s.prometheusDiscover` candidate.
  The provider list is one synthetic entry.
- **Helm details**: repository TLS/credential options are refused by the
  `add-helm-repository-channel` handler (the capability only takes name/URL);
  chart `created` timestamps are placeholders; `forceConflicts` /
  server-side-apply flags are ignored; repositories are not automatically
  `helm repo update`d when listed; chart search/install from a repository that
  is not configured locally depends on the user's Helm setup.
- **Other `/api/*` routes**: `/api/stack` (old resource applier),
  `/api/kubeconfig/service-account/…`, extension installs and any route not
  listed above answer 501.
- **Extensions**: extension discovery/install/loading and the extension API
  host (currently the loader is told there are zero installed extensions).
- **Cluster management**: deleting contexts (`k8s.deleteContext`) and cluster
  settings persistence are not wired yet. Adding from pasted kubeconfig and
  syncing kubeconfig folders/files work; the Tauri dialog has no combined
  file+folder mode, so the macOS "Sync kubeconfig(s)" item picks files (use
  Preferences for a folder).
- **Preferences**: stores persist in `localStorage` only; wiring them to
  srelens settings/capabilities would make preferences shared across windows
  and with the backend.
- **Multi-window / tray / deep links / full application menu**: window actions
  and the hamburger popup are bridged; the full Freelens File/Edit/Help
  application menu, tray integration and multi-window management are not.
- **User-facing error reporting for unbridged channels**: unknown channels log
  once (`[bridge] no handler for …`) and reject; they show up in Freelens's
  error notifications or console.
- **WebDriver smoke suite**: the inherited smoke test drives the srelens React
  UI (vault passphrase, srelens navigation labels), so it is skipped in
  `.github/workflows/ci.yml` until a Freelens-UI smoke suite replaces it. The
  `frontend` CI job builds, typechecks and tests the Freelens renderer.

## Fork identity, releases and licences

- **Identity**: product name `KubeCanopy`, main binary `kubecanopy`, bundle
  identifier / config directory `io.github.kubecanopy.desktop`, deep-link
  scheme `kubecanopy`, publisher "KubeCanopy contributors". The window title,
  renderer welcome screen, macOS menu, log file name and Linux desktop entry
  use the new name; KubeCanopy icons live in
  `apps/desktop/src-tauri/icons/` (SVG source `icons/icon.svg`).
- **Auto-update is disabled**: the srelens updater plugin, endpoints and
  signing key were removed. `update_check` / `update_install` return a clear
  "disabled" error; releases are plain GitHub Release assets built by
  `.github/workflows/release.yml` for macOS (arm64/x64), Windows x64 and Linux
  x64. See [`RELEASING.md`](../RELEASING.md) for tagging, optional signing
  secrets and the output asset list.
- **Licences and notices**: root `LICENSE` (srelens MIT) and
  `freelens-ui/LICENSE` (Freelens/OpenLens MIT) are kept unchanged;
  `LICENSES/` holds copies for packaging, `NOTICE.md` records attribution and
  trademark notes. Tauri bundles these files into the app's `licenses/`
  resource directory, and the release job attaches them to the GitHub Release.
- Removed upstream-only publish workflows (`aur-publish.yml`,
  `homebrew-publish.yml`) so a fork never attempts to publish to srelens's AUR
  or Homebrew channels.

## Development

Prerequisites: Node 24 or 26, the pnpm version in `freelens-ui/package.json`
(pnpm switches to it automatically), the Tauri/Rust prerequisites for the
desktop host (stable Rust; on Windows MSVC or a GNU toolchain with MinGW), and
`helm` on `PATH` for chart browsing and release lifecycle capabilities.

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
the Tauri app's frontend, so the app looks and behaves like Freelens rather
than srelens. The Tauri backend, capabilities, CLI (`srectl`) and MCP server
are untouched by the fork apart from the bridge module.

### Browser harness (no Tauri required)

The renderer bundle runs in a plain browser against a mocked bridge backend,
which is how the shell and cluster-frame flows are checked without a cluster.
The harness lives outside the repository (a scratch Playwright script that
serves `srelens-renderer/dist`, injects
`globalThis.__SRELENS_BRIDGE_MOCK__ = { invoke, listen }`, and answers the
prompted Tauri commands: `invoke_capability` for capability calls such as
`k8s.listContexts`, `k8s.listApiKinds`, `k8s.prometheusDiscover` and the
mutation capabilities; `freelens_kube_get` / `freelens_kube_watch` with
Kubernetes objects; `freelens_pod_logs`; `freelens_prometheus_range`;
`freelens_helm_*`; and the forward/terminal commands). Set
`globalThis.__SRELENS_BRIDGE_DEBUG__ = true` to log every bridged fetch
request.

Flows checked in the harness: welcome screen renders; Catalog lists the
context; clicking it opens the cluster frame; Pods and Deployments list;
detail drawers render; pod/container metrics charts render from mocked
Prometheus data; Pod Shell opens an xterm session, echoes typed input and
records `exec_input`; port-forward starts and stops from the pod detail;
Deployment scale/restart/edit-save and Pod delete record the matching
capability calls; Helm Releases and Charts lists/details render from the
bridged routes.

## Security notes

- The read bridge never exposes arbitrary file system, process or network
  access to the renderer beyond what the bridge commands implement:
  `freelens_kube_get` only accepts relative `/api/` or `/apis/` paths,
  refuses traversal/absolute URLs, and is read-only. Cluster credentials stay
  in the Rust backend; the WebView never sees tokens or kubeconfig contents
  (except what a cluster's own API returns).
- Mutating cluster requests go through `invoke_capability`, which calls the
  registry's `invoke_audited` path, so edits, deletes, scales, restarts,
  evictions, cordons and Helm install/upgrade/rollback/uninstall are recorded
  in srelens's audit trail. Confirmation is Freelens's renderer dialog; the
  host-level consent gate is not in front of `invoke_capability` (the Tauri
  bridge passes `"auto"` as the decision).
- Pod exec and local terminals are interactive streams owned by the calling
  window through srelens's `start_pod_exec` / `start_terminal` commands; a
  local terminal is a shell on this machine (the same thing srelens's own
  desktop terminal offers). Attach/debug/node/drain terminals stay disabled.
- Letting the user call `update_check` / `update_install`: both
  commands return a "disabled in this build" error. There is no updater plugin,
  endpoint or signing key and no background update check.
- Local Helm commands (`freelens_helm_repo_list`, `freelens_helm_repo_charts`,
  `freelens_helm_show`) are read-only invocations of the user's `helm`;
  `freelens_helm_repo_remove` edits the user's local Helm repository config
  and is not a cluster capability. Cluster Helm lifecycle operations still go
  through capabilities.
- srelens's ungated Secret redaction does not apply to the raw Kube API
  bridge: a Secret read through `freelens_kube_get` returns the API server's
  full object, exactly as Freelens displays it. Do not route untrusted callers
  (MCP/agents) through this command; it is the desktop UI's own cluster
  connection. Do not un-redact ungated srelens capabilities to feed the
  Freelens screens either; use the gated ones (`k8s.getSecret`, …) when
  bridging Secret-specific reads.
