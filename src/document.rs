use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};

use serde::Serialize;

#[derive(Clone, Copy, Default)]
enum Encoding {
    #[default]
    Utf8,
    Utf8Bom,
    Utf16Le,
    Utf16Be,
}

#[derive(Clone, Copy, Default)]
enum Newline {
    #[default]
    Lf,
    Crlf,
    Cr,
}

#[derive(Clone, Copy, Default, PartialEq, Eq)]
pub enum DocumentKind {
    #[default]
    Markdown,
    Json,
}

impl DocumentKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            DocumentKind::Markdown => "markdown",
            DocumentKind::Json => "json",
        }
    }

    pub fn is_json(&self) -> bool {
        matches!(self, DocumentKind::Json)
    }

    pub fn default_extension(&self) -> &'static str {
        match self {
            DocumentKind::Markdown => "md",
            DocumentKind::Json => "json",
        }
    }
}

pub fn kind_for_path(path: &Path) -> DocumentKind {
    match path
        .extension()
        .and_then(std::ffi::OsStr::to_str)
        .map(str::to_ascii_lowercase)
        .as_deref()
    {
        Some("json") => DocumentKind::Json,
        _ => DocumentKind::Markdown,
    }
}

#[derive(Default)]
pub struct Document {
    path: Option<PathBuf>,
    untitled_number: u32,
    encoding: Encoding,
    newline: Newline,
    kind: DocumentKind,
    disk_contents: Vec<u8>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileDetails {
    name: String,
    path: Option<String>,
    encoding: &'static str,
    newline: &'static str,
    kind: &'static str,
}

impl FileDetails {
    pub fn name(&self) -> &str {
        &self.name
    }
}

impl Document {
    pub fn untitled(number: u32) -> Self {
        Self {
            untitled_number: number,
            ..Self::default()
        }
    }

    pub fn read(path: PathBuf) -> io::Result<(Self, String)> {
        let disk_contents = fs::read(&path)?;
        let (encoding, raw) = decode(&disk_contents)?;
        if raw.contains('\0') {
            return Err(invalid_text());
        }
        let newline = if raw.contains("\r\n") {
            Newline::Crlf
        } else if raw.contains('\r') && !raw.contains('\n') {
            Newline::Cr
        } else {
            Newline::Lf
        };
        let text = raw.replace("\r\n", "\n").replace('\r', "\n");
        let kind = kind_for_path(&path);
        Ok((
            Self {
                path: Some(path),
                untitled_number: 0,
                encoding,
                newline,
                kind,
                disk_contents,
            },
            text,
        ))
    }

    pub fn save(&mut self, path: PathBuf, text: &str) -> io::Result<()> {
        let path = if path.exists() {
            fs::canonicalize(&path)?
        } else {
            path
        };
        if self.path.as_ref() == Some(&path) && fs::read(&path)? != self.disk_contents {
            return Err(io::Error::other(
                "The file changed on disk. Use Save As to keep your edits in a new file.",
            ));
        }
        let folder = path
            .parent()
            .ok_or_else(|| io::Error::other("Choose a folder for this file."))?;
        let disk_contents = self.encode(text);
        let mut draft = tempfile::NamedTempFile::new_in(folder)?;
        draft.write_all(&disk_contents)?;
        draft.as_file().sync_all()?;
        draft.persist(&path)?;
        self.kind = kind_for_path(&path);
        self.path = Some(fs::canonicalize(&path).unwrap_or(path));
        self.disk_contents = disk_contents;
        Ok(())
    }

    pub fn path(&self) -> Option<&Path> {
        self.path.as_deref()
    }

    pub fn kind(&self) -> DocumentKind {
        self.kind
    }

    pub fn details(&self) -> FileDetails {
        FileDetails {
            name: self
                .path
                .as_ref()
                .and_then(|path| path.file_name())
                .map_or_else(
                    || match self.untitled_number {
                        0 | 1 => "Untitled.md".to_string(),
                        number => format!("Untitled {number}.md"),
                    },
                    |name| name.to_string_lossy().into_owned(),
                ),
            path: self.path.as_ref().map(|path| display_path(path)),
            encoding: match self.encoding {
                Encoding::Utf8 => "UTF-8",
                Encoding::Utf8Bom => "UTF-8 BOM",
                Encoding::Utf16Le => "UTF-16 LE",
                Encoding::Utf16Be => "UTF-16 BE",
            },
            newline: match self.newline {
                Newline::Lf => "LF",
                Newline::Crlf => "CRLF",
                Newline::Cr => "CR",
            },
            kind: self.kind.as_str(),
        }
    }

    fn encode(&self, text: &str) -> Vec<u8> {
        let raw = match self.newline {
            Newline::Lf => std::borrow::Cow::Borrowed(text),
            Newline::Crlf => text.replace('\n', "\r\n").into(),
            Newline::Cr => text.replace('\n', "\r").into(),
        };
        match self.encoding {
            Encoding::Utf8 => raw.as_bytes().to_vec(),
            Encoding::Utf8Bom => [b"\xef\xbb\xbf", raw.as_bytes()].concat(),
            Encoding::Utf16Le | Encoding::Utf16Be => {
                let little_endian = matches!(self.encoding, Encoding::Utf16Le);
                let mut bytes = if little_endian {
                    vec![0xff, 0xfe]
                } else {
                    vec![0xfe, 0xff]
                };
                for word in raw.encode_utf16() {
                    bytes.extend(if little_endian {
                        word.to_le_bytes()
                    } else {
                        word.to_be_bytes()
                    });
                }
                bytes
            }
        }
    }
}

fn decode(bytes: &[u8]) -> io::Result<(Encoding, String)> {
    if bytes.starts_with(b"\xff\xfe") || bytes.starts_with(b"\xfe\xff") {
        let little_endian = bytes[0] == 0xff;
        let (words, remainder) = bytes[2..].as_chunks::<2>();
        if !remainder.is_empty() {
            return Err(invalid_text());
        }
        let decode_word = if little_endian {
            u16::from_le_bytes
        } else {
            u16::from_be_bytes
        };
        let words: Vec<u16> = words.iter().copied().map(decode_word).collect();
        let encoding = if little_endian {
            Encoding::Utf16Le
        } else {
            Encoding::Utf16Be
        };
        return String::from_utf16(&words)
            .map(|text| (encoding, text))
            .map_err(|_| invalid_text());
    }
    let (encoding, raw) = match bytes.strip_prefix(b"\xef\xbb\xbf") {
        Some(raw) => (Encoding::Utf8Bom, raw),
        None => (Encoding::Utf8, bytes),
    };
    std::str::from_utf8(raw)
        .map(|text| (encoding, text.to_owned()))
        .map_err(|_| invalid_text())
}

fn invalid_text() -> io::Error {
    io::Error::new(
        io::ErrorKind::InvalidData,
        "This file needs to be UTF-8 or UTF-16 text.",
    )
}

fn display_path(path: &Path) -> String {
    let path = path.to_string_lossy();
    if let Some(unc) = path.strip_prefix(r"\\?\UNC\") {
        return format!(r"\\{unc}");
    }
    path.strip_prefix(r"\\?\").unwrap_or(&path).to_owned()
}
