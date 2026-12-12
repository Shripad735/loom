"use strict";

// WebView2's editing history is shared by the frame. Keep changes with each document.
class EditorHistory {
  #editor;
  #text;
  #before;
  #undo = [];
  #redo = [];

  constructor(editor) {
    this.#editor = editor;
    this.#text = editor.value;
  }

  #selection() {
    const { selectionStart: start, selectionEnd: end, selectionDirection: direction } = this.#editor;
    return { start, end, direction };
  }

  #replace(text, selection) {
    const scroll = this.#editor.scrollTop;
    this.#editor.value = text;
    this.#editor.setSelectionRange(selection.start, selection.end, selection.direction);
    this.#editor.scrollTop = scroll;
  }

  capture() {
    this.#before = this.#selection();
  }

  breakGroup() {
    const last = this.#undo.at(-1);
    if (last) last.kind = null;
  }

  record(kind) {
    const text = this.#editor.value;
    const captured = this.#before;
    this.#before = null;
    if (text === this.#text) return;

    let start = 0;
    let oldEnd = this.#text.length;
    let newEnd = text.length;
    const shared = Math.min(oldEnd, newEnd);
    while (start < shared && text[start] === this.#text[start]) start++;
    while (oldEnd > start && newEnd > start && this.#text[oldEnd - 1] === text[newEnd - 1]) {
      oldEnd--;
      newEnd--;
    }
    const change = { start, removed: this.#text.slice(start, oldEnd), inserted: text.slice(start, newEnd) };
    const before = captured ?? { start, end: oldEnd, direction: "none" };
    const after = this.#selection();
    const time = performance.now();
    const last = this.#undo.at(-1);
    const composition = kind === "insertCompositionText";
    const typing = ["insertText", "deleteContentBackward", "deleteContentForward"].includes(kind);
    if (last?.kind === kind && (composition || (typing && time - last.time < 750
        && before.start === before.end && before.start === last.after.end))) {
      last.changes.push(change);
      last.after = after;
      last.time = time;
    } else {
      this.#undo.push({ before, after, kind, time, changes: [change] });
      if (this.#undo.length > 100) this.#undo.shift();
    }
    this.#redo.length = 0;
    this.#text = text;
  }

  restoreNativeChange() {
    if (this.#editor.value !== this.#text) this.#replace(this.#text, this.#before ?? this.#selection());
    this.#before = null;
  }

  step(redo) {
    const source = redo ? this.#redo : this.#undo;
    const target = redo ? this.#undo : this.#redo;
    const group = source.pop();
    if (!group) return false;
    let text = this.#text;
    for (const change of redo ? group.changes : group.changes.toReversed()) {
      const { start, removed, inserted } = change;
      const remove = redo ? removed : inserted;
      const insert = redo ? inserted : removed;
      text = text.slice(0, start) + insert + text.slice(start + remove.length);
    }
    this.#replace(text, redo ? group.after : group.before);
    this.#text = text;
    this.#before = null;
    group.kind = null;
    target.push(group);
    this.breakGroup();
    return true;
  }
}
