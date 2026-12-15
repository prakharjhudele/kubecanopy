# @srelens-freelens/renderer

The fork-owned Vite app that builds the Freelens renderer UI for the srelens
Tauri desktop host.

- `index.html`: root frame entry (Freelens app shell: top bar, hotbar, catalog,
  welcome, preferences, extensions).
- `cluster-frame.html`: cluster view iframe entry (same bundle;
  `process.isMainFrame` is false inside the iframe, so Freelens boots the
  cluster frame there). Loaded as `/cluster-frame.html?clusterId=…`.
- `src/main.ts`: Freelens DI container and feature registration (unchanged
  from `vendored freelens/freelens/src/renderer/index.ts`), plus the bridge.
- `src/bridge/`: the Tauri bridge.
  - `ipc.ts` / `handlers.ts` / `helm-ipc.ts`: `ipcRenderer` and the
    main-process shim handlers (storage, catalog, cluster lifecycle, Helm
    release/repository channels, app paths, …).
  - `transport.ts`: Tauri `invoke` / `Channel` streams with the
    iframe→root-frame `postMessage` relay.
  - `fetch.ts`: the `fetchImplementationInjectionToken` override that sends
    `https://<clusterId>.renderer.freelens.app/api-kube/…` reads to the Rust
    bridge commands (`freelens_kube_get`, `freelens_kube_watch`,
    `freelens_pod_logs`, `freelens_kube_logs`), writes to
    `mutations.ts` (srelens capabilities), and `/api/…` requests to
    `proxy-api.ts` (port-forward, metrics, Helm).
  - `mutations.ts`, `resources.ts`, `responses.ts`: write-request parsing,
    kube resource discovery/path handling, and mapping onto
    `k8s.deleteResource`, `k8s.evictPod`, `k8s.scale`,
    `k8s.rolloutRestart`, `k8s.cordonNode` and `k8s.applyManifest` (including
    RFC 6902 JSON Patch edits from the YAML editor).
  - `proxy-api.ts`: `/api/pods/port-forward/…` over srelens's forward
    commands, `/api/metrics` over `k8s.prometheusDiscover` +
    `freelens_prometheus_range` with Freelens's own PromQL builders, and Helm
    release/chart routes over Helm capabilities and the local `helm` CLI.
  - `terminal.ts`: `BridgeTerminalApi` (DI override for Freelens's
    `TerminalApi`) running pod shells through `start_pod_exec` and local
    terminals through `start_terminal`.
  - `contexts.ts`, `cluster-id.ts`: kubeconfig contexts from
    `k8s.listContexts`; deterministic hostname-safe cluster ids.
- `src/shims/`, `src/polyfills.ts`: browser replacements for `electron` and
  the Node builtins/globals the Freelens renderer used under Electron's
  nodeIntegration.

See [`docs/FORK.md`](../../docs/FORK.md) in the repository root for the full
architecture, what is bridged, and the roadmap.

```sh
pnpm install          # from freelens-ui/
pnpm -C srelens-renderer build
pnpm -C srelens-renderer typecheck
pnpm -C srelens-renderer test
```
