# Loom

**[Product page](https://shripad735.github.io/loom/)** · **[Download](https://github.com/Shripad735/loom/releases/latest/download/Loom.exe)** · [Source](https://github.com/Shripad735/loom) · [MIT](LICENSE)

## Download

**[Download Loom.exe](https://github.com/Shripad735/loom/releases/latest/download/Loom.exe)** — 1.4 MB, Windows 10/11. All versions are in [Releases](https://github.com/Shripad735/loom/releases).

Loom is a portable Windows reader and editor for Markdown and JSON. Run `Loom.exe` and choose **Open**, drop files into the window, or select Loom from **Open with** in Windows — including as the default app for `.md` and `.json` files. Loom opens files as tabs in one window. Opening the same file again selects its existing tab.

Markdown files open in **Read**. Switch to **Edit** for the source or **Split** for a live preview beside it. **Contents** jumps to headings. **Find** searches rendered text in Read and source in Edit or Split. Open **More actions** for Save As, themes, and file details.

JSON files open in **Edit**, with a formatted, highlighted preview in Read and Split (top-level keys appear in **Contents**). The file details show whether the JSON is valid as you type, and the **Format JSON** toolbar button pretty-prints with two-space indent. Invalid JSON can still be saved.

Loom supports tables, checklists, code blocks, footnotes, and images. Local image paths are resolved relative to the open file.

| Shortcut | Action |
| --- | --- |
| Ctrl+N / Ctrl+T | New document in a tab |
| Ctrl+O | Open files |
| Ctrl+Tab / Ctrl+Shift+Tab | Next or previous tab |
| Ctrl+W | Close the active tab |
| Ctrl+S | Save |
| Ctrl+Shift+S | Save as |
| Ctrl+F | Find in Markdown |
| Ctrl+1 / Ctrl+2 / Ctrl+3 | Edit / Split / Read |
| Ctrl+Shift+O | Contents |
| Ctrl+- / Ctrl++ / Ctrl+0 | Decrease / increase / reset text size |
| Ctrl+B / Ctrl+I / Ctrl+K | Bold / Italic / Link |

## Install

1. Download `Loom.exe` from [Releases](https://github.com/Shripad735/loom/releases/latest).
2. Copy it to a **short folder path without spaces**, for example
   `%LOCALAPPDATA%\Programs\Loom\Loom.exe`.
3. Double-click it, or right-click a `.md` or `.json` file and choose
   **Open with** → **Choose another app** → **Loom** → **Always**.

The executable is not code signed, so Windows SmartScreen may warn on the first
run: choose **More info**, then **Run anyway**. Windows WebView2 can fail to start (`0x8000FFFF`) when the
executable lives under a deeply nested path that contains spaces, such as a
project folder inside `D:\Side Projects\MD Editor\`. Loom also detects a spaced
path at startup and relaunches itself from a spaceless copy, but running the
installed copy avoids that path entirely.

The user registry locations for the associations are:

- `HKCU\Software\Classes\Loom.json` — JSON document handler (`%1`)
- `HKCU\Software\Classes\.json` — default = `Loom.json`
- `HKCU\Software\Classes\Loom.md` — Markdown handler, listed under
  `OpenWithProgids` for `.md`, `.markdown` and `.mdx`
- `HKCU\Software\Classes\Applications\Loom.exe` — **Open with** entry

## Build from source

The Windows x64 build uses Rust with the MSVC toolchain and the Windows SDK. The editor and Markdown engine are embedded in the executable. It uses the Microsoft Edge WebView2 Runtime that ships with Windows 11 and is available for Windows 10. Loom embeds Google Sans under the SIL Open Font License. [Google Fonts](https://fonts.google.com/specimen/Google+Sans) · [Font license](assets/google-sans-OFL.txt)

```powershell
cargo build --release --locked
```

The executable is created at `target/release/Loom.exe`.
