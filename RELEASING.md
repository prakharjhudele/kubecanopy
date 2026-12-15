# Releasing KubeCanopy

This repository ships fork-owned desktop releases built by
`.github/workflows/release.yml`. No srelens release credentials, tap
repositories, AUR keys, updater keys or Apple team identifiers are used.

## Fork identity

| Item | Value | Where |
| --- | --- | --- |
| Product / display name | `KubeCanopy` | `apps/desktop/src-tauri/tauri.conf.json`, window titles in `window.rs` / `deep_link.rs`, renderer `application-information.injectable.ts` |
| Main binary | `kubecanopy` | `apps/desktop/src-tauri/Cargo.toml` (`[[bin]]`), `build.rs` manifest opt-out, `tauri.conf.json` `mainBinaryName` |
| Bundle identifier / config dir | `io.github.kubecanopy.desktop` | `tauri.conf.json`, `main.rs` (`mcp_dir`), `vault_biometric.rs`, `crates/kube/src/connect.rs`, `crates/registry/src/{settings,skills}.rs`, `apps/tui/src/ai_config.rs` |
| Deep-link scheme | `kubecanopy://` | `tauri.conf.json`, `linux/kubecanopy.desktop`, `deep_link.rs` docs |
| Icons | KubeCanopy canopy mark | `apps/desktop/src-tauri/icons/` (source: `icons/icon.svg`), `docs/assets/kubecanopy.svg` |
| Publisher / copyright | KubeCanopy contributors + upstream notices | `tauri.conf.json` `bundle.publisher` / `bundle.copyright`, `NOTICE.md` |
| Homepage / repository | `https://prakharjhudele.github.io/kubecanopy/` / `https://github.com/prakharjhudele/kubecanopy` | `tauri.conf.json` `bundle.homepage`, root and renderer `package.json` `homepage`, `apps/desktop/src-tauri/Cargo.toml` |
| Updater | **Disabled** (no plugin, no endpoints) | `tauri.conf.json`, `lib.rs`, `updater.rs`, `Cargo.toml` |
| Licences | MIT (upstream notices kept) | `LICENSE`, `freelens-ui/LICENSE`, `LICENSES/`, `NOTICE.md`; bundled as app resources |

If you rename the product or use your own GitHub org/domain, update the
identifier everywhere in the table (search for `io.github.kubecanopy.desktop`
and `KubeCanopy`). Package `homepage` metadata points at the download page,
`https://prakharjhudele.github.io/kubecanopy/`, while `repository` metadata
points at the GitHub repository. If either moves, update `bundle.homepage` in
`tauri.conf.json`, the `homepage` / `repository` fields in the root and renderer
`package.json`, and the desktop crate's Cargo metadata.

## Cutting a release

The workflow runs on:

- **Tag push** `v*` (for example `v0.1.0`) — builds from that tag.
- **Manual run** (Actions → Release → Run workflow) — takes a tag input such as
  `v0.1.0`, builds the selected branch/commit, then creates that tag at the
  built commit if it does not exist.

Before tagging, make sure the working tree is committed and CI passes. Then:

```sh
git tag v0.1.0
git push origin v0.1.0
```

The version is derived from the tag: `scripts/release/set-version.mjs` strips
the leading `v` (or accepts a bare version) and writes it to
`apps/desktop/src-tauri/tauri.conf.json`, `Cargo.toml`,
`freelens-ui/srelens-renderer/package.json` and the workspace package entries
in `Cargo.lock` inside the CI checkout. The tag is the single source of truth;
the bump is not committed back.

The workflow builds a four-leg matrix:

| Leg | Runner | Target / bundles |
| --- | --- | --- |
| `macos-arm64` | `macos-latest` | `aarch64-apple-darwin` → `.dmg` |
| `macos-x64` | `macos-latest` | `x86_64-apple-darwin` → `.dmg` |
| `linux-x64` | `ubuntu-22.04` | AppImage, `.deb`, `.rpm` (rpm skipped for pre-release versions containing `-`) |
| `windows-x64` | `windows-latest` | MSI and NSIS `-setup.exe` |

When all four legs succeed, the `publish` job downloads the bundles, adds
`SHA256SUMS.txt`, `LICENSE-srelens.txt`, `LICENSE-freelens.txt` and
`NOTICE.md`, and creates or updates the GitHub Release for the tag. Tags with
a prerelease suffix (`v0.2.0-rc.1`) are marked as prereleases.

The workflow needs `contents: write` for `GITHUB_TOKEN` (declared on the
publish job only). Forked repositories use their own token and releases.

## Download page

The static page in [`site/`](../site/) is live at
`https://prakharjhudele.github.io/kubecanopy/` and deployed by
[`.github/workflows/pages.yml`](../.github/workflows/pages.yml). It reads the
latest GitHub Release at runtime and points the macOS, Windows and Linux
buttons at that release's DMG, EXE/MSI, AppImage, deb and rpm assets. Without a
published release the buttons fall back to the repository's Releases page.

Pages is enabled with **Settings → Pages → Build and deployment → GitHub
Actions**. GitHub Pages is available for public repositories on GitHub Free;
if this repository is made private again, Pages needs GitHub Pro/Team or the
site will stop deploying. The workflow's `configure-pages` step also requests
enablement.

If the repository moves, update `REPO` in `site/app.js` and the links in
`site/index.html`.

## Optional signing

Code signing is optional in the workflow. Without credentials, macOS Gatekeeper
and Windows SmartScreen may warn. No certificate is bundled in this repository;
signing cannot be enabled without a real Apple/Windows certificate.

- **macOS signing / notarization** — add the Tauri/Apple secrets
  `APPLE_CERTIFICATE`, `APPLE_CERTIFICATE_PASSWORD` and
  `APPLE_SIGNING_IDENTITY` to enable Developer ID signing. Add either
  `APPLE_API_ISSUER` + `APPLE_API_KEY` + `APPLE_API_KEY_P8` (base64-encoded
  `.p8`) or `APPLE_ID` + `APPLE_PASSWORD` + `APPLE_TEAM_ID` for
  notarization. Without those secrets the macOS legs stay unsigned and still
  produce DMGs. Touch ID vault gating is part of the srelens React UI and is not
  used by the Freelens renderer, so no provisioning profile is needed.
- **Windows Authenticode signing** — add a base64-encoded PFX as
  `WINDOWS_CERTIFICATE` and its password as `WINDOWS_CERTIFICATE_PASSWORD`.
  The release workflow decodes the PFX to a temporary file; Tauri's
  `bundle.windows.signCommand` invokes `packaging/windows/sign.ps1` for the
  app and installer binaries, and the workflow re-signs/verifies the MSI and
  NSIS installers. Set `WINDOWS_TIMESTAMP_URL` only if your CA requires a
  specific RFC 3161 timestamp server (default:
  `http://timestamp.digicert.com`). Without the certificate the workflow
  reports that the files are unsigned and continues. SmartScreen reputation
  still builds over time even with an OV/EV certificate.
  Encode a PFX without printing its bytes:

  ```powershell
  [Convert]::ToBase64String([IO.File]::ReadAllBytes("codesign.pfx"))
  ```
- **Updater signing** — not used. In-app auto-update is disabled in this fork
- **Updater signing** — not used. In-app auto-update is disabled in this fork
  build; `update_check` and `update_install` return a clear "disabled" error.
  If you later enable it, add `tauri-plugin-updater`, your own public key and
  endpoints, and an updater-manifest job; never point it at srelens's endpoints
  or signing key.

## Platform notes

- **macOS** builds first run `packaging/macos/prepare-launcher.sh` to build and
  optionally sign the sandbox launcher sidecar expected by
  `src-tauri/macos-launcher.conf.json`. The sidecar keeps its internal
  `srelens-sandbox-launch` filename.
- **Linux** installs WebKitGTK 4.1 / GTK 3 build dependencies, pins and seeds a
  `linuxdeploy` release so the AppImage excludes host-ABI `libwayland-*`
  libraries, and builds the srelens sandbox launcher sidecar through
  `src-tauri/tauri.linux.conf.json`.
- **Windows** relies on the standard MSVC toolchain and WebView2; the NSIS
  installer bootstraps WebView2 when needed.
- **Helm** is a runtime dependency for chart browsing and release
  install/upgrade/rollback/uninstall; it does not need to be bundled.

## Local build

```sh
# from the repository root
pnpm install --frozen-lockfile
pnpm --dir freelens-ui install --frozen-lockfile
pnpm --dir apps/desktop exec tauri build
# macOS arm64 example:
pnpm --dir apps/desktop exec tauri build --target aarch64-apple-darwin --config src-tauri/macos-launcher.conf.json
```

## Licence checklist

- Keep `LICENSE` (srelens MIT), `freelens-ui/LICENSE` (Freelens/OpenLens
  MIT), `LICENSES/` and `NOTICE.md` in the repository and in release assets.
- The app bundles `LICENSES/srelens-MIT.txt`, `LICENSES/freelens-MIT.txt` and
  `NOTICE.md` as Tauri resources under `licenses/`.
- If you change the product name or icons, keep the upstream attribution in
  `NOTICE.md` and the renderer's copyright notice, and do not use upstream
  logos or names as your own branding.
