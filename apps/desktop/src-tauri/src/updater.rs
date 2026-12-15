//! In-app auto-update is intentionally disabled in KubeCanopy fork builds.
//!
//! Upstream srelens configured Tauri's updater with srelens's own release
//! endpoints and signing key. This fork publishes plain GitHub Release assets
//! from its own workflow and does not ship an updater plugin or signing key, so
//! these commands return a clear error instead of contacting another project's
//! update feed. If you later want in-app updates, add your own updater config,
//! signing key and manifest job.

use serde::Serialize;

/// Shape the srelens frontend expects from `update_check`. Kept so the command
/// signature stays stable, although this build always returns an error.
#[allow(dead_code)]
#[derive(Debug, Serialize, Clone)]
pub struct UpdateMeta {
    pub version: String,
    pub current_version: String,
    pub notes: Option<String>,
    pub external: bool,
    pub nix_managed: bool,
    pub elevates: bool,
}

const DISABLED: &str = "In-app updates are disabled in this build. Download the latest KubeCanopy release from the project's GitHub Releases page.";

#[tauri::command]
pub async fn update_check(_channel: String) -> Result<Option<UpdateMeta>, String> {
    Err(DISABLED.to_string())
}

#[tauri::command]
pub async fn update_install(_channel: String) -> Result<(), String> {
    Err(DISABLED.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn update_check_is_disabled_without_touching_any_endpoint() {
        let err = update_check("stable".into()).await.unwrap_err();
        assert!(err.contains("disabled"), "{err}");
        assert!(err.contains("GitHub Releases"), "{err}");
    }

    #[tokio::test]
    async fn update_install_is_disabled() {
        let err = update_install("dev".into()).await.unwrap_err();
        assert!(err.contains("disabled"), "{err}");
    }
}
