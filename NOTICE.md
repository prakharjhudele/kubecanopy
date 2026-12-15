# KubeCanopy notices and upstream attribution

KubeCanopy is an independent fork of [srelens](https://github.com/srelens/srelens)
that runs the [Freelens](https://github.com/freelensapp/freelens) Kubernetes IDE
renderer on srelens's Rust/Tauri backend. It is not affiliated with, sponsored
by, or endorsed by the srelens project or the Freelens Authors.

## Upstream licences

Both upstream projects are released under the MIT License. Their full licence
texts are kept in this repository and are also bundled with the desktop app as
resource files under `licenses/`:

- **srelens** — backend, Tauri host and Rust crates  
  Copyright (c) 2026 srelens contributors  
  Full text: [`LICENSES/srelens-MIT.txt`](LICENSES/srelens-MIT.txt) (also the
  repository-root `LICENSE`).
- **Freelens** — renderer UI, vendored under `freelens-ui/`  
  Copyright (c) 2024-2026 Freelens Authors  
  Copyright (c) 2022 OpenLens Authors  
  Full text: [`LICENSES/freelens-MIT.txt`](LICENSES/freelens-MIT.txt) (also
  `freelens-ui/LICENSE`).

The MIT License permits use, modification, redistribution and sale provided
that the copyright notice and permission notice are included in all copies or
substantial portions of the software. KubeCanopy's own changes are released
under the same MIT terms.

## Names and marks

The names, logos and icons of srelens, Freelens, OpenLens/Lens, Kubernetes and
Helm belong to their respective owners. KubeCanopy uses its own product name,
bundle identifier, deep-link scheme and icons. Upstream names are used only to
describe the origin of the code and are not used as KubeCanopy branding.

## Third-party dependencies

KubeCanopy also depends on third-party Rust crates and npm packages listed in
`Cargo.lock` and `freelens-ui/pnpm-lock.yaml`; those components remain under
their own licences. When preparing a public binary release, keep the upstream
notices above and review the dependency licences in the lockfiles (for example
with `cargo metadata` / `cargo about` and `pnpm licenses list`) if you need a
complete third-party notice file for your distribution.

Release assets include `LICENSE-srelens.txt`, `LICENSE-freelens.txt` and this
notice alongside the installers.
