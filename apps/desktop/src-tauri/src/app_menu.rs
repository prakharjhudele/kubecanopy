//! Native popup menu for the Freelens hamburger button and window actions
//! requested by the Freelens top bar on Windows/Linux.

use tauri::menu::{MenuBuilder, MenuItemBuilder};
use tauri::{Manager, Runtime, WebviewWindow};

const MENU_BACK: &str = "kubecanopy-app-menu-back";
const MENU_FORWARD: &str = "kubecanopy-app-menu-forward";
const MENU_RELOAD: &str = "kubecanopy-app-menu-reload";
const MENU_FULLSCREEN: &str = "kubecanopy-app-menu-fullscreen";
const MENU_DEVTOOLS: &str = "kubecanopy-app-menu-devtools";
const MENU_CLOSE: &str = "kubecanopy-app-menu-close";

/// Show the application menu as a native popup at the cursor. Freelens's
/// hamburger button (Windows/Linux) sends `window:open-app-context-menu`.
#[tauri::command]
pub fn freelens_open_app_menu<R: Runtime>(window: WebviewWindow<R>) -> Result<(), String> {
    let app = window.app_handle();
    let back = MenuItemBuilder::new("Back")
        .id(MENU_BACK)
        .build(app)
        .map_err(|error| error.to_string())?;
    let forward = MenuItemBuilder::new("Forward")
        .id(MENU_FORWARD)
        .build(app)
        .map_err(|error| error.to_string())?;
    let reload = MenuItemBuilder::new("Reload")
        .id(MENU_RELOAD)
        .build(app)
        .map_err(|error| error.to_string())?;
    let fullscreen = MenuItemBuilder::new("Toggle Full Screen")
        .id(MENU_FULLSCREEN)
        .build(app)
        .map_err(|error| error.to_string())?;
    // Developer Tools is only available in debug builds (or with Tauri's
    // `devtools` feature); open_devtools does not exist in release builds.
    #[cfg(any(debug_assertions, feature = "devtools"))]
    let devtools = MenuItemBuilder::new("Toggle Developer Tools")
        .id(MENU_DEVTOOLS)
        .build(app)
        .map_err(|error| error.to_string())?;
    let close = MenuItemBuilder::new("Close Window")
        .id(MENU_CLOSE)
        .build(app)
        .map_err(|error| error.to_string())?;

    let builder = MenuBuilder::new(app)
        .item(&back)
        .item(&forward)
        .item(&reload)
        .separator()
        .item(&fullscreen);

    #[cfg(any(debug_assertions, feature = "devtools"))]
    let builder = builder.item(&devtools);

    let menu = builder
        .separator()
        .item(&close)
        .build()
        .map_err(|error| error.to_string())?;

    let popup_window = window.clone();
    window.on_menu_event(move |_window, event| match event.id().as_ref() {
        MENU_BACK => {
            let _ = popup_window.eval("window.history.back()");
        }
        MENU_FORWARD => {
            let _ = popup_window.eval("window.history.forward()");
        }
        MENU_RELOAD => {
            let _ = popup_window.eval("window.location.reload()");
        }
        MENU_FULLSCREEN => {
            if let Ok(fullscreen) = popup_window.is_fullscreen() {
                let _ = popup_window.set_fullscreen(!fullscreen);
            }
        }
        MENU_DEVTOOLS => {
            #[cfg(any(debug_assertions, feature = "devtools"))]
            popup_window.open_devtools();
        }
        MENU_CLOSE => {
            let _ = popup_window.close();
        }
        _ => {}
    });

    window.popup_menu(&menu).map_err(|error| error.to_string())
}

/// Handle the minimize / toggle-maximize / close requests from the Freelens
/// top bar's double-click handler and any remaining custom controls.
#[tauri::command]
pub fn freelens_window_action<R: Runtime>(
    window: WebviewWindow<R>,
    action: String,
) -> Result<(), String> {
    match action.as_str() {
        "minimize" => window.minimize().map_err(|error| error.to_string()),
        "toggle-maximize" => {
            let maximized = window.is_maximized().map_err(|error| error.to_string())?;
            if maximized {
                window.unmaximize()
            } else {
                window.maximize()
            }
            .map_err(|error| error.to_string())
        }
        "close" => window.close().map_err(|error| error.to_string()),
        other => Err(format!("unknown window action: {other}")),
    }
}