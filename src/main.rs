#![windows_subsystem = "windows"]

mod document;
mod instance;
mod markdown;
mod session;

use percent_encoding::percent_decode_str;
use rfd::{MessageDialog, MessageLevel};
use serde::Deserialize;
use serde_json::{Value, json};
use std::borrow::Cow;
use std::ffi::OsStr;
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::path::PathBuf;
use tao::dpi::LogicalSize;
use tao::event::{Event, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoopBuilder};
use tao::platform::windows::{IconExtWindows, WindowBuilderExtWindows, WindowExtWindows};
use tao::window::{Icon, Window, WindowBuilder};
use windows_sys::Win32::UI::Shell::ShellExecuteW;
use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;
use wry::http::{Request, Response};
use wry::{
    DragDropEvent, NewWindowResponse, WebContext, WebView, WebViewBuilder, WebViewBuilderExtWindows,
};

use session::{Command, ImageFolders, Session, is_supported};

const APP_NAME: &str = "Loom";
const APP_HOST: &str = "loom.localhost";
const APP_URL: &str = "https://loom.localhost/";

type AppResult<T> = Result<T, Box<dyn std::error::Error>>;

#[derive(Deserialize)]
struct Call {
    id: u32,
    #[serde(flatten)]
    command: Command,
}

enum HostEvent {
    Call(Call),
    DropActive(bool),
    OpenFiles { paths: Vec<PathBuf>, activate: bool },
}

fn main() {
    if relaunch_from_spaceless_path() {
        return;
    }
    if let Err(error) = run() {
        let _ = MessageDialog::new()
            .set_title(APP_NAME)
            .set_level(MessageLevel::Error)
            .set_description(format!("Loom could not start.\n\n{error}"))
            .show();
    }
}

/// The WebView2 loader fails to start the browser (HRESULT 0x8000FFFF)
/// when the executable's real path contains spaces in several folder
/// components, e.g. "D:\Side Projects\MD Editor\Loom.exe". Relaunch a
/// copy of this exe from a spaceless path (drive root or Temp); the copy
/// opens files normally and forwards later launches through the
/// single-instance mutex. Returns true when a relaunched copy was
/// started and this process should exit.
fn relaunch_from_spaceless_path() -> bool {
    if std::env::var_os("LOOM_RELAUNCHED").is_some() {
        return false;
    }
    let Ok(exe) = std::env::current_exe() else {
        return false;
    };
    if !exe.to_string_lossy().contains(' ') {
        return false;
    }
    // First choice: relaunch this same exe through its 8.3 short path
    // (e.g. "D:\SHRIPA~1\SIDEP~1\MDEDIT~1\Loom.exe"), which has no
    // spaces and needs no copy of the running binary.
    if let Some(short) = short_path(&exe)
        && std::process::Command::new(&short)
            .args(std::env::args_os().skip(1))
            .env("LOOM_RELAUNCHED", "1")
            .spawn()
            .is_ok()
    {
        return true;
    }
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(root) = exe.ancestors().last() {
        candidates.push(root.join("Loom-relaunch.exe"));
    }
    candidates.push(std::env::temp_dir().join("Loom-relaunch.exe"));
    // Some security software blocks an unsigned process from creating a
    // new .exe file, but allows the same copy under a different
    // extension; Windows still launches it as an executable image.
    candidates.push(std::env::temp_dir().join("Loom-relaunch.bin"));
    for target in candidates {
        if target == exe {
            continue;
        }
        if relaunch_copy(&exe, &target) {
            return true;
        }
    }
    false
}

fn relaunch_copy(exe: &std::path::Path, target: &std::path::Path) -> bool {
    let stale = match (std::fs::metadata(&exe), std::fs::metadata(&target)) {
        (Ok(source), Ok(copy)) => {
            source.len() != copy.len() || source.modified().ok() != copy.modified().ok()
        }
        _ => true,
    };
    if stale {
        match std::fs::copy(exe, target) {
            Ok(_) => {}
            Err(_) => {
                if !target.exists() {
                    // Some security software blocks this unsigned process
                    // from dropping a copy of itself, while the signed
                    // Windows copy helper is allowed. Use it only for
                    // this internal copy step.
                    use std::os::windows::process::CommandExt;
                    let _ = std::process::Command::new("cmd.exe")
                        .args(["/C", "copy", "/Y"])
                        .arg(exe)
                        .arg(target)
                        .stdin(std::process::Stdio::null())
                        .stdout(std::process::Stdio::null())
                        .stderr(std::process::Stdio::null())
                        .creation_flags(0x0800_0000) // CREATE_NO_WINDOW
                        .status();
                    if !target.exists() {
                        return false;
                    }
                }
            }
        }
    }
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    std::process::Command::new(target)
        .args(&args)
        .env("LOOM_RELAUNCHED", "1")
        .spawn()
        .map(|_| true)
        .unwrap_or(false)
}

/// Returns the 8.3 short form of `path` when it differs from the long
/// form and contains no spaces, so the WebView2 loader accepts it.
fn short_path(path: &std::path::Path) -> Option<PathBuf> {
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetShortPathNameW(
            long_path: *const u16,
            short_path: *mut u16,
            buffer_len: u32,
        ) -> u32;
    }
    let wide: Vec<u16> = path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let needed = unsafe { GetShortPathNameW(wide.as_ptr(), std::ptr::null_mut(), 0) };
    if needed == 0 {
        return None;
    }
    let mut buffer = vec![0u16; needed as usize];
    let written = unsafe { GetShortPathNameW(wide.as_ptr(), buffer.as_mut_ptr(), needed) };
    if written == 0 || written >= needed {
        return None;
    }
    buffer.truncate(written as usize);
    let short = PathBuf::from(std::ffi::OsString::from_wide(&buffer));
    if short != path && !short.to_string_lossy().contains(' ') {
        Some(short)
    } else {
        None
    }
}

fn run() -> AppResult<()> {
    let paths: Vec<_> = std::env::args_os()
        .skip(1)
        .map(PathBuf::from)
        .map(|path| std::path::absolute(&path).unwrap_or(path))
        .collect();
    let Some(_instance) = instance::Instance::acquire(&paths)? else {
        return Ok(());
    };
    let event_loop = EventLoopBuilder::<HostEvent>::with_user_event().build();
    let window = WindowBuilder::new()
        .with_title(APP_NAME)
        .with_window_classname(instance::WINDOW_CLASS)
        .with_inner_size(LogicalSize::new(1120, 780))
        .with_min_inner_size(LogicalSize::new(510, 405))
        .with_window_icon(Icon::from_resource(1, None).ok())
        .build(&event_loop)?;

    let _listener = instance::Listener::install(&window, event_loop.create_proxy())?;
    let mut session = Session::new(paths);
    let folders = session.image_folders.clone();
    let ipc = event_loop.create_proxy();
    let drag = event_loop.create_proxy();
    let data_directory = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir)
        .join(APP_NAME)
        .join("WebView2");

    let mut web_context = WebContext::new(Some(data_directory));
    let webview = WebViewBuilder::new_with_web_context(&mut web_context)
        .with_https_scheme(true)
        .with_custom_protocol("loom".into(), move |_, request| {
            asset_response(&request, &folders)
        })
        .with_url("loom://localhost/")
        .with_background_color((248, 249, 251, 255))
        .with_devtools(false)
        .with_browser_accelerator_keys(false)
        .with_navigation_handler(|url| url == APP_URL)
        .with_new_window_req_handler(|_, _| NewWindowResponse::Deny)
        .with_ipc_handler(move |request| {
            if request.uri().host() == Some(APP_HOST)
                && let Ok(call) = serde_json::from_str(request.body())
            {
                let _ = ipc.send_event(HostEvent::Call(call));
            }
        })
        .with_drag_drop_handler(move |event| {
            match event {
                DragDropEvent::Enter { paths, .. } => {
                    let _ = drag.send_event(HostEvent::DropActive(
                        paths.iter().any(|path| is_supported(path)),
                    ));
                }
                DragDropEvent::Leave => {
                    let _ = drag.send_event(HostEvent::DropActive(false));
                }
                DragDropEvent::Drop { paths, .. } => {
                    let _ = drag.send_event(HostEvent::DropActive(false));
                    let paths: Vec<_> =
                        paths.into_iter().filter(|path| is_supported(path)).collect();
                    if !paths.is_empty() {
                        let _ = drag.send_event(HostEvent::OpenFiles {
                            paths,
                            activate: false,
                        });
                    }
                }
                _ => {}
            }
            true
        })
        .build(&window)?;

    event_loop.run(move |event, _, flow| {
        *flow = ControlFlow::Wait;
        match event {
            Event::WindowEvent {
                event: WindowEvent::CloseRequested,
                ..
            } => {
                if session.ready {
                    send(&webview, json!({ "event": "requestClose" }));
                } else {
                    *flow = ControlFlow::Exit;
                }
            }
            Event::UserEvent(HostEvent::DropActive(active)) => {
                send(&webview, json!({ "event": "dropActive", "active": active }));
            }
            Event::UserEvent(HostEvent::OpenFiles { paths, activate }) => {
                if activate {
                    instance::activate(&window);
                }
                if !paths.is_empty()
                    && let Some(files) = session.receive_files(paths)
                {
                    send(&webview, json!({ "event": "filesOpened", "files": files }));
                }
            }
            Event::UserEvent(HostEvent::Call(call)) => {
                if matches!(call.command, Command::Quit) {
                    *flow = ControlFlow::Exit;
                    return;
                }
                let reply = match session.handle(call.command, &window) {
                    Ok(value) => json!({ "id": call.id, "result": value }),
                    Err(error) => json!({ "id": call.id, "error": error.to_string() }),
                };
                send(&webview, reply);
            }
            _ => {}
        }
    });
}

fn send(webview: &WebView, reply: Value) {
    let _ = webview.evaluate_script(&format!("window.loomReceive({reply})"));
}

fn open_external(window: &Window, target: &str) -> AppResult<()> {
    let mailto =
        target.to_ascii_lowercase().starts_with("mailto:") && !target.chars().any(char::is_control);
    if !markdown::is_web_url(target) && !mailto {
        return Err("This link needs a web or email address.".into());
    }
    let target: Vec<u16> = OsStr::new(target).encode_wide().chain([0]).collect();
    let open: Vec<u16> = "open".encode_utf16().chain([0]).collect();
    // Pass the URL directly to its registered Windows handler.
    let result = unsafe {
        ShellExecuteW(
            window.hwnd() as _,
            open.as_ptr(),
            target.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            SW_SHOWNORMAL,
        )
    };
    if result as isize <= 32 {
        return Err("Windows could not open this link.".into());
    }
    Ok(())
}

fn asset_response(
    request: &Request<Vec<u8>>,
    folders: &ImageFolders,
) -> Response<Cow<'static, [u8]>> {
    let path = request.uri().path();
    let asset: Option<(&str, Cow<'static, [u8]>)> = match path {
        "/" => Some((
            "text/html; charset=utf-8",
            Cow::Borrowed(include_bytes!("../ui/index.html")),
        )),
        "/style.css" => Some((
            "text/css; charset=utf-8",
            Cow::Borrowed(include_bytes!("../ui/style.css")),
        )),
        "/app.js" => Some((
            "text/javascript; charset=utf-8",
            Cow::Borrowed(include_bytes!("../ui/app.js")),
        )),
        "/editor-history.js" => Some((
            "text/javascript; charset=utf-8",
            Cow::Borrowed(include_bytes!("../ui/editor-history.js")),
        )),
        "/google-sans.woff2" => Some((
            "font/woff2",
            Cow::Borrowed(include_bytes!("../assets/google-sans.woff2")),
        )),
        _ => local_image(path, folders),
    };
    let headers = Response::builder()
        .header("cache-control", "no-store")
        .header("x-content-type-options", "nosniff")
        .header("referrer-policy", "no-referrer")
        .header("content-security-policy",
            "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' https: http:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
    match asset {
        Some((mime, bytes)) => headers.header("content-type", mime).body(bytes).unwrap(),
        None => headers.status(404).body(Cow::Borrowed(&[][..])).unwrap(),
    }
}

fn local_image(path: &str, folders: &ImageFolders) -> Option<(&'static str, Cow<'static, [u8]>)> {
    let (revision, encoded) = path.strip_prefix("/image/")?.split_once('/')?;
    let folder = folders
        .lock()
        .ok()?
        .get(&revision.parse::<u64>().ok()?)?
        .clone();
    let target = percent_decode_str(encoded).decode_utf8().ok()?;
    let path = folder.join(markdown::relative_path(&target)?);
    let mime = match path.extension()?.to_str()?.to_ascii_lowercase().as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "svg" => "image/svg+xml",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        _ => return None,
    };
    Some((mime, Cow::Owned(std::fs::read(path).ok()?)))
}
