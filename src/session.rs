use std::collections::HashMap;
use std::ffi::OsStr;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use rfd::FileDialog;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tao::platform::windows::WindowExtWindows;
use tao::window::Window;
use windows_sys::Win32::Graphics::Dwm::{DWMWA_USE_IMMERSIVE_DARK_MODE, DwmSetWindowAttribute};

use crate::document::Document;
use crate::{AppResult, markdown, open_external};

type TabId = u64;
pub type ImageFolders = Mutex<HashMap<u64, PathBuf>>;

#[derive(Deserialize)]
#[serde(tag = "command", rename_all = "camelCase")]
pub enum Command {
    Ready,
    New,
    Open {
        tab: Option<TabId>,
    },
    OpenLinked {
        tab: TabId,
        target: String,
    },
    OpenExternal {
        target: String,
    },
    Save {
        tab: TabId,
        text: String,
        save_as: bool,
    },
    Render {
        tab: TabId,
        text: String,
    },
    CloseTab {
        tab: TabId,
    },
    Theme {
        dark: bool,
    },
    FontLicense,
    Quit,
}

struct Tab {
    document: Document,
    image_revision: u64,
}

#[derive(Default, Serialize)]
pub struct OpenedFiles {
    documents: Vec<Value>,
    warnings: Vec<String>,
}

#[derive(Default)]
pub struct Session {
    tabs: HashMap<TabId, Tab>,
    sequence: u64,
    untitled: u32,
    startup_files: Vec<PathBuf>,
    pub image_folders: Arc<ImageFolders>,
    pub ready: bool,
}

impl Session {
    pub fn new(startup_files: Vec<PathBuf>) -> Self {
        Self {
            startup_files,
            ..Self::default()
        }
    }

    pub fn receive_files(&mut self, paths: Vec<PathBuf>) -> Option<OpenedFiles> {
        if self.ready {
            Some(self.open_files(paths))
        } else {
            self.startup_files.extend(paths);
            None
        }
    }

    pub fn handle(&mut self, command: Command, window: &Window) -> AppResult<Value> {
        match command {
            Command::Ready => {
                self.ready = true;
                let paths = std::mem::take(&mut self.startup_files);
                Ok(json!(self.open_files(paths)))
            }
            Command::New => {
                self.untitled += 1;
                Ok(self.insert(Document::untitled(self.untitled), "", None))
            }
            Command::Open { tab } => {
                let path = tab
                    .and_then(|id| self.tabs.get(&id))
                    .and_then(|tab| tab.document.path());
                let paths = file_dialog(window, path)
                    .add_filter("All files", &["*"])
                    .set_title("Open file")
                    .pick_files()
                    .unwrap_or_default();
                Ok(json!(self.open_files(paths)))
            }
            Command::OpenLinked { tab, target } => {
                let folder = self
                    .tab(tab)?
                    .document
                    .path()
                    .and_then(Path::parent)
                    .ok_or("Save this document before opening relative links.")?;
                let relative = markdown::relative_path(&target)
                    .filter(|path| is_supported(path))
                    .ok_or("This link needs to point to a Markdown or JSON file.")?;
                let path = folder.join(relative);
                let fragment = target.split_once('#').map(|(_, fragment)| fragment);
                self.open(&path, fragment)
            }
            Command::OpenExternal { target } => {
                open_external(window, &target)?;
                Ok(Value::Null)
            }
            Command::Save { tab, text, save_as } => self.save(tab, &text, save_as, window),
            Command::Render { tab, text } => {
                let tab_ref = self.tab(tab)?;
                // JSON is rendered in the UI (key order is preserved there);
                // the host only renders Markdown.
                let rendered = if tab_ref.document.kind().is_json() {
                    markdown::Rendered::empty()
                } else {
                    markdown::render(&text, tab_ref.image_revision)
                };
                Ok(json!(rendered))
            }
            Command::CloseTab { tab } => {
                if let Some(tab) = self.tabs.remove(&tab) {
                    self.image_folders
                        .lock()
                        .unwrap()
                        .remove(&tab.image_revision);
                }
                Ok(Value::Null)
            }
            Command::Theme { dark } => {
                let enabled = i32::from(dark);
                // Windows 10 and 11 use this flag for the native title bar.
                unsafe {
                    DwmSetWindowAttribute(
                        window.hwnd() as _,
                        DWMWA_USE_IMMERSIVE_DARK_MODE as u32,
                        (&raw const enabled).cast(),
                        size_of_val(&enabled) as u32,
                    );
                }
                Ok(Value::Null)
            }
            Command::FontLicense => Ok(json!(include_str!("../assets/google-sans-OFL.txt"))),
            Command::Quit => Ok(Value::Null),
        }
    }

    fn tab(&self, id: TabId) -> AppResult<&Tab> {
        self.tabs
            .get(&id)
            .ok_or_else(|| "This document is no longer open.".into())
    }

    fn tab_for_path(&self, path: &Path) -> Option<TabId> {
        self.tabs
            .iter()
            .find_map(|(&id, tab)| (tab.document.path() == Some(path)).then_some(id))
    }

    fn open_files(&mut self, paths: Vec<PathBuf>) -> OpenedFiles {
        let mut opened = OpenedFiles::default();
        for path in paths {
            match self.open(&path, None) {
                Ok(tab) => opened.documents.push(tab),
                Err(error) => opened.warnings.push(error.to_string()),
            }
        }
        opened
    }

    fn open(&mut self, path: &Path, fragment: Option<&str>) -> AppResult<Value> {
        let name = path
            .file_name()
            .unwrap_or(path.as_os_str())
            .to_string_lossy();
        let error = |error| format!("Could not open {name}. {error}");
        let path = fs::canonicalize(path).map_err(error)?;
        if let Some(id) = self.tab_for_path(&path) {
            return Ok(json!({ "id": id, "fragment": fragment }));
        }
        let (document, text) = Document::read(path).map_err(error)?;
        Ok(self.insert(document, &text, fragment))
    }

    fn insert(&mut self, document: Document, text: &str, fragment: Option<&str>) -> Value {
        self.sequence += 1;
        let id = self.sequence;
        if let Some(folder) = document.path().and_then(Path::parent) {
            self.image_folders
                .lock()
                .unwrap()
                .insert(id, folder.to_owned());
        }
        let rendered = if document.kind().is_json() {
            markdown::Rendered::empty()
        } else {
            markdown::render(text, id)
        };
        let snapshot = json!({
            "id": id,
            "details": document.details(),
            "text": text,
            "rendered": rendered,
            "fragment": fragment,
        });
        self.tabs.insert(
            id,
            Tab {
                document,
                image_revision: id,
            },
        );
        snapshot
    }

    fn save(&mut self, id: TabId, text: &str, save_as: bool, window: &Window) -> AppResult<Value> {
        let document = &self.tab(id)?.document;
        let previous_path = document.path().map(Path::to_owned);
        let path = match previous_path.as_ref() {
            Some(path) if !save_as => path.clone(),
            _ => {
                let title = if document.kind().is_json() {
                    "Save JSON"
                } else {
                    "Save Markdown"
                };
                let Some(path) = file_dialog(window, document.path())
                    .set_title(title)
                    .set_file_name(document.details().name())
                    .save_file()
                else {
                    return Ok(Value::Null);
                };
                if path.extension().is_none() {
                    let with_extension = path.with_extension(document.kind().default_extension());
                    if with_extension.exists() {
                        return Err("A file with that name already exists. Select its full name in Save As.".into());
                    }
                    with_extension
                } else {
                    path
                }
            }
        };
        let path = fs::canonicalize(&path).unwrap_or(path);
        if self.tab_for_path(&path).is_some_and(|other| other != id) {
            return Err("That file is open in another tab. Choose a different name.".into());
        }
        let tab = self.tabs.get_mut(&id).unwrap();
        tab.document
            .save(path, text)
            .map_err(|error| format!("Could not save the file. {error}"))?;
        if tab.document.path() != previous_path.as_deref() {
            let mut folders = self.image_folders.lock().unwrap();
            folders.remove(&tab.image_revision);
            self.sequence += 1;
            tab.image_revision = self.sequence;
            if let Some(folder) = tab.document.path().and_then(Path::parent) {
                folders.insert(tab.image_revision, folder.to_owned());
            }
        }
        Ok(json!(tab.document.details()))
    }
}

fn file_dialog(window: &Window, path: Option<&Path>) -> FileDialog {
    let mut dialog = FileDialog::new()
        .set_parent(window)
        .add_filter("Markdown", &["md", "markdown", "mdown", "mkd", "mdx"])
        .add_filter("JSON", &["json"]);
    if let Some(folder) = path.and_then(Path::parent) {
        dialog = dialog.set_directory(folder);
    }
    dialog
}

pub fn is_markdown(path: &Path) -> bool {
    path.extension()
        .and_then(OsStr::to_str)
        .is_some_and(|extension| {
            matches!(
                extension.to_ascii_lowercase().as_str(),
                "md" | "markdown" | "mdown" | "mkd" | "mdx"
            )
        })
}

pub fn is_json(path: &Path) -> bool {
    path.extension()
        .and_then(OsStr::to_str)
        .is_some_and(|extension| extension.eq_ignore_ascii_case("json"))
}

pub fn is_supported(path: &Path) -> bool {
    is_markdown(path) || is_json(path)
}

