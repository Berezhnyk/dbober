// DBober desktop: a native window around the DBober server.
//
// On launch the shell starts the bundled Node.js runtime with the bundled server, on a free
// localhost port and with a fresh access token, waits until it answers, and points the window at
// it. The server exits when the shell does. Updates come from GitHub Releases.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod secret_key;

use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use tauri::webview::{DownloadEvent, NewWindowFeatures, NewWindowResponse};
use tauri::{AppHandle, Manager, RunEvent, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_opener::OpenerExt;
use tauri_plugin_shell::process::{CommandChild, CommandEvent};
use tauri_plugin_shell::ShellExt;
use tauri_plugin_updater::UpdaterExt;

/// The running server, so it can be stopped on quit and before an update installs.
struct Server {
    child: Mutex<Option<CommandChild>>,
    /// Where the UI is served, e.g. http://127.0.0.1:53211
    origin: Mutex<Option<String>>,
}

/// The shell and opener plugins add a click handler to every page that sends target="_blank"
/// links to the plugin from the page. The server's pages may not call plugins, so those links
/// did nothing (a report's "open as a standalone page", a provider's key page). This stops the
/// click at the link, after the page's own handlers, so the webview's own new window request
/// reaches on_new_window, which opens DBober's pages in a new window and the rest in the browser.
const LINKS_SCRIPT: &str = r#"
window.addEventListener("click", (event) => {
  const link = event.target instanceof Element ? event.target.closest("a") : null;
  if (link && link.target === "_blank") link.addEventListener("click", (e) => e.stopPropagation(), { once: true });
}, true);
"#;

const STARTUP_TIMEOUT: Duration = Duration::from_secs(45);
const UPDATE_INTERVAL: Duration = Duration::from_secs(24 * 60 * 60);

fn main() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            // A second launch focuses the window that is already open.
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }))
        .plugin(tauri_plugin_shell::init())
        // Without the plugin's click handler for target="_blank" links (see LINKS_SCRIPT).
        .plugin(
            tauri_plugin_opener::Builder::new()
                .open_js_links_on_click(false)
                .build(),
        )
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(Server {
            child: Mutex::new(None),
            origin: Mutex::new(None),
        })
        .setup(|app| {
            let nav = app.handle().clone();
            let popup = app.handle().clone();
            WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                .title("DBober")
                .inner_size(1360.0, 860.0)
                .min_inner_size(900.0, 600.0)
                .initialization_script(LINKS_SCRIPT)
                .on_navigation(move |url| allow_navigation(&nav, url))
                // A page of DBober's own, such as a report's standalone page, opens in a new
                // DBober window, signed in like this one. Other links, such as a provider's key
                // page, go to the default browser.
                .on_new_window(move |url, features| {
                    if is_server_url(&popup, &url) {
                        match open_page_window(&popup, features) {
                            Ok(window) => return NewWindowResponse::Create { window },
                            Err(error) => eprintln!("Could not open a window for {url}: {error}"),
                        }
                    } else {
                        open_external(&popup, &url);
                    }
                    NewWindowResponse::Deny
                })
                .on_download(save_download)
                .build()?;

            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                match start_server(&handle).await {
                    Ok(url) => {
                        if let Some(window) = handle.get_webview_window("main") {
                            let _ = window.navigate(url);
                        }
                        if !cfg!(debug_assertions) && !updated_by_package_manager(&handle) {
                            watch_for_updates(handle);
                        }
                    }
                    Err(error) => startup_failed(&handle, &error),
                }
            });
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("DBober could not start");

    app.run(|app, event| {
        if let RunEvent::Exit = event {
            stop_server(app);
        }
    });
}

/// The window stays on the loading page or the local server. Anything else, such as a link to a
/// provider's key page, opens in the default browser.
fn allow_navigation(app: &AppHandle, url: &Url) -> bool {
    if matches!(url.scheme(), "tauri" | "about" | "data" | "blob") || url.host_str() == Some("tauri.localhost") {
        return true;
    }
    if is_server_url(app, url) {
        return true;
    }
    open_external(app, url);
    false
}

/// Whether the URL is a page of the local server.
fn is_server_url(app: &AppHandle, url: &Url) -> bool {
    let origin = app.state::<Server>().origin.lock().unwrap().clone();
    origin.is_some_and(|origin| url.origin().ascii_serialization() == origin.trim_end_matches('/'))
}

/// A second window for a page the main window opens in a new tab, such as a report's standalone
/// page. It shares the main window's web context (and so its sign-in), and the page loads into it
/// as the opener asked. Its own links follow the main window's rules.
fn open_page_window(app: &AppHandle, features: NewWindowFeatures) -> tauri::Result<WebviewWindow> {
    static NEXT: AtomicU32 = AtomicU32::new(1);
    let label = format!("page-{}", NEXT.fetch_add(1, Ordering::Relaxed));
    let nav = app.clone();
    let popup = app.clone();
    WebviewWindowBuilder::new(
        app,
        label,
        WebviewUrl::External("about:blank".parse().expect("about:blank is a URL")),
    )
    .title("DBober")
    .inner_size(1100.0, 800.0)
    .min_inner_size(600.0, 400.0)
    .window_features(features)
    .initialization_script(LINKS_SCRIPT)
    .on_document_title_changed(|window, title| {
        let _ = window.set_title(&title);
    })
    .on_navigation(move |url| allow_navigation(&nav, url))
    .on_new_window(move |url, _| {
        open_external(&popup, &url);
        NewWindowResponse::Deny
    })
    .on_download(save_download)
    .build()
}

/// Files the server sends as downloads, such as blobs, go to the Downloads folder.
fn save_download<R: tauri::Runtime>(webview: tauri::Webview<R>, event: DownloadEvent) -> bool {
    if let DownloadEvent::Requested { url, destination } = event {
        let Ok(dir) = webview.app_handle().path().download_dir() else {
            return false;
        };
        let name = destination
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .or_else(|| url.path_segments().and_then(|mut s| s.next_back().map(str::to_string)))
            .filter(|n| !n.is_empty())
            .unwrap_or_else(|| "download".to_string());
        *destination = free_path(&dir, &name);
    }
    true
}

fn open_external(app: &AppHandle, url: &Url) {
    if matches!(url.scheme(), "http" | "https" | "mailto") {
        let _ = app.opener().open_url(url.as_str(), None::<&str>);
    }
}

/// Starts the server and returns the sign-in URL once it answers.
async fn start_server(app: &AppHandle) -> Result<Url, String> {
    let paths = app.path();
    // On Windows, Tauri returns extended-length paths (\\?\C:\...). Node cannot resolve its main
    // script from one, so use plain paths everywhere.
    let data_dir = plain(paths.app_data_dir().map_err(|e| format!("No app data folder: {e}"))?);
    let log_dir = plain(paths.app_log_dir().map_err(|e| format!("No log folder: {e}"))?);
    let resources = plain(paths.resource_dir().map_err(|e| format!("No resource folder: {e}"))?);
    fs::create_dir_all(&data_dir).map_err(|e| format!("Could not create {}: {e}", data_dir.display()))?;
    fs::create_dir_all(&log_dir).map_err(|e| format!("Could not create {}: {e}", log_dir.display()))?;
    let log_path = log_dir.join("server.log");
    let mut log = open_log(&log_path)?;

    let port = free_port()?;
    let token = random_token()?;
    let script = resources.join("server").join("main.mjs");
    let web = resources.join("web");
    if !script.exists() {
        return Err(format!(
            "The DBober server is missing from the app: {}",
            script.display()
        ));
    }

    // The key that encrypts saved passwords lives in the OS keychain; the server gets it over
    // stdin, where no other process can read it (an environment variable would show in `ps`).
    let key_dir = data_dir.clone();
    let key = tauri::async_runtime::spawn_blocking(move || secret_key::load(&key_dir))
        .await
        .map_err(|e| e.to_string())??;

    let command = app
        .shell()
        .sidecar("node")
        .map_err(|e| format!("The bundled Node.js runtime is missing: {e}"))?
        .args(["--disable-warning=ExperimentalWarning".to_string(), path_arg(&script)])
        .current_dir(&resources)
        .envs([
            ("DBOBER_DESKTOP", "1".to_string()),
            ("DBOBER_ACCESS_TOKEN", token.clone()),
            ("DBOBER_DATA_DIR", path_arg(&data_dir)),
            ("DBOBER_WEB_DIST", path_arg(&web)),
            // Part of the log export: only this file has what a crash of the runtime printed.
            ("DBOBER_SHELL_LOG", path_arg(&log_path)),
            ("HOST", "127.0.0.1".to_string()),
            ("PORT", port.to_string()),
            ("NODE_ENV", "production".to_string()),
            // DuckDB calls run on Node's worker threads, 4 by default: a few slow lake reads would
            // hold up every other query, file read and host name lookup.
            ("UV_THREADPOOL_SIZE", "16".to_string()),
            // Settings meant for a server install would change how the desktop app signs in.
            ("DBOBER_PASSWORD", String::new()),
            ("DBOBER_AUTH", String::new()),
            ("DBOBER_PUBLIC_URL", String::new()),
            ("NODE_OPTIONS", String::new()),
            ("DBOBER_SECRET", String::new()),
            (
                "DBOBER_KEY_FROM_STDIN",
                if key.key().is_some() { "1" } else { "" }.to_string(),
            ),
        ]);

    let _ = writeln!(log, "--- DBober {} starting on port {port}", app.package_info().version);
    let _ = writeln!(log, "--- {}", key.describe());
    let (mut events, mut child) = command
        .spawn()
        .map_err(|e| format!("Could not start the DBober server: {e}"))?;
    if let Some(k) = key.key() {
        if let Err(e) = child.write(format!("{k}\n").as_bytes()) {
            let _ = child.kill();
            return Err(format!("Could not hand the encryption key to the server: {e}"));
        }
    }
    *app.state::<Server>().child.lock().unwrap() = Some(child);

    // Copy the server's output to the log, and notice if it stops.
    let (exited_tx, exited_rx) = std::sync::mpsc::channel::<String>();
    tauri::async_runtime::spawn(async move {
        while let Some(event) = events.recv().await {
            match event {
                CommandEvent::Stdout(line) | CommandEvent::Stderr(line) => {
                    let _ = log.write_all(&line);
                    if !line.ends_with(b"\n") {
                        let _ = log.write_all(b"\n");
                    }
                }
                CommandEvent::Error(error) => {
                    let _ = writeln!(log, "error: {error}");
                }
                CommandEvent::Terminated(status) => {
                    let _ = writeln!(log, "--- server exited ({:?})", status.code);
                    let _ = exited_tx.send(format!("The DBober server stopped (exit code {:?}).", status.code));
                    break;
                }
                _ => {}
            }
        }
    });

    let origin = format!("http://127.0.0.1:{port}");
    let ready = tauri::async_runtime::spawn_blocking(move || wait_until_ready(port, &exited_rx))
        .await
        .map_err(|e| e.to_string())?;
    if let Err(error) = ready {
        stop_server(app);
        return Err(format!("{error}\n\nDetails are in {}", log_path.display()));
    }
    *app.state::<Server>().origin.lock().unwrap() = Some(origin.clone());
    Url::parse(&format!("{origin}/#token={token}")).map_err(|e| e.to_string())
}

fn wait_until_ready(port: u16, exited: &std::sync::mpsc::Receiver<String>) -> Result<(), String> {
    let started = Instant::now();
    while started.elapsed() < STARTUP_TIMEOUT {
        if let Ok(message) = exited.try_recv() {
            return Err(message);
        }
        if healthy(port) {
            return Ok(());
        }
        std::thread::sleep(Duration::from_millis(150));
    }
    Err(format!(
        "The DBober server did not answer within {} seconds.",
        STARTUP_TIMEOUT.as_secs()
    ))
}

/// A plain HTTP GET of /healthz, to avoid an HTTP client dependency for one request.
fn healthy(port: u16) -> bool {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(500)) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    let request = format!("GET /healthz HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n");
    if stream.write_all(request.as_bytes()).is_err() {
        return false;
    }
    let mut head = [0u8; 16];
    match stream.read(&mut head) {
        Ok(n) => n >= 12 && head[..n].starts_with(b"HTTP/1.1 200"),
        Err(_) => false,
    }
}

fn free_port() -> Result<u16, String> {
    let listener = TcpListener::bind(("127.0.0.1", 0)).map_err(|e| format!("No free local port: {e}"))?;
    listener.local_addr().map(|a| a.port()).map_err(|e| e.to_string())
}

/// 32 random bytes as hex: the per-launch access token.
fn random_token() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|e| format!("No randomness for the access token: {e}"))?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

fn open_log(path: &Path) -> Result<File, String> {
    // Keep one previous run's log, so a crash report survives the next launch.
    if fs::metadata(path).map(|m| m.len() > 2_000_000).unwrap_or(false) {
        let _ = fs::rename(path, path.with_extension("log.old"));
    }
    OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .map_err(|e| format!("Could not open {}: {e}", path.display()))
}

/// "report.csv", then "report (1).csv", and so on, so a download never overwrites a file.
fn free_path(dir: &Path, name: &str) -> PathBuf {
    let name = Path::new(name)
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "download".into());
    let candidate = dir.join(&name);
    if !candidate.exists() {
        return candidate;
    }
    let (stem, ext) = match name.rfind('.') {
        Some(i) if i > 0 => (&name[..i], &name[i..]),
        _ => (name.as_str(), ""),
    };
    (1..)
        .map(|i| dir.join(format!("{stem} ({i}){ext}")))
        .find(|p| !p.exists())
        .unwrap()
}

/// `\\?\C:\Program Files\DBober` becomes `C:\Program Files\DBober`; other paths stay as they are.
fn plain(path: PathBuf) -> PathBuf {
    dunce::simplified(&path).to_path_buf()
}

fn path_arg(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

fn stop_server(app: &AppHandle) {
    if let Some(child) = app.state::<Server>().child.lock().unwrap().take() {
        let _ = child.kill();
    }
}

fn startup_failed(app: &AppHandle, error: &str) {
    let handle = app.clone();
    app.dialog()
        .message(format!("DBober could not start.\n\n{error}"))
        .title("DBober")
        .kind(MessageDialogKind::Error)
        .show(move |_| handle.exit(1));
}

/// True when a distribution package (the Arch Linux one) installed DBober: its package manager
/// updates it, and the built-in updater, which installs `.deb` files with dpkg, must stay out.
/// Such packages add the marker file `package-manager` next to the app's resources.
fn updated_by_package_manager(app: &AppHandle) -> bool {
    app.path()
        .resource_dir()
        .map(|dir| dir.join("package-manager").exists())
        .unwrap_or(false)
}

/// Checks GitHub Releases now and then once a day; asks before installing anything.
fn watch_for_updates(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let mut declined: Option<String> = None;
        loop {
            if let Err(error) = check_for_update(&app, &mut declined).await {
                eprintln!("Update check failed: {error}");
            }
            tokio::time::sleep(UPDATE_INTERVAL).await;
        }
    });
}

async fn check_for_update(app: &AppHandle, declined: &mut Option<String>) -> Result<(), String> {
    let update = app
        .updater()
        .map_err(|e| e.to_string())?
        .check()
        .await
        .map_err(|e| e.to_string())?;
    let Some(update) = update else { return Ok(()) };
    if declined.as_deref() == Some(update.version.as_str()) {
        return Ok(());
    }

    let mut notes = update.body.clone().unwrap_or_default();
    if notes.chars().count() > 700 {
        notes = notes.chars().take(700).collect::<String>() + "…";
    }
    let message = format!(
        "DBober {} is available. You have {}.\n\n{}",
        update.version,
        update.current_version,
        notes.trim()
    );
    let dialog = app
        .dialog()
        .message(message)
        .title("Update available")
        .buttons(MessageDialogButtons::OkCancelCustom(
            "Update and restart".into(),
            "Later".into(),
        ));
    let accepted = tauri::async_runtime::spawn_blocking(move || dialog.blocking_show())
        .await
        .unwrap_or(false);
    if !accepted {
        *declined = Some(update.version.clone());
        return Ok(());
    }

    let bytes = update.download(|_, _| {}, || {}).await.map_err(|e| e.to_string())?;
    // The installer replaces the bundled Node.js, which Windows keeps locked while it runs.
    stop_server(app);
    update.install(bytes).map_err(|e| e.to_string())?;
    app.restart();
}
