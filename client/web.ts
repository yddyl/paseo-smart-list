import { Platform } from "react-native";
import { applySmartListAtCursor } from "./list-engine";

interface WebTextarea {
  tagName?: string;
  value: string;
  selectionStart: number | null;
  selectionEnd: number | null;
  readOnly?: boolean;
  disabled?: boolean;
  setSelectionRange(start: number, end: number): void;
  dispatchEvent(event: unknown): boolean;
}

interface WebNode {
  nodeType: number;
  nodeValue: string | null;
  parentNode: WebNode | null;
  childNodes: ArrayLike<WebNode>;
}

interface WebElement extends WebNode {
  tagName: string;
  children: ArrayLike<WebElement>;
  parentElement: WebElement | null;
  getAttribute(name: string): string | null;
  hasAttribute(name: string): boolean;
  contains(other: WebNode | null): boolean;
}

interface WebRange {
  setStart(node: WebNode, offset: number): void;
  setEnd(node: WebNode, offset: number): void;
  collapse(toStart?: boolean): void;
}

interface WebSelection {
  isCollapsed: boolean;
  anchorNode: WebNode | null;
  anchorOffset: number;
  removeAllRanges(): void;
  addRange(range: WebRange): void;
}

interface WebInputEvent {
  target: unknown;
  inputType?: string;
  data?: string | null;
  isComposing?: boolean;
}

interface WebKeyboardEvent {
  target: unknown;
  key?: string;
  keyCode?: number;
  shiftKey?: boolean;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  isComposing?: boolean;
}

interface WebDocument {
  addEventListener(
    type: string,
    listener: (event: never) => void,
    options?: boolean,
  ): void;
  removeEventListener(
    type: string,
    listener: (event: never) => void,
    options?: boolean,
  ): void;
  getSelection?: () => WebSelection | null;
  createRange?: () => WebRange;
  execCommand?: (commandId: string, showUI?: boolean, value?: string) => boolean;
}

interface WebGlobal {
  document?: WebDocument;
  getSelection?: () => WebSelection | null;
  HTMLTextAreaElement?: { prototype?: object };
  Event?: new (type: string, init?: { bubbles?: boolean }) => unknown;
}

interface PromptEditorState {
  text: string;
  cursor: number;
  blocks: WebElement[];
  currBlockIndex: number;
  inBlockCursor: number;
}

const NODE_ELEMENT = 1;
const NODE_TEXT = 3;

function isTextarea(target: unknown): target is WebTextarea {
  if (!target || typeof target !== "object") return false;
  const el = target as Partial<WebTextarea>;
  return (
    el.tagName === "TEXTAREA" &&
    typeof el.value === "string" &&
    typeof el.setSelectionRange === "function"
  );
}

function isWebElement(node: unknown): node is WebElement {
  if (!node || typeof node !== "object") return false;
  const el = node as Partial<WebElement>;
  return (
    el.nodeType === NODE_ELEMENT &&
    typeof el.tagName === "string" &&
    typeof el.getAttribute === "function" &&
    typeof el.hasAttribute === "function" &&
    typeof el.contains === "function"
  );
}

function findPromptEditor(target: unknown): WebElement | null {
  if (!target || typeof target !== "object") return null;
  let current: WebNode | null = target as WebNode;
  while (current) {
    if (
      isWebElement(current) &&
      current.hasAttribute("data-prompt-editor")
    ) {
      if (
        current.getAttribute("contenteditable") === "false" ||
        current.getAttribute("aria-readonly") === "true"
      ) {
        return null;
      }
      return current;
    }
    current = current.parentNode ?? null;
  }
  return null;
}

function getSelection(g: WebGlobal, doc: WebDocument): WebSelection | null {
  return doc.getSelection?.() ?? g.getSelection?.() ?? null;
}

function readNodeText(node: WebNode): string {
  if (node.nodeType === NODE_TEXT) {
    return (node.nodeValue ?? "").replace(/\u00a0/g, " ");
  }
  if (isWebElement(node)) {
    const tokenSource = node.getAttribute("data-token-source");
    if (tokenSource !== null) {
      return tokenSource;
    }
    if (node.tagName === "BR") {
      return "";
    }
  }
  let out = "";
  const children = node.childNodes;
  for (let i = 0; i < children.length; i++) {
    out += readNodeText(children[i]);
  }
  return out;
}

function measureOffsetInNode(
  node: WebNode,
  anchorNode: WebNode,
  anchorOffset: number,
): { found: boolean; offset: number } {
  if (node === anchorNode) {
    if (node.nodeType === NODE_TEXT) {
      const len = (node.nodeValue ?? "").length;
      return { found: true, offset: Math.max(0, Math.min(anchorOffset, len)) };
    }
    let sum = 0;
    const count = Math.min(anchorOffset, node.childNodes.length);
    for (let i = 0; i < count; i++) {
      sum += readNodeText(node.childNodes[i]).length;
    }
    return { found: true, offset: sum };
  }

  if (node.nodeType === NODE_TEXT) {
    return { found: false, offset: (node.nodeValue ?? "").length };
  }

  if (isWebElement(node)) {
    const tokenSource = node.getAttribute("data-token-source");
    if (tokenSource !== null) {
      if (node.contains(anchorNode)) {
        return {
          found: true,
          offset: anchorOffset === 0 ? 0 : tokenSource.length,
        };
      }
      return { found: false, offset: tokenSource.length };
    }
    if (node.tagName === "BR") {
      return { found: false, offset: 0 };
    }
  }

  let total = 0;
  const children = node.childNodes;
  for (let i = 0; i < children.length; i++) {
    const sub = measureOffsetInNode(children[i], anchorNode, anchorOffset);
    total += sub.offset;
    if (sub.found) {
      return { found: true, offset: total };
    }
  }
  return { found: false, offset: total };
}

function readPromptEditorState(
  g: WebGlobal,
  doc: WebDocument,
  editor: WebElement,
): PromptEditorState | null {
  const sel = getSelection(g, doc);
  if (!sel || !sel.isCollapsed || !sel.anchorNode) return null;
  if (!editor.contains(sel.anchorNode)) return null;

  const blocks: WebElement[] = [];
  for (let i = 0; i < editor.children.length; i++) {
    const child = editor.children[i];
    if (isWebElement(child)) {
      blocks.push(child);
    }
  }
  if (blocks.length === 0) return null;

  const blockTexts: string[] = [];
  let cursor = -1;
  let currBlockIndex = -1;
  let inBlockCursor = 0;
  let runningOffset = 0;

  for (let i = 0; i < blocks.length; i++) {
    if (i > 0) runningOffset += 1; // "\n" between paragraphs
    const block = blocks[i];
    const blockText = readNodeText(block);
    blockTexts.push(blockText);

    if (sel.anchorNode === editor) {
      if (sel.anchorOffset === i) {
        cursor = runningOffset;
        currBlockIndex = i;
        inBlockCursor = 0;
      }
    } else if (cursor === -1 && (block === sel.anchorNode || block.contains(sel.anchorNode))) {
      const measured = measureOffsetInNode(block, sel.anchorNode, sel.anchorOffset);
      if (measured.found) {
        cursor = runningOffset + measured.offset;
        currBlockIndex = i;
        inBlockCursor = measured.offset;
      }
    }

    runningOffset += blockText.length;
  }

  if (sel.anchorNode === editor && sel.anchorOffset >= blocks.length) {
    cursor = runningOffset;
    currBlockIndex = blocks.length - 1;
    inBlockCursor = blockTexts[currBlockIndex].length;
  }

  if (cursor === -1 || currBlockIndex === -1) return null;

  return {
    text: blockTexts.join("\n"),
    cursor,
    blocks,
    currBlockIndex,
    inBlockCursor,
  };
}

function findTextRangeInBlock(
  block: WebElement,
  startOffset: number,
  endOffset: number,
): { node: WebNode; start: number; end: number } | null {
  let cursor = 0;
  const walk = (
    node: WebNode,
  ): { node: WebNode; start: number; end: number } | null => {
    if (node.nodeType === NODE_TEXT) {
      const len = (node.nodeValue ?? "").length;
      const nodeStart = cursor;
      const nodeEnd = cursor + len;
      cursor = nodeEnd;
      if (startOffset >= nodeStart && endOffset <= nodeEnd) {
        return {
          node,
          start: startOffset - nodeStart,
          end: endOffset - nodeStart,
        };
      }
      return null;
    }
    if (isWebElement(node)) {
      const tokenSource = node.getAttribute("data-token-source");
      if (tokenSource !== null) {
        cursor += tokenSource.length;
        return null;
      }
      if (node.tagName === "BR") return null;
    }
    for (let i = 0; i < node.childNodes.length; i++) {
      const hit = walk(node.childNodes[i]);
      if (hit) return hit;
    }
    return null;
  };
  return walk(block);
}

function placeCaretAtStartOfBlock(
  doc: WebDocument,
  sel: WebSelection,
  block: WebElement,
): void {
  if (!doc.createRange) return;
  const range = doc.createRange();
  const firstChild = block.childNodes.length > 0 ? block.childNodes[0] : null;
  if (firstChild && firstChild.nodeType === NODE_TEXT) {
    range.setStart(firstChild, 0);
  } else {
    range.setStart(block, 0);
  }
  range.collapse(true);
  sel.removeAllRanges();
  sel.addRange(range);
}

function applyResultToPromptEditor(
  g: WebGlobal,
  doc: WebDocument,
  after: PromptEditorState,
  result: { text: string; cursor: number },
): boolean {
  const sel = getSelection(g, doc);
  if (!sel || !doc.createRange || !doc.execCommand) return false;

  // Case 1: Empty list item exit — delete the empty marker line and the inserted newline.
  if (result.cursor < after.cursor) {
    if (after.currBlockIndex <= 0) return false;
    const prevBlock = after.blocks[after.currBlockIndex - 1];
    const currBlock = after.blocks[after.currBlockIndex];
    const range = doc.createRange();
    range.setStart(prevBlock, 0);
    range.setEnd(currBlock, 0);
    sel.removeAllRanges();
    sel.addRange(range);
    return doc.execCommand("delete", false);
  }

  // Case 2: Continue list — optionally patch previous line (e.g. insert missing space
  // after `1.` / `·`) and renumber subsequent ordered items, then insert prefix.
  if (result.cursor > after.cursor) {
    const afterLines = after.text.split("\n");
    const resultLines = result.text.split("\n");
    const prevBlockIndex = after.currBlockIndex - 1;
    const prevDelta =
      prevBlockIndex >= 0 && afterLines.length === resultLines.length
        ? resultLines[prevBlockIndex].length - afterLines[prevBlockIndex].length
        : 0;
    const prefix = result.text.slice(after.cursor + prevDelta, result.cursor);
    if (!prefix) return false;

    const patchBlockDiff = (blockIndex: number): boolean => {
      const oldLine = afterLines[blockIndex];
      const newLine = resultLines[blockIndex];
      if (oldLine === newLine) return false;

      let diffStart = 0;
      while (
        diffStart < oldLine.length &&
        diffStart < newLine.length &&
        oldLine[diffStart] === newLine[diffStart]
      ) {
        diffStart++;
      }
      let suffixLen = 0;
      while (
        suffixLen < oldLine.length - diffStart &&
        suffixLen < newLine.length - diffStart &&
        oldLine[oldLine.length - 1 - suffixLen] ===
          newLine[newLine.length - 1 - suffixLen]
      ) {
        suffixLen++;
      }

      const oldEnd = oldLine.length - suffixLen;
      const replacement = newLine.slice(diffStart, newLine.length - suffixLen);
      const textRange = findTextRangeInBlock(
        after.blocks[blockIndex],
        diffStart,
        oldEnd,
      );
      if (!textRange) return false;

      const range = doc.createRange!();
      range.setStart(textRange.node, textRange.start);
      range.setEnd(textRange.node, textRange.end);
      sel.removeAllRanges();
      sel.addRange(range);
      doc.execCommand!("insertText", false, replacement);
      return true;
    };

    let movedCaret = false;
    if (afterLines.length === resultLines.length) {
      if (prevBlockIndex >= 0 && patchBlockDiff(prevBlockIndex)) {
        movedCaret = true;
      }
      for (let i = after.currBlockIndex + 1; i < afterLines.length; i++) {
        if (patchBlockDiff(i)) {
          movedCaret = true;
        }
      }
    }

    if (movedCaret) {
      placeCaretAtStartOfBlock(doc, sel, after.blocks[after.currBlockIndex]);
    }
    return doc.execCommand("insertText", false, prefix);
  }

  return false;
}

/**
 * Installs a zero-latency DOM listener on Desktop/Web (Electron/Browser).
 * Supports both:
 * - Paseo 0.23+ TipTap/ProseMirror `[data-prompt-editor]` contenteditable composers;
 * - Classic `<textarea>` inputs (Paseo 0.22.x and standard multiline inputs).
 *
 * Because it observes actual newline splits after ProseMirror/browser handling:
 * - Automatically respects Paseo's Enter-to-send vs Shift+Enter-to-newline setting;
 * - Ignores IME composition Enter, slash-command Enter, and multi-line paste;
 * - Works in every composer (running agent, draft agent, new workspace);
 * - Preserves `@file` token pills and native undo history.
 */
function isInsideDialog(editor: WebElement): boolean {
  let current: WebNode | null = editor.parentNode;
  while (current) {
    if (isWebElement(current)) {
      if (
        current.getAttribute("role") === "dialog" ||
        current.getAttribute("data-testid") === "workspace-setup-dialog"
      ) {
        return true;
      }
    }
    current = current.parentNode ?? null;
  }
  return false;
}

export function installWebSmartList(
  isEnabled: () => boolean,
  tryApplyFocusedComposer?: (
    result: { text: string; cursor: number },
    afterText: string,
  ) => boolean,
): () => void {
  if (Platform.OS !== "web") {
    return () => {};
  }

  const g = globalThis as unknown as WebGlobal;
  const doc = g.document;
  if (!doc) {
    return () => {};
  }

  const valueSetter = g.HTMLTextAreaElement?.prototype
    ? Object.getOwnPropertyDescriptor(
        g.HTMLTextAreaElement.prototype,
        "value",
      )?.set
    : undefined;

  let isApplying = false;
  let pendingCheck: {
    editor: WebElement;
    beforeBlockCount: number;
    timer: ReturnType<typeof setTimeout> | null;
  } | null = null;

  const clearPendingCheck = () => {
    if (pendingCheck?.timer) {
      clearTimeout(pendingCheck.timer);
    }
    pendingCheck = null;
  };

  const tryApplyPromptEditor = (
    editor: WebElement,
    beforeBlockCount: number,
  ): boolean => {
    if (isApplying || !isEnabled()) return true;

    const after = readPromptEditorState(g, doc, editor);
    if (!after) return false;

    if (after.blocks.length !== beforeBlockCount + 1) {
      return false;
    }

    if (
      after.currBlockIndex <= 0 ||
      after.inBlockCursor !== 0 ||
      after.cursor <= 0 ||
      after.text[after.cursor - 1] !== "\n"
    ) {
      return true;
    }

    const result = applySmartListAtCursor(after.text, after.cursor);
    if (!result) return true;

    isApplying = true;
    try {
      const appliedViaComposer =
        !isInsideDialog(editor) &&
        tryApplyFocusedComposer?.(result, after.text) === true;
      if (!appliedViaComposer) {
        applyResultToPromptEditor(g, doc, after, result);
      }
    } finally {
      isApplying = false;
    }
    return true;
  };

  const countBlocks = (editor: WebElement): number => {
    let count = 0;
    for (let i = 0; i < editor.children.length; i++) {
      if (isWebElement(editor.children[i])) count++;
    }
    return count;
  };

  const schedulePromptEditorCheck = (editor: WebElement) => {
    const beforeBlockCount = countBlocks(editor);
    if (beforeBlockCount === 0) return;
    clearPendingCheck();

    const check = {
      editor,
      beforeBlockCount,
      timer: null as ReturnType<typeof setTimeout> | null,
    };
    pendingCheck = check;

    queueMicrotask(() => {
      if (pendingCheck !== check) return;
      if (tryApplyPromptEditor(editor, beforeBlockCount)) {
        clearPendingCheck();
      }
    });

    // Fallback for input pipelines where `beforeinput` splits after `keydown`
    // microtasks (e.g. soft keyboards or synthetic line breaks).
    check.timer = setTimeout(() => {
      if (pendingCheck !== check) return;
      tryApplyPromptEditor(editor, beforeBlockCount);
      clearPendingCheck();
    }, 0);
  };

  const onKeyDown = (event: WebKeyboardEvent) => {
    if (isApplying || !isEnabled() || event.isComposing) return;
    if (event.keyCode === 229 || event.key !== "Enter") return;
    if (event.altKey || event.ctrlKey || event.metaKey) return;

    const editor = findPromptEditor(event.target);
    if (!editor) return;

    schedulePromptEditorCheck(editor);
  };

  const onBeforeInput = (event: WebInputEvent) => {
    if (isApplying || !isEnabled() || event.isComposing) return;

    const isLineBreak =
      event.inputType === "insertLineBreak" ||
      event.inputType === "insertParagraph";
    if (!isLineBreak) return;

    const editor = findPromptEditor(event.target);
    if (!editor) return;

    if (pendingCheck?.editor === editor) return;
    schedulePromptEditorCheck(editor);
  };

  const onInput = (event: WebInputEvent) => {
    if (isApplying || !isEnabled() || event.isComposing) return;

    const isLineBreak =
      event.inputType === "insertLineBreak" ||
      event.inputType === "insertParagraph" ||
      (event.inputType === "insertText" && event.data === "\n");
    if (!isLineBreak) return;

    const target = event.target;
    if (!isTextarea(target) || target.readOnly || target.disabled) return;

    const cursor = target.selectionStart;
    if (cursor === null || cursor !== target.selectionEnd) return;

    const result = applySmartListAtCursor(target.value, cursor);
    if (!result) return;

    isApplying = true;
    try {
      if (valueSetter) {
        valueSetter.call(target, result.text);
      } else {
        target.value = result.text;
      }
      target.setSelectionRange(result.cursor, result.cursor);
      if (g.Event) {
        target.dispatchEvent(new g.Event("input", { bubbles: true }));
      }
    } finally {
      isApplying = false;
    }
  };

  doc.addEventListener("keydown", onKeyDown, true);
  doc.addEventListener("beforeinput", onBeforeInput, true);
  doc.addEventListener("input", onInput, true);

  return () => {
    clearPendingCheck();
    doc.removeEventListener("keydown", onKeyDown, true);
    doc.removeEventListener("beforeinput", onBeforeInput, true);
    doc.removeEventListener("input", onInput, true);
  };
}
