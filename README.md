<div align="center">

<img src="docs/assets/kubecanopy.svg" alt="KubeCanopy" width="140" />

# KubeCanopy

**A Kubernetes IDE with the Freelens look and feel, on a low-footprint Rust/Tauri backend.**

KubeCanopy is an independent fork of [srelens](https://github.com/srelens/srelens).
The desktop app gives you the Freelens experience — the same welcome screen,
catalog, cluster sidebar, resource tables, detail drawers, YAML editor, logs,
terminals and Helm workflows — while the Rust core, capability registry and
Tauri host come from srelens. Under the hood it serves the vendored
[Freelens](https://github.com/freelensapp/freelens) renderer, so the UI is the
real Freelens UI, not a look-alike.

The same backend still powers the `srectl` terminal UI and the MCP server.

[**Download KubeCanopy**](https://prakharjhudele.github.io/kubecanopy/) ·
[Architecture and bridge details](docs/FORK.md) ·
[Releasing](RELEASING.md) ·
[Upstream attribution](NOTICE.md)

> KubeCanopy is not affiliated with or endorsed by the srelens project or the
> Freelens Authors.

</div>

## The desktop app

<p align="center">
  <img src="docs/assets/screenshots/kubecanopy/workloads-overview.webp" alt="KubeCanopy workloads overview in the Freelens UI: pod, deployment, daemon set and replica set health at a glance" width="100%">
</p>

The screenshots in this README show the KubeCanopy renderer — the same
Freelens UI the desktop app serves — against a demo cluster. This is not the
srelens React UI.

<table>
  <tr>
    <td width="50%"><img src="docs/assets/screenshots/kubecanopy/welcome.webp" alt="KubeCanopy welcome screen with the KubeCanopy canopy mark"><br><sub><b>Welcome</b> — the Freelens start screen with KubeCanopy identity</sub></td>
    <td width="50%"><img src="docs/assets/screenshots/kubecanopy/deployment-detail.webp" alt="Deployment detail drawer with metrics, replicas, selector, strategy and conditions"><br><sub><b>Resource detail</b> — Freelens drawers with live status, metrics and actions</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/assets/screenshots/kubecanopy/pods.webp" alt="Pod list with namespace, containers, ports and status"><br><sub><b>Live resources</b> — watch-driven tables for pods and every other kind</sub></td>
    <td width="50%"><img src="docs/assets/screenshots/kubecanopy/pod-detail.webp" alt="Pod detail with CPU chart, labels, node, IPs and conditions"><br><sub><b>Pod view</b> — metrics, logs, shell, port-forward and YAML from one drawer</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/assets/screenshots/kubecanopy/helm-releases.webp" alt="Helm releases list with chart, version, app version, status and update age"><br><sub><b>Helm</b> — releases, charts, values, history and release actions</sub></td>
    <td width="50%"><img src="docs/assets/screenshots/kubecanopy/deployments.webp" alt="Deployments list with readiness, desired, updated, available and conditions columns"><br><sub><b>Workloads</b> — scale, restart, edit and delete through audited capabilities</sub></td>
  </tr>
</table>

## What works

- **Freelens app shell** — welcome screen, catalog, cluster frame, sidebar,
  namespace picker, tabs and status bar.
- **Live resources** — Pods, Deployments, DaemonSets, ReplicaSets and any other
  kind, through the generic Kubernetes list/watch bridge.
- **Resource detail** — labels, status, node and IPs, containers, conditions,
  events, YAML and logs in the Freelens detail drawer.
- **Safe mutations** — delete, scale, rollout restart, cordon, evict and YAML
  apply call audited srelens capabilities; there is no raw write proxy.
- **Terminals** — pod exec and local host terminals in the Freelens terminal
  drawer.
- **Port-forward** — start and stop a pod container forward from pod detail.
- **Metrics** — pod, container and resource charts from the discovered
  in-cluster Prometheus.
- **Helm** — releases, values, notes, history, install/upgrade/rollback/uninstall,
  and chart/repository browsing.

Read-only screens work generically over the Kubernetes API. The remaining gaps
— partial merge patches, Pod resize, attach/debug/node terminals, custom
Prometheus preferences, the extension host, cluster add/delete and some Helm
options — are tracked in
[docs/FORK.md](docs/FORK.md#not-bridged-yet-roadmap).

## Run from source

Prerequisites: Node 24 or 26, the pnpm version pinned by the workspace, stable
Rust and the Tauri desktop prerequisites. Put `helm` on `PATH` for chart
browsing and Helm release actions.

```sh
pnpm --dir freelens-ui install   # vendored Freelens workspace and renderer deps
pnpm install                     # repository root: Tauri CLI and host deps

pnpm tauri dev                   # Tauri host + Freelens renderer dev server
pnpm tauri build                 # installers for the current platform
```

Download installers from the [KubeCanopy download page](https://prakharjhudele.github.io/kubecanopy/)
for macOS (Apple Silicon and Intel), Windows x64 and Linux x64. Release builds
are produced by [`.github/workflows/release.yml`](.github/workflows/release.yml).
In-app auto-update is disabled in this fork; install new releases manually.

## Backend: srectl and MCP

The Rust core, capability registry, `srectl` terminal UI and MCP server are
inherited from srelens and remain part of this repository. The desktop app is
the part that changed: it serves the Freelens renderer instead of srelens's
React UI.

- [User guide](docs/USAGE.md)
- [MCP server](docs/MCP.md)
- [Development guide](docs/DEVELOPMENT.md)
- [Fork architecture and bridge tables](docs/FORK.md)
- [Releasing and signing](RELEASING.md)

## Repository layout

| Path | What is there |
| --- | --- |
| `apps/desktop/src-tauri/` | Tauri host and the Rust bridge to the Freelens renderer |
| `freelens-ui/` | Vendored Freelens workspace |
| `freelens-ui/srelens-renderer/` | Vite renderer that bridges Freelens onto the srelens backend |
| `crates/` | srelens Rust core: capabilities, kube client, streams, registry, MCP |
| `apps/tui/` | `srectl` terminal UI |
| `docs/` | User, development, MCP and fork documentation |

## Licence and attribution

KubeCanopy is MIT-licensed. The root [LICENSE](LICENSE) covers the srelens
backend; [freelens-ui/LICENSE](freelens-ui/LICENSE) covers the vendored
Freelens workspace. Upstream copyright notices are retained, and
[NOTICE.md](NOTICE.md) records attribution and trademark notes. Release
bundles ship the licence files under `licenses/`.
