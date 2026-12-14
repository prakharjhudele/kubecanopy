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
  - `ipc.ts` / `handlers.ts`: `ipcRenderer` and the main-process shim
    handlers (storage, catalog, cluster lifecycle, app paths, …).
  - `transport.ts`: Tauri `invoke` / `Channel` streams with the
    iframe→root-frame `postMessage` relay.
  - `fetch.ts`: the `fetchImplementationInjectionToken` override that sends
    `https://<clusterId>.renderer.freelens.app/api-kube/…` requests to the Rust
    bridge commands (`freelens_kube_get`, `freelens_kube_watch`,
    `freelens_pod_logs`, `freelens_kube_logs`).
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
