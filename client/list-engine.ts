export interface SmartListResult {
  text: string;
  cursor: number;
}

const TASK_LIST_RE = /^([ \t]*)([-*+])([ \t]+)\[([ xX])\]([ \t]+)(.*)$/;
const UNORDERED_LIST_RE = /^([ \t]*)([-*+])([ \t]+)(.*)$/;
const DOT_BULLET_RE = /^([ \t]*)([·•])([ \t]*)(.*)$/;
const ORDERED_LIST_RE = /^([ \t]*)(\d+)([.)])([ \t]*)(.*)$/;
const FENCE_RE = /^[ \t]*(`{3,}|~{3,})/;

/**
 * Prevents decimals (`1.5`, `3.14`), versions (`2.0.1`), and filenames (`1.txt`)
 * from triggering ordered-list continuation when no whitespace follows `.`.
 */
function isOrderedListMarker(delim: string, sp: string, content: string): boolean {
  if (sp.length > 0) return true;
  if (content === "") return true;
  if (delim === "." && /^[0-9A-Za-z._/\\]/.test(content)) return false;
  return true;
}

function isInsideCodeFence(text: string, lineStart: number): boolean {
  if (lineStart <= 0) return false;
  const before = text.slice(0, lineStart);
  const lines = before.split(/\r?\n/);
  let inFence = false;
  for (const line of lines) {
    if (FENCE_RE.test(line)) {
      inFence = !inFence;
    }
  }
  return inFence;
}

/**
 * Renumbers contiguous ordered list items immediately following an inserted item
 * when they share the exact same indentation and delimiter and start at `expectedNum`.
 */
function renumberFollowingOrderedItems(
  tail: string,
  indent: string,
  delim: string,
  expectedNum: number,
): string {
  const firstNewline = tail.indexOf("\n");
  if (firstNewline === -1) return tail;

  const restOfCurrentLine = tail.slice(0, firstNewline + 1);
  const afterCurrentLine = tail.slice(firstNewline + 1);
  if (!afterCurrentLine) return tail;

  const lines = afterCurrentLine.split("\n");
  let nextExpected = expectedNum;
  let changed = false;

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    const hasCR = rawLine.endsWith("\r");
    const line = hasCR ? rawLine.slice(0, -1) : rawLine;
    const match = ORDERED_LIST_RE.exec(line);
    if (!match) break;

    const [, lineIndent, numStr, lineDelim, sp, content] = match;
    if (lineIndent !== indent || lineDelim !== delim) break;
    if (!isOrderedListMarker(lineDelim, sp, content)) break;

    const num = Number(numStr);
    if (num !== nextExpected) break;

    const bumped = num + 1;
    lines[i] = `${lineIndent}${bumped}${lineDelim}${sp}${content}${hasCR ? "\r" : ""}`;
    nextExpected = num + 1;
    changed = true;
  }

  return changed ? restOfCurrentLine + lines.join("\n") : tail;
}

/**
 * Core cursor-based transform: called right AFTER a newline has been inserted
 * immediately before `cursor` (so `text[cursor - 1] === "\n"`).
 *
 * Mirrors Antigravity / Notion / Markdown editor list ergonomics:
 * - `1. item` + Enter -> `2. ` (and renumbers contiguous following items)
 * - `1) item` + Enter -> `2) `
 * - `- item` / `* item` / `+ item` + Enter -> `- ` / `* ` / `+ `
 * - `- [ ] task` / `- [x] task` + Enter -> `- [ ] `
 * - Pressing Enter on an empty list item (`2. `, `- `, `- [ ] `) clears the
 *   marker to exit the list cleanly.
 * - Does nothing inside fenced code blocks (``` / ~~~).
 */
export function applySmartListAtCursor(
  text: string,
  cursor: number,
): SmartListResult | null {
  if (cursor <= 0 || cursor > text.length) return null;

  let newlineLen = 0;
  if (text[cursor - 1] === "\n") {
    newlineLen = cursor >= 2 && text[cursor - 2] === "\r" ? 2 : 1;
  } else {
    return null;
  }

  const insertPos = cursor - newlineLen;
  if (insertPos === 0) return null;

  const lineStart = text.lastIndexOf("\n", insertPos - 1) + 1;
  const lineBeforeCursor = text.slice(lineStart, insertPos);
  if (!lineBeforeCursor) return null;

  if (isInsideCodeFence(text, lineStart)) {
    return null;
  }

  const afterNewline = text.slice(cursor);
  const nextLineEnd = afterNewline.search(/\r?\n/);
  const restOfSplitLine =
    nextLineEnd === -1 ? afterNewline : afterNewline.slice(0, nextLineEnd);

  // 1. Task checklist: `- [ ] ...` or `- [x] ...`
  const taskMatch = TASK_LIST_RE.exec(lineBeforeCursor);
  if (taskMatch) {
    const [, indent, bullet, sp1, , sp2, content] = taskMatch;
    if (content.trim() === "" && restOfSplitLine.trim() === "") {
      return {
        text: text.slice(0, lineStart) + afterNewline,
        cursor: lineStart,
      };
    }
    const prefix = `${indent}${bullet}${sp1}[ ]${sp2}`;
    const before = text.slice(0, cursor);
    return {
      text: before + prefix + afterNewline,
      cursor: before.length + prefix.length,
    };
  }

  // 2. Unordered list: `- ...`, `* ...`, `+ ...`
  const unorderedMatch = UNORDERED_LIST_RE.exec(lineBeforeCursor);
  if (unorderedMatch) {
    const [, indent, bullet, sp, content] = unorderedMatch;
    if (content.trim() === "" && restOfSplitLine.trim() === "") {
      return {
        text: text.slice(0, lineStart) + afterNewline,
        cursor: lineStart,
      };
    }
    const prefix = `${indent}${bullet}${sp}`;
    const before = text.slice(0, cursor);
    return {
      text: before + prefix + afterNewline,
      cursor: before.length + prefix.length,
    };
  }

  // 2b. Dot bullet list: `· ...`, `·...`, `• ...`, `•...` (ignoring `···` ellipsis)
  const dotMatch = DOT_BULLET_RE.exec(lineBeforeCursor);
  if (dotMatch) {
    const [, indent, bullet, sp, content] = dotMatch;
    if (sp || !/^[·•]/.test(content)) {
      if (content.trim() === "" && restOfSplitLine.trim() === "") {
        return {
          text: text.slice(0, lineStart) + afterNewline,
          cursor: lineStart,
        };
      }
      const normalizedSp = sp || " ";
      const prefix = `${indent}${bullet}${normalizedSp}`;
      const fixedPrev =
        sp.length > 0
          ? text.slice(0, cursor)
          : text.slice(0, lineStart) +
            `${indent}${bullet} ${content}` +
            text.slice(insertPos, cursor);
      return {
        text: fixedPrev + prefix + afterNewline,
        cursor: fixedPrev.length + prefix.length,
      };
    }
  }

  // 3. Ordered list: `1. ...`, `1.中文`, `1) ...`
  const orderedMatch = ORDERED_LIST_RE.exec(lineBeforeCursor);
  if (orderedMatch) {
    const [, indent, numStr, delim, sp, content] = orderedMatch;
    if (isOrderedListMarker(delim, sp, content)) {
      if (content.trim() === "" && restOfSplitLine.trim() === "") {
        return {
          text: text.slice(0, lineStart) + afterNewline,
          cursor: lineStart,
        };
      }
      const nextNum = Number(numStr) + 1;
      if (!Number.isSafeInteger(nextNum)) return null;
      const normalizedSp = sp || " ";
      const prefix = `${indent}${nextNum}${delim}${normalizedSp}`;
      const fixedPrev =
        sp.length > 0
          ? text.slice(0, cursor)
          : text.slice(0, lineStart) +
            `${indent}${numStr}${delim} ${content}` +
            text.slice(insertPos, cursor);
      const updatedAfter = renumberFollowingOrderedItems(
        afterNewline,
        indent,
        delim,
        nextNum,
      );
      return {
        text: fixedPrev + prefix + updatedAfter,
        cursor: fixedPrev.length + prefix.length,
      };
    }
  }

  return null;
}

/**
 * Detects whether `next` was produced from `prev` by inserting a single newline
 * (`\n` or `\r\n`) or by typing a single-line burst ending with a newline (e.g.
 * IME commit + Return or debounced state update), and returns the cursor offset
 * immediately after the inserted newline.
 */
function findInsertedNewlineCursor(prev: string, next: string): number | null {
  const diff = next.length - prev.length;
  if (diff <= 0) return null;

  // Case A: exact single newline insertion anywhere in the text.
  if (diff === 1 || diff === 2) {
    let prefixLen = 0;
    while (prefixLen < prev.length && prev[prefixLen] === next[prefixLen]) {
      prefixLen++;
    }

    let suffixLen = 0;
    while (
      suffixLen < prev.length - prefixLen &&
      prev[prev.length - 1 - suffixLen] === next[next.length - 1 - suffixLen]
    ) {
      suffixLen++;
    }

    if (prefixLen + suffixLen === prev.length) {
      const inserted = next.slice(prefixLen, prefixLen + diff);
      if (inserted === "\n" || inserted === "\r\n") {
        let runStart = prefixLen;
        if (inserted === "\n") {
          while (runStart > 0 && prev[runStart - 1] === "\n") {
            runStart--;
          }
        }
        const runLen = prefixLen - runStart;
        if (runLen === 0) return prefixLen + diff;
        if (prefixLen === prev.length) return prefixLen + diff;
        if (runLen === 1) return runStart + diff;
        return prefixLen + diff;
      }
    }
  }

  // Case B: debounced or IME burst that appended characters + one trailing newline
  // at the end of the input (never triggers on multi-line paste).
  if (next.startsWith(prev) && next.endsWith("\n")) {
    const added = next.slice(prev.length);
    const firstNl = added.indexOf("\n");
    if (firstNl === added.length - 1) {
      return next.length;
    }
  }

  return null;
}

/**
 * Diff-based entry point used on native mobile (iOS/Android) where we observe
 * `composer.prompt` changes rather than DOM input events.
 */
export function applySmartListOnNewline(
  prev: string,
  next: string,
): SmartListResult | null {
  const cursor = findInsertedNewlineCursor(prev, next);
  if (cursor === null) return null;
  return applySmartListAtCursor(next, cursor);
}
