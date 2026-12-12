use std::ffi::OsString;
use std::io;
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::path::PathBuf;
use std::ptr::null;
use std::thread;
use std::time::{Duration, Instant};

use tao::event_loop::EventLoopProxy;
use tao::platform::windows::WindowExtWindows;
use tao::window::Window;
use windows_sys::Win32::Foundation::{
    CloseHandle, HANDLE, HWND, LPARAM, LRESULT, WAIT_ABANDONED, WAIT_OBJECT_0, WAIT_TIMEOUT, WPARAM,
};
use windows_sys::Win32::System::DataExchange::COPYDATASTRUCT;
use windows_sys::Win32::System::Threading::{CreateMutexW, ReleaseMutex, WaitForSingleObject};
use windows_sys::Win32::UI::Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    AllowSetForegroundWindow, FindWindowW, GetWindowThreadProcessId, IsIconic, SMTO_ABORTIFHUNG,
    SMTO_BLOCK, SMTO_ERRORONEXIT, SW_RESTORE, SendMessageTimeoutW, SetForegroundWindow, ShowWindow,
    WM_COPYDATA,
};

use crate::HostEvent;

pub const WINDOW_CLASS: &str = "Loom.Editor.2fb26fc5";
const MUTEX_NAME: windows_sys::core::PCWSTR = windows_sys::w!("Local\\Loom.Editor.2fb26fc5");
const OPEN_FILES: usize = 0x4c45_4146;
const MAX_PATH_DATA: usize = 2 * 1024 * 1024;

pub struct Instance {
    handle: HANDLE,
    owns_mutex: bool,
}

impl Instance {
    pub fn acquire(paths: &[PathBuf]) -> io::Result<Option<Self>> {
        let handle = unsafe { CreateMutexW(null(), 0, MUTEX_NAME) };
        if handle.is_null() {
            return Err(io::Error::last_os_error());
        }
        let mut instance = Self {
            handle,
            owns_mutex: false,
        };
        let window_class: Vec<_> = WINDOW_CLASS.encode_utf16().chain([0]).collect();
        let deadline = Instant::now() + Duration::from_secs(12);

        loop {
            match unsafe { WaitForSingleObject(handle, 0) } {
                WAIT_OBJECT_0 | WAIT_ABANDONED => {
                    instance.owns_mutex = true;
                    return Ok(Some(instance));
                }
                WAIT_TIMEOUT => {
                    let hwnd = unsafe { FindWindowW(window_class.as_ptr(), null()) };
                    if !hwnd.is_null() && forward(hwnd, paths)? {
                        return Ok(None);
                    }
                    if Instant::now() >= deadline {
                        return Err(io::Error::new(
                            io::ErrorKind::TimedOut,
                            "Loom’s window is busy. Try opening the files again.",
                        ));
                    }
                    thread::sleep(Duration::from_millis(40));
                }
                _ => return Err(io::Error::last_os_error()),
            }
        }
    }
}

impl Drop for Instance {
    fn drop(&mut self) {
        unsafe {
            if self.owns_mutex {
                ReleaseMutex(self.handle);
            }
            CloseHandle(self.handle);
        }
    }
}

fn forward(hwnd: HWND, paths: &[PathBuf]) -> io::Result<bool> {
    let mut payload: Vec<u16> = paths
        .iter()
        .flat_map(|path| path.as_os_str().encode_wide().chain([0]))
        .collect();
    let length = payload.len() * size_of::<u16>();
    if length > MAX_PATH_DATA {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "The file list is too long.",
        ));
    }
    let data = COPYDATASTRUCT {
        dwData: OPEN_FILES,
        cbData: length as u32,
        lpData: payload.as_mut_ptr().cast(),
    };
    let mut reply = 0;
    let mut process_id = 0;
    // Explorer can pass its foreground activation to the existing window.
    let sent = unsafe {
        GetWindowThreadProcessId(hwnd, &mut process_id);
        if process_id != 0 {
            AllowSetForegroundWindow(process_id);
        }
        SendMessageTimeoutW(
            hwnd,
            WM_COPYDATA,
            0,
            (&raw const data) as LPARAM,
            SMTO_BLOCK | SMTO_ABORTIFHUNG | SMTO_ERRORONEXIT,
            1200,
            &mut reply,
        )
    };
    Ok(sent != 0 && reply == 1)
}

pub struct Listener {
    hwnd: HWND,
    _proxy: Box<EventLoopProxy<HostEvent>>,
}

impl Listener {
    pub fn install(window: &Window, proxy: EventLoopProxy<HostEvent>) -> io::Result<Self> {
        let proxy = Box::new(proxy);
        let hwnd = window.hwnd() as HWND;
        let data = (&raw const *proxy) as usize;
        if unsafe { SetWindowSubclass(hwnd, Some(receive), 1, data) } == 0 {
            return Err(io::Error::other(
                "Loom could not register its file-opening window.",
            ));
        }
        Ok(Self {
            hwnd,
            _proxy: proxy,
        })
    }
}

impl Drop for Listener {
    fn drop(&mut self) {
        unsafe { RemoveWindowSubclass(self.hwnd, Some(receive), 1) };
    }
}

unsafe extern "system" fn receive(
    hwnd: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    _: usize,
    context: usize,
) -> LRESULT {
    if message == WM_COPYDATA && lparam != 0 {
        // Windows owns the message buffer until this callback returns.
        let data = unsafe { &*(lparam as *const COPYDATASTRUCT) };
        if data.dwData == OPEN_FILES {
            let Some(paths) = (unsafe { copy_paths(data) }) else {
                return 0;
            };
            let proxy = unsafe { &*(context as *const EventLoopProxy<HostEvent>) };
            return isize::from(
                proxy
                    .send_event(HostEvent::OpenFiles {
                        paths,
                        activate: true,
                    })
                    .is_ok(),
            );
        }
    }
    unsafe { DefSubclassProc(hwnd, message, wparam, lparam) }
}

unsafe fn copy_paths(data: &COPYDATASTRUCT) -> Option<Vec<PathBuf>> {
    let bytes = data.cbData as usize;
    if bytes == 0 {
        return Some(Vec::new());
    }
    if bytes > MAX_PATH_DATA
        || bytes % 2 != 0
        || data.lpData.is_null()
        || !(data.lpData as usize).is_multiple_of(align_of::<u16>())
    {
        return None;
    }
    let units = unsafe { std::slice::from_raw_parts(data.lpData.cast::<u16>(), bytes / 2) };
    let list = units.strip_suffix(&[0])?;
    Some(
        list.split(|unit| *unit == 0)
            .map(|path| PathBuf::from(OsString::from_wide(path)))
            .collect(),
    )
}

pub fn activate(window: &Window) {
    let hwnd = window.hwnd() as HWND;
    unsafe {
        if IsIconic(hwnd) != 0 {
            ShowWindow(hwnd, SW_RESTORE);
        }
        SetForegroundWindow(hwnd);
    }
}
