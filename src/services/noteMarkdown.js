/**
 * noteMarkdown — a tiny, dependency-free rich-text layer for the Notes editor.
 *
 * The web app used a contenteditable div and document.execCommand to produce
 * HTML. React Native has no contenteditable, and a true WYSIWYG editor would
 * need a native WebView. To get the SAME formatting (bold / italic / underline
 * / heading / bullet list / numbered list / checklist / inline code) with no
 * native dependency, the body is stored as lightweight markdown-ish text:
 *
 *   **bold**        _italic_        ~underline~        `code`
 *   # heading
 *   - bullet
 *   1. numbered
 *   - [ ] todo       - [x] done
 *
 * The editor edits this text directly (so the markers are visible while you
 * type, like typing markdown), and a Preview toggle renders it styled. The
 * toolbar wraps/prefixes the current selection so you rarely type a marker by
 * hand. Notes are local-only (AES-GCM on device), so this format never has to
 * match the web app's HTML storage.
 */

// ---- Toolbar actions: transform text + selection ----

function clampSel(sel, len) {
  const s = Math.max(0, Math.min(sel ? sel.start : len, len));
  const e = Math.max(0, Math.min(sel ? sel.end : len, len));
  return { start: Math.min(s, e), end: Math.max(s, e) };
}

// Wrap the selection (or insert a placeholder) with left/right markers.
function wrap(text, sel, left, right) {
  right = right === undefined ? left : right;
  const { start, end } = clampSel(sel, text.length);
  const had = end > start;
  const inner = had ? text.slice(start, end) : 'text';
  const next = text.slice(0, start) + left + inner + right + text.slice(end);
  const selStart = start + left.length;
  return { text: next, selection: { start: selStart, end: selStart + inner.length } };
}

// Insert a prefix at the start of the line the caret is on.
function prefixLine(text, sel, prefix) {
  const { start } = clampSel(sel, text.length);
  const lineStart = text.lastIndexOf('\n', start - 1) + 1;
  const next = text.slice(0, lineStart) + prefix + text.slice(lineStart);
  const caret = start + prefix.length;
  return { text: next, selection: { start: caret, end: caret } };
}

export function applyFormat(text, sel, cmd) {
  text = text || '';
  switch (cmd) {
    case 'bold': return wrap(text, sel, '**');
    case 'italic': return wrap(text, sel, '_');
    case 'underline': return wrap(text, sel, '~');
    case 'code': return wrap(text, sel, '`');
    case 'h1': return prefixLine(text, sel, '# ');
    case 'ul': return prefixLine(text, sel, '- ');
    case 'ol': return prefixLine(text, sel, '1. ');
    case 'check': return prefixLine(text, sel, '- [ ] ');
    default: return { text, selection: sel };
  }
}

// ---- Parsing for rendering ----

// Split one line's inline spans. Non-overlapping; nesting is not supported
// (matches the web app's simple execCommand behaviour).
export function parseInline(line) {
  const tokens = [];
  const re = /(\*\*([^*\n]+)\*\*)|(_([^_\n]+)_)|(~([^~\n]+)~)|(`([^`\n]+)`)/g;
  let last = 0;
  let m;
  while ((m = re.exec(line))) {
    if (m.index > last) tokens.push({ t: line.slice(last, m.index) });
    if (m[2] !== undefined) tokens.push({ t: m[2], bold: true });
    else if (m[4] !== undefined) tokens.push({ t: m[4], italic: true });
    else if (m[6] !== undefined) tokens.push({ t: m[6], underline: true });
    else if (m[8] !== undefined) tokens.push({ t: m[8], code: true });
    last = re.lastIndex;
  }
  if (last < line.length) tokens.push({ t: line.slice(last) });
  if (tokens.length === 0) tokens.push({ t: '' });
  return tokens;
}

// Break the body into typed blocks for the renderer.
export function parseBlocks(text) {
  const lines = (text || '').split('\n');
  let olCounter = 0;
  return lines.map((line, i) => {
    let m;
    if ((m = line.match(/^#\s+(.*)$/))) { olCounter = 0; return { key: i, type: 'h1', text: m[1] }; }
    if ((m = line.match(/^-\s\[( |x|X)\]\s?(.*)$/))) { olCounter = 0; return { key: i, type: 'check', line: i, checked: m[1].toLowerCase() === 'x', text: m[2] }; }
    if ((m = line.match(/^[-*]\s+(.*)$/))) { olCounter = 0; return { key: i, type: 'ul', text: m[1] }; }
    if ((m = line.match(/^(\d+)\.\s+(.*)$/))) { olCounter += 1; return { key: i, type: 'ol', num: olCounter, text: m[2] }; }
    olCounter = 0;
    return { key: i, type: 'p', text: line };
  });
}

// Toggle a checklist item at a given line index (used when tapping a checkbox
// in the preview). Returns the new body text.
export function toggleCheckAtLine(text, lineIndex) {
  const lines = (text || '').split('\n');
  const line = lines[lineIndex];
  if (line === undefined) return text;
  if (/^-\s\[ \]/.test(line)) lines[lineIndex] = line.replace(/^-\s\[ \]/, '- [x]');
  else if (/^-\s\[(x|X)\]/.test(line)) lines[lineIndex] = line.replace(/^-\s\[(x|X)\]/, '- [ ]');
  return lines.join('\n');
}

// Strip markers for a plain one-line preview on the list cards.
export function stripMarkdown(text) {
  return (text || '')
    .replace(/^#\s+/gm, '')
    .replace(/^-\s\[( |x|X)\]\s?/gm, '')
    .replace(/^[-*]\s+/gm, '')
    .replace(/^\d+\.\s+/gm, '')
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/_([^_\n]+)_/g, '$1')
    .replace(/~([^~\n]+)~/g, '$1')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/\n+/g, ' ')
    .trim();
}
