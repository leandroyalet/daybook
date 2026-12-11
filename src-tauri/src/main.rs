#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod db;
mod mcp;

use std::sync::{Arc, Mutex};

use db::{Category, CategoryInput, ChecklistItem, Db, Goal, GoalInput, McpSettings, PrLink, SessionLink, Task, TaskInput, TicketLink};
use tauri::menu::{Menu, MenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Emitter, Manager, State, WindowEvent};

type Store<'a> = State<'a, Mutex<Db>>;

/// Runs `f` against the database and turns any error into a message the UI can show.
fn with_db<T>(store: &Store, f: impl FnOnce(&mut Db) -> db::Result<T>) -> Result<T, String> {
    let mut db = store.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    f(&mut db).map_err(|e| e.to_string())
}

#[tauri::command]
fn list_tasks(store: Store, done_days: Option<u32>) -> Result<Vec<Task>, String> {
    with_db(&store, |db| db.list_tasks(done_days))
}

#[tauri::command]
fn list_done_on(store: Store, day: String) -> Result<Vec<Task>, String> {
    with_db(&store, |db| db.list_done_on(&day))
}

#[tauri::command]
fn count_older_done(store: Store, done_days: u32) -> Result<i64, String> {
    with_db(&store, |db| db.count_older_done(done_days))
}

#[tauri::command]
fn save_task(store: Store, input: TaskInput) -> Result<Task, String> {
    with_db(&store, |db| db.save_task(input))
}

#[tauri::command]
fn set_task_completed(store: Store, id: i64, completed: bool) -> Result<Task, String> {
    with_db(&store, |db| db.set_task_completed(id, completed))
}

#[tauri::command]
fn set_task_status(store: Store, id: i64, status: String) -> Result<Task, String> {
    with_db(&store, |db| db.set_task_status(id, &status))
}

#[tauri::command]
fn place_task(store: Store, id: i64, status: String, completed_at: Option<String>) -> Result<Task, String> {
    with_db(&store, |db| db.place_task(id, &status, completed_at.as_deref()))
}

#[tauri::command]
fn delete_task(store: Store, id: i64) -> Result<(), String> {
    with_db(&store, |db| db.delete_task(id))
}

#[tauri::command]
fn restore_task(store: Store, task: Task) -> Result<Task, String> {
    with_db(&store, |db| db.restore_task(task))
}

#[tauri::command]
fn add_checklist_item(store: Store, task_id: i64, title: String) -> Result<Task, String> {
    with_db(&store, |db| db.add_checklist_item(task_id, &title))
}

#[tauri::command]
fn set_checklist_item_done(store: Store, id: i64, done: bool) -> Result<Task, String> {
    with_db(&store, |db| db.set_checklist_item_done(id, done))
}

#[tauri::command]
fn delete_checklist_item(store: Store, id: i64) -> Result<Task, String> {
    with_db(&store, |db| db.delete_checklist_item(id))
}

#[tauri::command]
fn set_checklist_item_title(store: Store, id: i64, title: String) -> Result<Task, String> {
    with_db(&store, |db| db.set_checklist_item_title(id, &title))
}

#[tauri::command]
fn restore_checklist_item(store: Store, item: ChecklistItem) -> Result<Task, String> {
    with_db(&store, |db| db.restore_checklist_item(item))
}

#[tauri::command]
fn restore_ticket_link(store: Store, link: TicketLink) -> Result<Task, String> {
    with_db(&store, |db| db.restore_ticket_link(link))
}

#[tauri::command]
fn add_ticket_link(store: Store, task_id: i64, url: String) -> Result<Task, String> {
    with_db(&store, |db| db.add_ticket_link(task_id, &url))
}

#[tauri::command]
fn delete_ticket_link(store: Store, id: i64) -> Result<Task, String> {
    with_db(&store, |db| db.delete_ticket_link(id))
}

/// Opens the ticket in the system's default browser. It takes the link's id, not
/// an address, so the UI can only ever open a stored (and so validated) Linear URL.
#[tauri::command]
fn open_ticket_link(store: Store, id: i64) -> Result<(), String> {
    let url = with_db(&store, |db| db.ticket_link_url(id))?;
    open::that_detached(&url).map_err(|e| format!("Could not open {url}: {e}"))
}

/// Whether this is a plain web address. Links in descriptions are typed freely, so this
/// is checked here as well as in the UI: nothing but http(s) is handed to the system to open.
fn is_web_url(url: &str) -> bool {
    let lower = url.to_ascii_lowercase();
    (lower.starts_with("https://") || lower.starts_with("http://"))
        && url.len() <= 2048
        && !url.chars().any(|c| c.is_whitespace() || c.is_control() || matches!(c, '<' | '>' | '"' | '\\'))
}

/// Opens a link from a description in the system's default browser.
#[tauri::command]
fn open_link(url: String) -> Result<(), String> {
    if !is_web_url(&url) {
        return Err("Only web links (http or https) can be opened.".into());
    }
    open::that_detached(&url).map_err(|e| format!("Could not open {url}: {e}"))
}

#[tauri::command]
fn add_pr_link(store: Store, task_id: i64, url: String) -> Result<Task, String> {
    with_db(&store, |db| db.add_pr_link(task_id, &url))
}

#[tauri::command]
fn delete_pr_link(store: Store, id: i64) -> Result<Task, String> {
    with_db(&store, |db| db.delete_pr_link(id))
}

#[tauri::command]
fn restore_pr_link(store: Store, link: PrLink) -> Result<Task, String> {
    with_db(&store, |db| db.restore_pr_link(link))
}

#[tauri::command]
fn add_session_link(store: Store, task_id: i64, cwd: String, session: String, flags: String) -> Result<Task, String> {
    with_db(&store, |db| db.add_session_link(task_id, &cwd, &session, &flags))
}

#[tauri::command]
fn delete_session_link(store: Store, id: i64) -> Result<Task, String> {
    with_db(&store, |db| db.delete_session_link(id))
}

#[tauri::command]
fn restore_session_link(store: Store, link: SessionLink) -> Result<Task, String> {
    with_db(&store, |db| db.restore_session_link(link))
}

/// Opens the pull request in the system's default browser. Like a ticket, by the link's
/// id: the UI can only ever open a stored (and so validated) GitHub URL.
#[tauri::command]
fn open_pr_link(store: Store, id: i64) -> Result<(), String> {
    let url = with_db(&store, |db| db.pr_link_url(id))?;
    open::that_detached(&url).map_err(|e| format!("Could not open {url}: {e}"))
}

#[tauri::command]
fn list_categories(store: Store) -> Result<Vec<Category>, String> {
    with_db(&store, |db| db.list_categories())
}

#[tauri::command]
fn save_category(store: Store, input: CategoryInput) -> Result<Category, String> {
    with_db(&store, |db| db.save_category(input))
}

#[tauri::command]
fn delete_category(store: Store, id: i64) -> Result<(), String> {
    with_db(&store, |db| db.delete_category(id))
}

#[tauri::command]
fn list_goals(store: Store) -> Result<Vec<Goal>, String> {
    with_db(&store, |db| db.list_goals())
}

#[tauri::command]
fn save_goal(store: Store, input: GoalInput) -> Result<Goal, String> {
    with_db(&store, |db| db.save_goal(input))
}

#[tauri::command]
fn delete_goal(store: Store, id: i64) -> Result<(), String> {
    with_db(&store, |db| db.delete_goal(id))
}

// ---- the MCP server ----

/// The MCP server while it runs, and what last kept it from starting.
#[derive(Default)]
struct Mcp {
    server: Option<mcp::Server>,
    error: Option<String>,
}

/// What the settings show about the MCP server.
#[derive(serde::Serialize)]
struct McpStatus {
    enabled: bool,
    port: u16,
    /// Why it is not running although it was asked to, if so.
    error: Option<String>,
}

/// Starts the server on `port`. What it is asked goes to the database, and the window is told of every change.
fn start_mcp(app: &AppHandle, port: u16) -> Result<mcp::Server, String> {
    let app = app.clone();
    let handler: mcp::Handler = Arc::new(move |message| {
        let store = app.state::<Mutex<Db>>();
        let reply = mcp::handle(&mut store.lock().unwrap_or_else(|poisoned| poisoned.into_inner()), message);
        if reply.changed {
            let _ = app.emit("changed", ());
        }
        reply.body
    });
    mcp::Server::start(port, handler).map_err(|e| match e.kind() {
        std::io::ErrorKind::AddrInUse => format!("Port {port} is in use by another program."),
        _ => format!("The MCP server could not start on port {port}: {e}"),
    })
}

fn mcp_status(store: &Store, mcp: &Mcp) -> Result<McpStatus, String> {
    let saved = with_db(store, |db| db.mcp_settings())?;
    Ok(McpStatus { enabled: saved.enabled, port: saved.port, error: mcp.error.clone() })
}

#[tauri::command]
fn get_mcp(store: Store, mcp: State<Mutex<Mcp>>) -> Result<McpStatus, String> {
    mcp_status(&store, &mcp.lock().unwrap_or_else(|poisoned| poisoned.into_inner()))
}

/// Turns the MCP server on or off and sets its port. A port that is not one is refused and nothing changes.
#[tauri::command]
fn set_mcp(app: AppHandle, store: Store, mcp: State<Mutex<Mcp>>, enabled: bool, port: String) -> Result<McpStatus, String> {
    let port = db::parse_port(&port).map_err(|e| e.to_string())?;
    let mut mcp = mcp.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    mcp.error = None;
    let save = |enabled| with_db(&store, |db| db.set_mcp_settings(McpSettings { enabled, port }));
    if !enabled {
        mcp.server = None; // dropped, which stops it
        save(false)?;
    } else if mcp.server.as_ref().is_some_and(|s| s.port() == port) {
        save(true)?;
    } else {
        // The new one first: if its port cannot be had, a server already running stays where it is.
        match start_mcp(&app, port) {
            Ok(server) => {
                mcp.server = Some(server);
                save(true)?;
            }
            Err(e) => match &mcp.server {
                Some(running) => mcp.error = Some(format!("{e} The server stays on port {}.", running.port())),
                None => {
                    // Asked to be on and could not be: the switch goes back to off.
                    save(false)?;
                    mcp.error = Some(e);
                }
            },
        }
    }
    mcp_status(&store, &mcp)
}

fn show_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

/// Tray icon with a small menu. "Quit Daybook" here is the only way to really quit;
/// the window's close button just hides the window.
fn build_tray(app: &tauri::App) -> tauri::Result<()> {
    let show = MenuItem::with_id(app, "show", "Show Daybook", true, None::<&str>)?;
    let close = MenuItem::with_id(app, "close", "Quit Daybook", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show, &close])?;
    let mut tray = TrayIconBuilder::with_id("main")
        .tooltip("Daybook")
        .menu(&menu)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "show" => show_window(app),
            "close" => app.exit(0),
            _ => {}
        });
    // macOS menu bars use monochrome "template" icons that adapt to light and dark.
    #[cfg(target_os = "macos")]
    {
        tray = tray.icon(tauri::include_image!("icons/tray-macos.png")).icon_as_template(true);
    }
    #[cfg(not(target_os = "macos"))]
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.build(app)?;
    Ok(())
}

fn main() {
    tauri::Builder::default()
        .setup(|app| {
            let dir = app.path().app_local_data_dir()?;
            std::fs::create_dir_all(&dir)?;
            let db = Db::open(&dir.join("daybook.db"))?;
            // The MCP server comes back if it was left on. If its port has been taken since, it is off again and says why.
            let wanted = db.mcp_settings()?;
            app.manage(Mutex::new(db));
            let mut mcp = Mcp::default();
            if wanted.enabled {
                match start_mcp(app.handle(), wanted.port) {
                    Ok(server) => mcp.server = Some(server),
                    Err(e) => {
                        let store = app.state::<Mutex<Db>>();
                        store.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).set_mcp_settings(McpSettings { enabled: false, ..wanted })?;
                        mcp.error = Some(e);
                    }
                }
            }
            app.manage(Mutex::new(mcp));
            build_tray(app)?;
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .invoke_handler(tauri::generate_handler![
            list_tasks,
            count_older_done,
            list_done_on,
            save_task,
            set_task_completed,
            set_task_status,
            place_task,
            delete_task,
            restore_task,
            add_checklist_item,
            set_checklist_item_done,
            delete_checklist_item,
            set_checklist_item_title,
            restore_checklist_item,
            restore_ticket_link,
            add_ticket_link,
            delete_ticket_link,
            open_ticket_link,
            open_link,
            add_pr_link,
            delete_pr_link,
            restore_pr_link,
            open_pr_link,
            add_session_link,
            delete_session_link,
            restore_session_link,
            list_categories,
            save_category,
            delete_category,
            list_goals,
            save_goal,
            delete_goal,
            get_mcp,
            set_mcp,
        ])
        .build(tauri::generate_context!())
        .expect("failed to start Daybook")
        .run(|_app, _event| {
            // Clicking the Dock icon brings a hidden window back.
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen { .. } = _event {
                show_window(_app);
            }
        });
}

#[cfg(test)]
mod tests {
    use super::is_web_url;

    #[test]
    fn opens_web_addresses_only() {
        assert!(is_web_url("https://linear.app/acme/issue/ENG-1"));
        assert!(is_web_url("HTTP://example.com/a?b=1#c"));
        for bad in ["", "example.com", "file:///etc/passwd", "javascript:alert(1)", "https://a b", "https://a\nb", "https://a\"b"] {
            assert!(!is_web_url(bad), "{bad} should be refused");
        }
        assert!(!is_web_url(&format!("https://{}", "a".repeat(2050))));
    }
}
