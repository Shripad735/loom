"use strict";

const byId = (id) => document.getElementById(id);
const shell = byId("shell");
const outline = byId("outline-list");
const preview = byId("preview");
const previewScroll = byId("preview-scroll");
const gutter = byId("gutter-rows");
const tabList = byId("document-tabs");
const editorShell = byId("editor-shell");
const compactOutline = matchMedia("(max-width: 800px)");
const systemTheme = matchMedia("(prefers-color-scheme: dark)");
const pending = new Map();
const tabs = new Map();
const waitingFiles = [];

let editor = null;
let activeTab = null;
let nextCall = 0;
let fileBusy = true;
let headings = [];
let headingSignature = "";
let outlineButtons = new Map();
let activeHeading = null;
let gutterLines = [];
let matches = [];
let matchIndex = -1;
let openPopover = null;
let textSize = 100;
let scrollFrame;

function invoke(command, args = {}) {
  return new Promise((resolve, reject) => {
    const id = ++nextCall;
    pending.set(id, { resolve, reject });
    try {
      window.ipc.postMessage(JSON.stringify({ id, command, ...args }));
    } catch (error) {
      pending.delete(id);
      reject(error);
    }
  });
}

window.loomReceive = (message) => {
  if (message.event) {
    switch (message.event) {
      case "requestClose":
        void closeWindow();
        break;
      case "dropActive":
        byId("drop-overlay").hidden = !message.active;
        break;
      case "filesOpened":
        if (fileBusy) waitingFiles.push(message.files);
        else showOpenedFiles(message.files);
        break;
    }
    return;
  }
  const call = pending.get(message.id);
  if (call) {
    pending.delete(message.id);
    if (message.error) call.reject(new Error(message.error));
    else call.resolve(message.result);
  }
};

function notify(error) {
  byId("toast-text").textContent = error.message || String(error);
  byId("toast").hidden = false;
}

function dirty(tab = activeTab) {
  return Boolean(tab && tab.editor.value !== tab.savedText);
}

function updateTabLabel(tab) {
  const changed = dirty(tab);
  tab.name.querySelector(".tab-label").textContent = tab.details.name;
  tab.name.querySelector(".tab-dirty").hidden = !changed;
  tab.name.title = tab.details.path || tab.details.name;
  tab.name.setAttribute("aria-label", tab.details.name + (changed ? ", unsaved changes" : ""));
  tab.close.title = "Close " + tab.details.name;
  tab.close.setAttribute("aria-label", tab.close.title);
}

function updateDirty() {
  if (activeTab) updateTabLabel(activeTab);
  const changed = dirty();
  shell.dataset.dirty = String(changed);
  byId("save-file").setAttribute("aria-label", changed ? "Save unsaved changes" : "Save file");
}

function showDetails(details) {
  const path = byId("file-path");
  path.textContent = details.path || details.name;
  path.title = details.path || "";
  byId("encoding").textContent = details.encoding;
  byId("newline").textContent = details.newline;
}

function updateWordCount() {
  if (activeTab?.kind === "json") {
    const lines = editor.value ? editor.value.split("\n").length : 0;
    byId("word-count").textContent = lines.toLocaleString() + (lines === 1 ? " line" : " lines");
    return;
  }
  const count = editor.value.split(/\s+/u).filter((word) => /[\p{L}\p{N}]/u.test(word)).length;
  byId("word-count").textContent = count.toLocaleString() + (count === 1 ? " word" : " words");
}

function createTab(snapshot, view) {
  const node = byId("tab-template").content.firstElementChild.cloneNode(true);
  const source = byId("source-template").content.firstElementChild.cloneNode();
  source.value = snapshot.text;
  source.setSelectionRange(0, 0);
  editorShell.insertBefore(source, byId("find-highlight"));
  const name = node.querySelector(".tab-name");
  const close = node.querySelector(".tab-close");
  const kind = snapshot.details?.kind ?? "markdown";
  const initialView = kind === "json" ? "edit" : view;
  const tab = {
    id: snapshot.id, details: snapshot.details, kind,
    rendered: kind === "json" ? renderJson(source.value) : snapshot.rendered,
    editor: source, savedText: source.value, node, name, close, view: initialView,
    history: new EditorHistory(source),
    sourceScroll: 0, previewScroll: 0, outlineOpen: false,
    activePane: initialView === "edit" ? "editor" : "preview", revision: 0, timer: null,
  };
  name.id = "document-tab-" + tab.id;
  setTabSelection(tab, false);
  updateTabLabel(tab);
  tabs.set(tab.id, tab);
  tabList.append(node);
  name.addEventListener("click", () => {
    if (!fileBusy) activateTab(tab, "tab");
  });
  close.addEventListener("click", () => void closeTab(tab));
  node.addEventListener("auxclick", (event) => {
    if (event.button === 1) {
      event.preventDefault();
      void closeTab(tab);
    }
  });
  return tab;
}

function setTabSelection(tab, selected) {
  tab.node.dataset.selected = String(selected);
  tab.name.setAttribute("aria-selected", String(selected));
  tab.name.tabIndex = selected ? 0 : -1;
}

function focusTab(tab, target) {
  tab.node.scrollIntoView({ block: "nearest", inline: "nearest" });
  if (target === "tab") tab.name.focus({ preventScroll: true });
  if (target === "content") {
    visibleSurface().focus({ preventScroll: true });
  }
}

function activateTab(tab, focus = "content") {
  if (tab === activeTab) {
    if (tab) focusTab(tab, focus);
    return;
  }
  closeMenu();
  closeFind();
  if (activeTab) {
    activeTab.history.breakGroup();
    const view = shell.dataset.view;
    if (view !== "read") activeTab.sourceScroll = editor.scrollTop;
    if (view !== "edit") activeTab.previewScroll = previewScroll.scrollTop;
    activeTab.outlineOpen = !byId("outline-panel").hidden;
    activeTab.activePane = activePane;
    setTabSelection(activeTab, false);
    editorObserver.unobserve(editor);
    editor.hidden = true;
  }
  closeOutline();
  setActiveHeading(null);
  activeTab = tab;
  editor = tab?.editor ?? null;
  shell.dataset.active = String(Boolean(tab));
  shell.dataset.kind = tab?.kind ?? "markdown";
  byId("panes").hidden = !tab;
  byId("start-screen").hidden = Boolean(tab);
  byId("tab-bar").hidden = !tab;
  updateDirty();
  if (!tab) {
    preview.replaceChildren();
    headings = [];
    updateJsonStatus(null);
    byId("panes").removeAttribute("aria-labelledby");
    byId("start-open").focus();
    return;
  }

  setTabSelection(tab, true);
  byId("panes").setAttribute("aria-labelledby", tab.name.id);
  showDetails(tab.details);
  editor.hidden = false;
  editorObserver.observe(editor);
  activePane = tab.activePane;
  gutterStale = true;
  switchView(tab.view, false);
  previewScroll.scrollTop = 0;
  showRendered(tab.rendered);
  if (tab.outlineOpen) openOutline();
  updateGutterWidth();
  editor.scrollTop = tab.sourceScroll;
  previewScroll.scrollTop = tab.previewScroll;
  updateEditorScroll();
  updateWordCount();
  updateJsonStatus(tab.rendered);
  updateCursor();
  if (tab.view === "read") updatePreviewHeading();
  focusTab(tab, focus);
}

function showOpenedFiles(files, view = "read") {
  let tab = null;
  let fragment = null;
  for (const snapshot of files.documents) {
    const opened = tabs.get(snapshot.id) ?? (snapshot.details ? createTab(snapshot, view) : null);
    if (opened) {
      tab = opened;
      fragment = snapshot.fragment;
    }
  }
  if (tab) {
    activateTab(tab);
    if (fragment && tab.kind !== "json") {
      if (shell.dataset.view === "edit") switchView("read");
      jumpToFragment(fragment);
    }
  }
  if (files.warnings?.length) notify(files.warnings.join("\n"));
}

function acceptWaitingFiles() {
  if (waitingFiles.length) {
    const queued = waitingFiles.splice(0);
    showOpenedFiles({
      documents: queued.flatMap((file) => file.documents),
      warnings: queued.flatMap((file) => file.warnings),
    });
  }
}

async function withFileAction(action) {
  if (fileBusy) return;
  fileBusy = true;
  const lockedEditor = editor;
  if (lockedEditor) lockedEditor.readOnly = true;
  closeMenu();
  try {
    await action();
  } catch (error) {
    notify(error);
  } finally {
    if (lockedEditor) lockedEditor.readOnly = false;
    fileBusy = false;
    acceptWaitingFiles();
  }
}

function changeFile(command, args) {
  return withFileAction(async () => {
    const result = await invoke(command, args);
    const files = command === "open" ? result : { documents: [result] };
    showOpenedFiles(files, command === "new" ? "edit" : "read");
  });
}

async function saveDocument(tab, saveAs) {
  if (tab.details.path && !saveAs && !dirty(tab)) return true;
  const text = tab.editor.value;
  const file = await invoke("save", { tab: tab.id, text, save_as: saveAs });
  if (!file) return false;
  const moved = tab.details.path !== file.path;
  tab.details = file;
  tab.savedText = text;
  if (tab === activeTab) {
    showDetails(file);
    updateDirty();
  } else updateTabLabel(tab);
  if (moved) queueRender(tab);
  return true;
}

function saveFile(saveAs) {
  const tab = activeTab;
  if (tab) return withFileAction(() => saveDocument(tab, saveAs));
}

async function confirmClose(tab) {
  if (!dirty(tab)) return true;
  const dialog = byId("unsaved-dialog");
  byId("unsaved-message").textContent = "Save the edits you made to " + tab.details.name + "?";
  dialog.returnValue = "cancel";
  const choice = await new Promise((resolve) => {
    dialog.addEventListener("close", () => resolve(dialog.returnValue), { once: true });
    dialog.showModal();
  });
  if (choice === "save") return saveDocument(tab, false);
  return choice === "discard";
}

function closeTab(tab) {
  if (!tab) return;
  return withFileAction(async () => {
    if (!(await confirmClose(tab))) return;
    await invoke("closeTab", { tab: tab.id });
    const order = [...tabs.values()];
    const index = order.indexOf(tab);
    tabs.delete(tab.id);
    clearTimeout(tab.timer);
    if (tab === activeTab) activateTab(order[index + 1] ?? order[index - 1] ?? null, "tab");
    else if (tab.node.contains(document.activeElement)) focusTab(activeTab, "tab");
    tab.node.remove();
    tab.editor.remove();
  });
}

function closeWindow() {
  return withFileAction(async () => {
    for (const tab of tabs.values()) {
      if (!(await confirmClose(tab))) return;
    }
    if (!waitingFiles.length) await invoke("quit");
  });
}

function queueRender(tab = activeTab) {
  const revision = ++tab.revision;
  clearTimeout(tab.timer);
  tab.timer = setTimeout(async () => {
    if (tab === activeTab) {
      updateGutter();
      updateWordCount();
    }
    try {
      const rendered = tab.kind === "json"
        ? renderJson(tab.editor.value)
        : await invoke("render", { tab: tab.id, text: tab.editor.value });
      if (!tabs.has(tab.id) || revision !== tab.revision) return;
      tab.rendered = rendered;
      if (tab !== activeTab) return;
      showRendered(rendered);
      updateJsonStatus(rendered);
      updateCursor();
      if (shell.dataset.view === "read" && !byId("find-bar").hidden) searchText();
    } catch (error) {
      if (tabs.has(tab.id) && revision === tab.revision) notify(error);
    }
  }, 85);
}

function stepTab(delta) {
  const order = [...tabs.values()];
  if (!fileBusy && order.length > 1) {
    const index = (order.indexOf(activeTab) + delta + order.length) % order.length;
    activateTab(order[index], "tab");
  }
}

let gutterStale = true;
let activePane = "preview";

function showRendered(rendered) {
  const position = previewScroll.scrollTop;
  preview.innerHTML = rendered.html;
  byId("preview-empty").hidden = Boolean(rendered.html.trim());
  headings = rendered.headings;
  previewScroll.scrollTop = position;
  if (!byId("outline-panel").hidden) updateOutline();
  if (shell.dataset.view === "read") updatePreviewHeading();
}

function escapeHtml(text) {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function highlightJson(text) {
  return text.replace(
    /("(?:\\.|[^"\\])*")(\s*:)?|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|\b(true|false|null)\b/g,
    (match, str, colon, num) => {
      const cls = str !== undefined ? (colon ? "j-key" : "j-str") : num !== undefined ? "j-num" : "j-lit";
      return '<span class="' + cls + '">' + escapeHtml(match) + "</span>";
    },
  );
}

function renderJson(text) {
  if (!text.trim()) return { html: "", headings: [], valid: null, error: null };
  let value;
  try {
    value = JSON.parse(text);
  } catch (error) {
    const message = error.message || "Invalid JSON.";
    return {
      html: '<div class="json-error"><h3>Invalid JSON</h3><p>' + escapeHtml(message) +
        "</p></div><pre><code>" + escapeHtml(text) + "</code></pre>",
      headings: [], valid: false, error: message,
    };
  }
  const whole = '<pre><code>' + highlightJson(JSON.stringify(value, null, 2)) + "</code></pre>";
  const isObject = value !== null && typeof value === "object" && !Array.isArray(value);
  const entries = isObject
    ? Object.entries(value)
    : Array.isArray(value) ? value.map((item, index) => [String(index), item]) : null;
  if (!entries?.length || entries.length > 200) return { html: whole, headings: [], valid: true, error: null };
  const lines = text.split("\n");
  const headings = [];
  let html = "";
  entries.forEach(([key, item], index) => {
    const id = "json-" + index;
    const title = isObject ? key : "[" + key + "]";
    let line = Math.min(lines.length, index + 1);
    if (isObject) {
      const found = lines.findIndex((entry) => entry.includes(JSON.stringify(key)));
      if (found >= 0) line = found + 1;
    }
    headings.push({ id, title, level: 2, line });
    html += '<h3 id="' + id + '">' + escapeHtml(title) + "</h3><pre><code>" +
      highlightJson(JSON.stringify(item, null, 2)) + "</code></pre>";
  });
  return { html, headings, valid: true, error: null };
}

function updateJsonStatus(rendered) {
  const el = byId("json-status");
  if (!activeTab?.kind || activeTab.kind !== "json" || !rendered || rendered.valid === null || rendered.valid === undefined) {
    el.textContent = "";
    el.title = "";
    el.classList.remove("json-invalid");
    return;
  }
  el.textContent = rendered.valid ? "Valid JSON" : "Invalid JSON";
  el.title = rendered.valid ? "" : (rendered.error || "");
  el.classList.toggle("json-invalid", !rendered.valid);
}

function formatJson() {
  if (fileBusy || !activeTab || activeTab.kind !== "json" || shell.dataset.view === "read") return;
  closeMenu();
  if (!editor.value.trim()) return;
  let formatted;
  try {
    formatted = JSON.stringify(JSON.parse(editor.value), null, 2);
  } catch (error) {
    notify(error);
    return;
  }
  if (editor.value.endsWith("\n")) formatted += "\n";
  if (formatted === editor.value) return;
  const caret = Math.min(editor.selectionStart, formatted.length);
  editor.focus();
  activeTab.history.capture();
  editor.setRangeText(formatted, 0, editor.value.length, "end");
  editor.setSelectionRange(caret, caret);
  activeTab.history.record("format");
  editorChanged();
}

function updateOutline() {
  const signature = JSON.stringify(headings);
  if (signature === headingSignature) return;
  headingSignature = signature;
  outlineButtons = new Map();
  const rows = document.createDocumentFragment();
  const firstLevel = headings.reduce((minimum, heading) => Math.min(minimum, heading.level), 6);
  for (const heading of headings) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "outline-item";
    button.dataset.heading = heading.id;
    button.style.setProperty("--indent", Math.min(4, heading.level - firstLevel) * 10 + "px");
    const label = document.createElement("span");
    label.textContent = heading.title || "Untitled heading";
    button.title = label.textContent;
    button.append(label);
    rows.append(button);
    outlineButtons.set(heading.id, button);
  }
  if (!headings.length) {
    const empty = document.createElement("p");
    empty.className = "outline-empty";
    empty.textContent = "Headings will appear here.";
    rows.append(empty);
  }
  outline.replaceChildren(rows);
  outlineButtons.get(activeHeading)?.setAttribute("aria-current", "location");
}

function setActiveHeading(id) {
  if (id === activeHeading) return;
  outlineButtons.get(activeHeading)?.removeAttribute("aria-current");
  activeHeading = id;
  outlineButtons.get(id)?.setAttribute("aria-current", "location");
}

function toggleOutline() {
  if (!activeTab) return;
  if (!byId("outline-panel").hidden) {
    closeOutline(true);
    return;
  }
  openOutline();
  (outlineButtons.get(activeHeading) ?? outline.querySelector("button") ?? byId("outline-close")).focus();
}

function openOutline() {
  byId("outline-panel").hidden = false;
  byId("outline-scrim").hidden = false;
  byId("outline-toggle").setAttribute("aria-expanded", "true");
  updateOutline();
}

function closeOutline(restoreFocus = false) {
  if (byId("outline-panel").hidden) return false;
  byId("outline-panel").hidden = true;
  byId("outline-scrim").hidden = true;
  byId("outline-toggle").setAttribute("aria-expanded", "false");
  if (restoreFocus) byId("outline-toggle").focus();
  return true;
}

function previewTop(element) {
  return previewScroll.scrollTop + element.getBoundingClientRect().top - previewScroll.getBoundingClientRect().top;
}

function headingTop(surface, index) {
  const heading = headings[index];
  if (!heading) return surface.scrollHeight;
  return surface === editor ? lineOffset(heading.line) : previewTop(byId(heading.id));
}

function headingAt(surface) {
  const viewportTop = surface.scrollTop + 27;
  let left = 0;
  let right = headings.length;
  while (left < right) {
    const mid = Math.floor((left + right) / 2);
    if (headingTop(surface, mid) <= viewportTop) left = mid + 1;
    else right = mid;
  }
  return left - 1;
}

function updatePreviewHeading() {
  setActiveHeading(headings[Math.max(0, headingAt(previewScroll))]?.id);
}

function sourceCursor(line) {
  return gutterLines.slice(0, line - 1).reduce((total, text) => total + text.length + 1, 0);
}

function revealHeading(heading) {
  const view = shell.dataset.view;
  if (view !== "read") {
    updateGutter();
    const offset = sourceCursor(heading.line);
    editor.focus({ preventScroll: true });
    editor.setSelectionRange(offset, offset);
    editor.scrollTop = Math.max(0, lineOffset(heading.line) - 19);
    updateCursor();
  }
  if (view !== "edit") {
    const target = byId(heading.id);
    previewScroll.scrollTop = Math.max(0, previewTop(target) - 18);
  }
  setActiveHeading(heading.id);
  if (compactOutline.matches) {
    closeOutline();
    if (view === "read") previewScroll.focus({ preventScroll: true });
  }
}

function jumpToFragment(fragment) {
  let name;
  try { name = decodeURIComponent(fragment); } catch { name = fragment; }
  const target = byId("md-" + name) || byId(name);
  if (!target || !preview.contains(target)) return;
  previewScroll.scrollTop = Math.max(0, previewTop(target) - 18);
  updatePreviewHeading();
}

function visibleSurface() {
  const view = shell.dataset.view;
  return view === "edit" || (view === "split" && activePane === "editor") ? editor : previewScroll;
}

function capturePosition() {
  const surface = visibleSurface();
  const maximum = surface.scrollHeight - surface.clientHeight;
  if (surface.scrollTop <= 1 || maximum <= 0) return { ratio: 0 };
  const index = headingAt(surface);
  if (index < 0) return { ratio: surface.scrollTop / maximum };
  const start = headingTop(surface, index);
  const end = headingTop(surface, index + 1);
  return { index, ratio: (surface.scrollTop + 27 - start) / Math.max(1, end - start) };
}

function restorePosition(surface, position) {
  if (position.index === undefined) {
    surface.scrollTop = position.ratio * (surface.scrollHeight - surface.clientHeight);
    return;
  }
  const start = headingTop(surface, position.index);
  surface.scrollTop = start + position.ratio * (headingTop(surface, position.index + 1) - start) - 27;
}

function restoreViewPosition(position) {
  if (shell.dataset.view !== "read") {
    restorePosition(editor, position);
    updateEditorScroll();
  }
  if (shell.dataset.view !== "edit") restorePosition(previewScroll, position);
}

function switchView(view, keepPosition = true) {
  const previous = shell.dataset.view;
  const position = keepPosition && view !== previous ? capturePosition() : null;
  if (position && activeTab) {
    if (previous !== "read") activeTab.sourceScroll = editor.scrollTop;
    if (previous !== "edit") activeTab.previewScroll = previewScroll.scrollTop;
  }
  shell.dataset.view = view;
  if (activeTab) activeTab.view = view;
  for (const button of document.querySelectorAll(".view-switch button")) {
    button.setAttribute("aria-pressed", String(button.dataset.view === view));
  }
  if (view !== "read") {
    updateGutter();
    updateGutterWidth();
    if (position && previous === "read" && position.index !== undefined) {
      const offset = sourceCursor(headings[position.index].line);
      editor.setSelectionRange(offset, offset);
    }
  }
  if (position) restoreViewPosition(position);
  if (!byId("find-bar").hidden && previous !== view) searchText();
}

function updateGutterWidth() {
  if (!editor) return;
  const padding = parseFloat(getComputedStyle(editor).paddingRight);
  if (editor.clientWidth > padding) gutter.style.setProperty("--code-width", editor.clientWidth - padding + "px");
}

const editorObserver = new ResizeObserver(updateGutterWidth);

function updateGutter() {
  if (!gutterStale || shell.dataset.view === "read") return;
  gutterStale = false;
  const lines = editor.value.split("\n");
  while (gutter.children.length > lines.length) gutter.lastElementChild.remove();
  const newRows = document.createDocumentFragment();
  for (const [index, line] of lines.entries()) {
    let row = gutter.children[index];
    if (!row) {
      row = document.createElement("div");
      row.className = "gutter-row";
      const number = document.createElement("span");
      number.className = "number";
      number.textContent = index + 1;
      const measure = document.createElement("span");
      measure.className = "measure";
      row.append(number, measure);
      newRows.append(row);
    }
    if (gutterLines[index] !== line) row.lastElementChild.textContent = line;
  }
  gutter.append(newRows);
  gutterLines = lines;
  updateGutterWidth();
  updateEditorScroll();
}

function lineOffset(line) {
  const row = gutter.children[line - 1];
  const padding = parseFloat(getComputedStyle(editor).paddingTop);
  return row ? padding + row.offsetTop - gutter.firstElementChild.offsetTop : padding;
}

function updateEditorScroll() {
  if (!editor) return;
  gutter.style.transform = "translateY(" + -editor.scrollTop + "px)";
  const highlight = byId("find-highlight");
  const match = matches[matchIndex];
  highlight.hidden = !match || match.range !== undefined || byId("find-bar").hidden;
  if (!highlight.hidden) {
    const line = editor.value.slice(0, match.start).split("\n").length;
    highlight.style.transform = "translateY(" + (lineOffset(line) - editor.scrollTop) + "px)";
  }
}

function updateCursor() {
  const beforeCaret = editor.value.slice(0, editor.selectionStart);
  const line = beforeCaret.split("\n").length;
  const column = editor.selectionStart - beforeCaret.lastIndexOf("\n");
  byId("caret-position").textContent = "Ln " + line + ", Col " + column;
  if (shell.dataset.view !== "read") {
    setActiveHeading(headings.findLast((heading) => heading.line <= line)?.id);
  }
}

function findPattern(query) {
  return new RegExp(query.replace(/[-/\\^$*+?.()|[\]{}]/g, "\\$&"), "giu");
}

function readerMatches(pattern) {
  const walker = document.createTreeWalker(preview, NodeFilter.SHOW_TEXT);
  const result = [];
  let block = null;
  let text = "";
  let spans = [];

  function scanBlock() {
    let first = 0;
    for (const match of text.matchAll(pattern)) {
      const start = match.index;
      const end = start + match[0].length;
      while (spans[first].end <= start) first++;
      let last = first;
      while (spans[last].end < end) last++;
      const range = document.createRange();
      range.setStart(spans[first].node, start - spans[first].start);
      range.setEnd(spans[last].node, end - spans[last].start);
      result.push({ range });
    }
  }

  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const parent = node.parentElement.closest("p,li,h1,h2,h3,h4,h5,h6,pre,th,td,blockquote,div") ?? preview;
    if (parent !== block) {
      scanBlock();
      block = parent;
      text = "";
      spans = [];
    }
    if (!node.length) continue;
    spans.push({ node, start: text.length, end: text.length + node.length });
    text += node.data.replace(/[\r\n\t]/g, " ");
  }
  scanBlock();
  return result;
}

function clearReaderHighlights() {
  CSS.highlights?.delete("loom-find");
  CSS.highlights?.delete("loom-find-active");
}

function searchText() {
  const query = byId("find-input").value;
  const reading = shell.dataset.view === "read";
  clearReaderHighlights();
  matches = [];
  matchIndex = -1;
  if (query) {
    const pattern = findPattern(query);
    matches = reading ? readerMatches(pattern) : Array.from(editor.value.matchAll(pattern),
      (match) => ({ start: match.index, end: match.index + match[0].length }));
  }
  byId("find-prev").disabled = !matches.length;
  byId("find-next").disabled = !matches.length;
  if (!matches.length) {
    byId("find-count").textContent = query ? "No matches" : "";
    updateEditorScroll();
    return;
  }
  let index;
  if (reading) {
    if (CSS.highlights) {
      const highlights = new Highlight();
      for (const match of matches) highlights.add(match.range);
      CSS.highlights.set("loom-find", highlights);
    }
    const top = previewScroll.getBoundingClientRect().top;
    index = matches.findIndex(({ range }) => range.getBoundingClientRect().bottom >= top);
  } else {
    index = matches.findIndex(({ start }) => start >= editor.selectionStart);
  }
  selectMatch(index < 0 ? 0 : index);
}

function selectMatch(index) {
  if (!matches.length) return;
  matchIndex = (index + matches.length) % matches.length;
  const match = matches[matchIndex];
  if (match.range) {
    if (CSS.highlights) {
      const active = new Highlight(match.range);
      active.priority = 1;
      CSS.highlights.set("loom-find-active", active);
    }
    const box = match.range.getBoundingClientRect();
    const area = previewScroll.getBoundingClientRect();
    if (box.top < area.top + 26 || box.bottom > area.bottom - 22) {
      previewScroll.scrollTop += box.top - area.top - area.height / 3;
    }
    updatePreviewHeading();
  } else {
    updateGutter();
    const line = editor.value.slice(0, match.start).split("\n").length;
    editor.setSelectionRange(match.start, match.end);
    editor.scrollTop = Math.max(0, lineOffset(line) - editor.clientHeight / 3);
    updateCursor();
  }
  byId("find-count").textContent = (matchIndex + 1) + " of " + matches.length;
  updateEditorScroll();
}

function openFind() {
  if (!activeTab) return;
  closeMenu();
  const reader = shell.dataset.view === "read";
  const selection = window.getSelection();
  const selected = reader && preview.contains(selection?.anchorNode) ? selection.toString() :
    reader ? "" : editor.value.slice(editor.selectionStart, editor.selectionEnd);
  const input = byId("find-input");
  if (selected.length <= 160 && selected.trim() && !selected.includes("\n")) input.value = selected;
  byId("find-bar").hidden = false;
  byId("find-toggle").setAttribute("aria-expanded", "true");
  input.focus();
  input.select();
  searchText();
}

function closeFind(restoreFocus = false) {
  if (byId("find-bar").hidden) return false;
  byId("find-bar").hidden = true;
  byId("find-toggle").setAttribute("aria-expanded", "false");
  matches = [];
  matchIndex = -1;
  clearReaderHighlights();
  updateEditorScroll();
  if (restoreFocus) byId("find-toggle").focus();
  return true;
}

function closeMenu(restoreFocus = false) {
  if (!openPopover) return false;
  const toggle = openPopover;
  openPopover = null;
  byId(toggle.dataset.popover).hidden = true;
  toggle.setAttribute("aria-expanded", "false");
  if (restoreFocus) toggle.focus();
  return true;
}

function toggleMenu(toggle) {
  if (openPopover === toggle) {
    closeMenu(true);
    return;
  }
  closeMenu();
  openPopover = toggle;
  toggle.setAttribute("aria-expanded", "true");
  const panel = byId(toggle.dataset.popover);
  panel.hidden = false;
  panel.querySelector("button:not(:disabled)").focus();
}

function preference(key, value) {
  try {
    if (value !== undefined) localStorage.setItem(key, value);
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function setTheme(dark) {
  document.documentElement.dataset.theme = dark ? "dark" : "light";
  const toggle = byId("theme-toggle");
  toggle.querySelector("span").textContent = dark ? "Light mode" : "Dark mode";
  toggle.querySelector("use").setAttribute("href", dark ? "#i-sun" : "#i-moon");
  void invoke("theme", { dark }).catch(notify);
}

function setTextSize(size, remember = true) {
  const position = activeTab ? capturePosition() : null;
  textSize = Math.max(80, Math.min(180, size));
  document.documentElement.style.setProperty("--text-scale", textSize / 100);
  byId("size-reset").textContent = textSize + "%";
  byId("size-toggle").title = "Text size (" + textSize + "%)";
  byId("size-down").disabled = textSize === 80;
  byId("size-up").disabled = textSize === 180;
  if (remember) preference("textSize", textSize);
  if (position) {
    updateGutterWidth();
    restoreViewPosition(position);
  }
}

function insertText(text, start, end, selectionStart, selectionEnd) {
  editor.focus();
  editor.setSelectionRange(start, end);
  activeTab.history.capture();
  editor.setRangeText(text, start, end, "end");
  editor.setSelectionRange(selectionStart, selectionEnd);
  activeTab.history.record("format");
  editorChanged();
}

function formatSelection(action) {
  if (fileBusy || !activeTab || activeTab.kind === "json") return;
  closeMenu();
  if (shell.dataset.view === "read") switchView("edit");
  const { value, selectionStart: start, selectionEnd: end } = editor;
  const selected = value.slice(start, end);
  if (action === "heading" || action === "list") {
    const lineStart = start === 0 ? 0 : value.lastIndexOf("\n", start - 1) + 1;
    const marker = action === "heading" ? "## " : "- ";
    const lineEnd = value.indexOf("\n", Math.max(start, end - 1));
    const stop = lineEnd < 0 ? value.length : lineEnd;
    const lines = value.slice(lineStart, stop).split("\n");
    const remove = lines.every((line) => line.startsWith(marker));
    const replacement = lines.map((line) => remove ? line.slice(marker.length) : marker + line).join("\n");
    const cursor = Math.max(lineStart, start + (remove ? -marker.length : marker.length));
    insertText(replacement, lineStart, stop, cursor, end === start ? cursor : lineStart + replacement.length);
    return;
  }
  if (action === "link") {
    const label = selected || "link text";
    const url = "https://example.com";
    const urlStart = start + label.length + 3;
    insertText("[" + label + "](" + url + ")", start, end, urlStart, urlStart + url.length);
    return;
  }
  const [marker, placeholder] = {
    bold: ["**", "bold text"], italic: ["*", "italic text"], code: ["\x60", "code"],
  }[action];
  const text = selected || placeholder;
  const selectionStart = start + marker.length;
  insertText(marker + text + marker, start, end, selectionStart, selectionStart + text.length);
}

byId("new-file").addEventListener("click", () => void changeFile("new"));
byId("start-new").addEventListener("click", () => void changeFile("new"));
byId("new-tab").addEventListener("click", () => void changeFile("new"));
byId("open-file").addEventListener("click", openPicker);
byId("start-open").addEventListener("click", openPicker);
byId("save-file").addEventListener("click", () => void saveFile(false));
byId("save-as").addEventListener("click", () => void saveFile(true));

for (const toggle of document.querySelectorAll("[data-popover]")) {
  toggle.addEventListener("click", () => toggleMenu(toggle));
}
document.addEventListener("pointerdown", (event) => {
  if (openPopover && !openPopover.parentElement.contains(event.target)) closeMenu();
});
document.addEventListener("focusin", (event) => {
  if (openPopover && !openPopover.parentElement.contains(event.target)) closeMenu();
});

byId("outline-toggle").addEventListener("click", toggleOutline);
byId("outline-close").addEventListener("click", () => closeOutline(true));
byId("outline-scrim").addEventListener("click", () => closeOutline(true));
outline.addEventListener("click", (event) => {
  const id = event.target.closest("[data-heading]")?.dataset.heading;
  const heading = headings.find((item) => item.id === id);
  if (heading) revealHeading(heading);
});

byId("theme-toggle").addEventListener("click", () => {
  const dark = document.documentElement.dataset.theme !== "dark";
  preference("theme", dark ? "dark" : "light");
  setTheme(dark);
  closeMenu(true);
});
systemTheme.addEventListener("change", () => {
  if (!preference("theme")) setTheme(systemTheme.matches);
});
byId("font-license").addEventListener("click", async () => {
  closeMenu(true);
  try {
    byId("license-text").textContent = await invoke("fontLicense");
    byId("license-dialog").showModal();
  } catch (error) {
    notify(error);
  }
});
byId("size-down").addEventListener("click", () => setTextSize(textSize - 10));
byId("size-reset").addEventListener("click", () => setTextSize(100));
byId("size-up").addEventListener("click", () => setTextSize(textSize + 10));
byId("toast-close").addEventListener("click", () => { byId("toast").hidden = true; });

function selectView(view) {
  if (!activeTab) return;
  closeMenu();
  switchView(view);
  if (!byId("find-bar").hidden) return;
  if (view === "read") previewScroll.focus({ preventScroll: true });
  else editor.focus({ preventScroll: true });
}

for (const button of document.querySelectorAll(".view-switch button")) {
  button.addEventListener("click", () => selectView(button.dataset.view));
}
for (const button of document.querySelectorAll("[data-format]")) {
  button.addEventListener("click", () => formatSelection(button.dataset.format));
}
byId("format-json").addEventListener("click", formatJson);

preview.addEventListener("click", (event) => {
  const link = event.target.closest("a[href]");
  if (!link) return;
  event.preventDefault();
  const href = link.getAttribute("href");
  if (href.startsWith("#open/")) {
    let target;
    try { target = decodeURIComponent(href.slice(6)); } catch { return; }
    if (/^(https?:\/\/|mailto:)/i.test(target)) void invoke("openExternal", { target }).catch(notify);
    else void changeFile("openLinked", { tab: activeTab.id, target });
  } else if (href.startsWith("#")) {
    jumpToFragment(href.slice(1));
  }
});

editorShell.addEventListener("focusin", () => { activePane = "editor"; });
editorShell.addEventListener("wheel", () => { activePane = "editor"; }, { passive: true });
function editorChanged() {
  gutterStale = true;
  updateDirty();
  updateCursor();
  queueRender();
  if (!byId("find-bar").hidden) searchText();
}

function stepEdits(redo) {
  if (!fileBusy && activeTab && shell.dataset.view !== "read" && activeTab.history.step(redo)) {
    editorChanged();
  }
}

editorShell.addEventListener("beforeinput", (event) => {
  if (event.inputType === "historyUndo" || event.inputType === "historyRedo") {
    if (event.cancelable) {
      event.preventDefault();
      stepEdits(event.inputType === "historyRedo");
    }
  } else if (event.target === editor) activeTab.history.capture();
});
editorShell.addEventListener("input", (event) => {
  if (event.inputType === "historyUndo" || event.inputType === "historyRedo") {
    // Some WebView2 edit commands apply before they raise an input event.
    const affected = [...tabs.values()].find((tab) => tab.editor === event.target);
    affected?.history.restoreNativeChange();
    stepEdits(event.inputType === "historyRedo");
  } else if (event.target === editor) {
    activeTab.history.record(event.inputType);
    editorChanged();
  }
});
editorShell.addEventListener("compositionend", (event) => {
  if (event.target === editor) activeTab.history.breakGroup();
});
editorShell.addEventListener("scroll", (event) => {
  if (event.target === editor) updateEditorScroll();
}, { capture: true, passive: true });
previewScroll.addEventListener("focusin", () => { activePane = "preview"; });
previewScroll.addEventListener("wheel", () => { activePane = "preview"; }, { passive: true });
previewScroll.addEventListener("scroll", () => {
  if (scrollFrame) return;
  scrollFrame = requestAnimationFrame(() => {
    scrollFrame = null;
    if (activeTab && visibleSurface() === previewScroll) updatePreviewHeading();
  });
}, { passive: true });
document.addEventListener("selectionchange", () => {
  if (document.activeElement === editor) updateCursor();
});

byId("find-toggle").addEventListener("click", () => byId("find-bar").hidden ? openFind() : closeFind(true));
byId("find-close").addEventListener("click", () => closeFind(true));
byId("find-input").addEventListener("input", searchText);
byId("find-prev").addEventListener("click", () => selectMatch(matchIndex - 1));
byId("find-next").addEventListener("click", () => selectMatch(matchIndex + 1));
byId("find-input").addEventListener("keydown", (event) => {
  if (event.key !== "Enter") return;
  event.preventDefault();
  selectMatch(matchIndex + (event.shiftKey ? -1 : 1));
});

function openPicker() {
  void changeFile("open", { tab: activeTab?.id ?? null });
}

tabList.addEventListener("keydown", (event) => {
  if (fileBusy || event.ctrlKey || event.altKey || event.target.getAttribute("role") !== "tab") return;
  const actions = {
    ArrowLeft: () => stepTab(-1),
    ArrowRight: () => stepTab(1),
    Home: () => activateTab(tabs.values().next().value, "tab"),
    End: () => activateTab([...tabs.values()].at(-1), "tab"),
    Delete: () => void closeTab(activeTab),
  };
  if (Object.hasOwn(actions, event.key)) {
    event.preventDefault();
    actions[event.key]();
  }
});

document.addEventListener("keydown", (event) => {
  if (document.querySelector("dialog[open]") || event.isComposing) return;
  if (event.key === "Escape") {
    if (closeMenu(true) || closeFind(true) || closeOutline(true)) event.preventDefault();
    return;
  }
  if (event.key === "F3" && activeTab) {
    event.preventDefault();
    if (byId("find-bar").hidden) openFind();
    else selectMatch(matchIndex + (event.shiftKey ? -1 : 1));
    return;
  }
  if (!event.ctrlKey || event.altKey) return;
  const key = event.key.toLowerCase();
  if ((key === "z" || key === "y") && document.activeElement === editor) {
    event.preventDefault();
    stepEdits(key === "y" || event.shiftKey);
    return;
  }
  const actions = {
    n: () => void changeFile("new"),
    t: () => void changeFile("new"),
    w: () => event.shiftKey ? void closeWindow() : void closeTab(activeTab),
    tab: () => stepTab(event.shiftKey ? -1 : 1),
    pageup: () => stepTab(-1),
    pagedown: () => stepTab(1),
    o: () => event.shiftKey ? toggleOutline() : openPicker(),
    s: () => void saveFile(event.shiftKey),
    f: openFind,
    "1": () => selectView("edit"),
    "2": () => selectView("split"),
    "3": () => selectView("read"),
    b: () => formatSelection("bold"),
    i: () => formatSelection("italic"),
    k: () => formatSelection("link"),
    "=": () => activeTab && setTextSize(textSize + 10),
    "+": () => activeTab && setTextSize(textSize + 10),
    "-": () => activeTab && setTextSize(textSize - 10),
    "0": () => activeTab && setTextSize(100),
  };
  if (Object.hasOwn(actions, key)) {
    event.preventDefault();
    actions[key]();
  }
});

async function start() {
  try {
    const theme = preference("theme");
    setTheme(theme === "dark" || (theme === null && systemTheme.matches));
    setTextSize(Number(preference("textSize")) || 100, false);
    showOpenedFiles(await invoke("ready"));
  } catch (error) {
    notify(error);
  } finally {
    fileBusy = false;
    acceptWaitingFiles();
  }
}

void start();

