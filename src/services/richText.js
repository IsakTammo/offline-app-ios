/**
 * richText — WYSIWYG model for the Notes editor.
 *
 * The editor shows styled text (bold / italic / underline / code / heading,
 * bullet •, numbered 1., checklist ☐ ☑) with no markers visible. The model is
 * plain text + one style bitmask per character. Notes are still stored as the
 * same lightweight markdown as before (so existing notes open fine):
 *
 *   **bold**  _italic_  ~underline~  `code`   # heading
 *   - bullet   1. numbered   - [ ] todo   - [x] done
 */

export const B = 1;
export const I = 2;
export const U = 4;
export const C = 8;
export const H = 16;

const INLINE = [
  { flag: C, md: '`' },
  { flag: B, md: '**' },
  { flag: I, md: '_' },
  { flag: U, md: '~' },
];
const SPECIAL = /[*_~`\\]/;

export const BULLET = '• ';
export const TODO = '☐ ';
export const DONE = '☑ ';

// ---------- markdown -> model ----------

function parseInlineLine(line, base, outText, outStyles) {
  let flags = 0;
  let i = 0;
  while (i < line.length) {
    const ch = line[i];
    if (ch === '\\' && i + 1 < line.length && SPECIAL.test(line[i + 1])) {
      outText.push(line[i + 1]); outStyles.push(base | flags); i += 2; continue;
    }
    let matched = false;
    for (const { flag, md } of INLINE) {
      if (!line.startsWith(md, i)) continue;
      if (flags & flag) { flags &= ~flag; i += md.length; matched = true; break; }
      // Only treat as an opening marker if it is closed later on this line.
      if (line.indexOf(md, i + md.length) > i) { flags |= flag; i += md.length; matched = true; break; }
    }
    if (matched) continue;
    outText.push(ch); outStyles.push(base | flags); i += 1;
  }
}

export function fromMarkdown(md) {
  const lines = String(md || '').split('\n');
  const text = [];
  const styles = [];
  lines.forEach((raw, idx) => {
    let line = raw;
    let base = 0;
    let m;
    if ((m = line.match(/^#\s+(.*)$/))) { line = m[1]; base = H; }
    if ((m = line.match(/^-\s\[( |x|X)\]\s?(.*)$/))) {
      const p = m[1] === ' ' ? TODO : DONE;
      for (const ch of p) { text.push(ch); styles.push(base); }
      line = m[2];
    } else if ((m = line.match(/^[-*]\s+(.*)$/))) {
      for (const ch of BULLET) { text.push(ch); styles.push(base); }
      line = m[1];
    }
    parseInlineLine(line, base, text, styles);
    if (idx < lines.length - 1) { text.push('\n'); styles.push(0); }
  });
  return { text: text.join(''), styles };
}

// ---------- model -> markdown ----------

function escapeText(s) {
  return s.replace(/[*_~`\\]/g, (c) => '\\' + c);
}

export function toMarkdown(model) {
  const { text, styles } = model;
  const out = [];
  let lineStart = 0;
  for (let i = 0; i <= text.length; i += 1) {
    if (i < text.length && text[i] !== '\n') continue;
    let line = text.slice(lineStart, i);
    const st = styles.slice(lineStart, i);
    let prefix = '';
    const heading = st.length > 0 && st.every((f) => f & H);
    if (heading) prefix += '# ';
    let off = 0;
    if (line.startsWith(TODO)) { prefix += '- [ ] '; off = TODO.length; }
    else if (line.startsWith(DONE)) { prefix += '- [x] '; off = DONE.length; }
    else if (line.startsWith(BULLET)) { prefix += '- '; off = BULLET.length; }
    line = line.slice(off);
    const ls = st.slice(off);
    let body = '';
    let j = 0;
    while (j < line.length) {
      const f = ls[j] & (B | I | U | C);
      let k = j;
      while (k < line.length && (ls[k] & (B | I | U | C)) === f) k += 1;
      const seg = escapeText(line.slice(j, k));
      const open = INLINE.filter((x) => f & x.flag);
      const trimmed = seg.trim();
      if (open.length && trimmed) {
        // Keep surrounding spaces outside the markers.
        const lead = seg.slice(0, seg.indexOf(trimmed[0]));
        const trail = seg.slice(lead.length + trimmed.length);
        body += lead + open.map((x) => x.md).join('') + trimmed
          + open.slice().reverse().map((x) => x.md).join('') + trail;
      } else {
        body += seg;
      }
      j = k;
    }
    out.push(prefix + body);
    lineStart = i + 1;
  }
  return out.join('\n');
}

export function plainPreview(md) {
  return fromMarkdown(md).text
    .replace(/[☐☑•]\s/g, '')
    .replace(/\n+/g, ' ')
    .trim();
}

// ---------- editing ----------

function lineBounds(text, pos) {
  const start = text.lastIndexOf('\n', pos - 1) + 1;
  let end = text.indexOf('\n', pos);
  if (end < 0) end = text.length;
  return { start, end };
}

function listPrefixOf(line) {
  if (line.startsWith(TODO) || line.startsWith(DONE)) return TODO;
  if (line.startsWith(BULLET)) return BULLET;
  const m = line.match(/^(\d+)\.\s/);
  if (m) return m[0];
  return null;
}

/**
 * Apply a text change from the TextInput. `typing` is the style to give the
 * first inserted characters (from a toolbar toggle with no selection), or
 * null to inherit from the character before the insertion point.
 * Returns { model, caret } — caret is set when we rewrote the text (list
 * continuation), else null.
 */
export function applyTextChange(model, newText, typing) {
  const old = model.text;
  if (newText === old) return { model, caret: null };
  let p = 0;
  const max = Math.min(old.length, newText.length);
  while (p < max && old[p] === newText[p]) p += 1;
  let s = 0;
  while (s < max - p && old[old.length - 1 - s] === newText[newText.length - 1 - s]) s += 1;
  const inserted = newText.slice(p, newText.length - s);
  const before = model.styles.slice(0, p);
  const after = model.styles.slice(old.length - s);

  let inherit = typing;
  if (inherit == null) {
    if (p > 0 && old[p - 1] !== '\n') inherit = model.styles[p - 1] || 0;
    else if (p < old.length && old[p] !== '\n') inherit = (model.styles[p] || 0) & H; // start of a heading line
    else inherit = 0;
  }
  const ins = [];
  let f = inherit || 0;
  for (const ch of inserted) {
    if (ch === '\n') { ins.push(0); f &= ~H; continue; }
    ins.push(f);
  }
  let text = newText;
  let styles = before.concat(ins, after);
  let caret = null;

  // Enter inside a list: continue it (or end it on an empty item).
  if (inserted === '\n') {
    const prev = lineBounds(text, p);
    const prevLine = text.slice(prev.start, p);
    const pref = listPrefixOf(prevLine);
    if (pref) {
      if (prevLine === pref || (pref === TODO && prevLine === DONE)) {
        // Empty item: remove its prefix and the new line → end the list.
        text = text.slice(0, prev.start) + text.slice(p + 1);
        styles = styles.slice(0, prev.start).concat(styles.slice(p + 1));
        caret = prev.start;
      } else {
        let next = pref;
        const m = pref.match(/^(\d+)\./);
        if (m) next = (parseInt(m[1], 10) + 1) + '. ';
        text = text.slice(0, p + 1) + next + text.slice(p + 1);
        styles = styles.slice(0, p + 1).concat(new Array(next.length).fill(0), styles.slice(p + 1));
        caret = p + 1 + next.length;
      }
    }
  }
  return { model: { text, styles }, caret };
}

/** Toggle an inline style over a selection. */
export function toggleInline(model, sel, flag) {
  const { start, end } = sel;
  if (end <= start) return model;
  const range = model.styles.slice(start, end);
  const chars = model.text.slice(start, end);
  const all = range.every((f, k) => chars[k] === '\n' || (f & flag));
  const styles = model.styles.slice();
  for (let k = start; k < end; k += 1) {
    if (model.text[k] === '\n') continue;
    styles[k] = all ? (styles[k] & ~flag) : (styles[k] | flag);
  }
  return { text: model.text, styles };
}

export function isActive(model, sel, flag, typing) {
  if (sel.end > sel.start) {
    const r = model.styles.slice(sel.start, sel.end);
    return r.length > 0 && r.every((f, k) => model.text[sel.start + k] === '\n' || (f & flag));
  }
  if (typing != null) return !!(typing & flag);
  const p = sel.start;
  if (p > 0 && model.text[p - 1] !== '\n') return !!(model.styles[p - 1] & flag);
  return false;
}

/** Line-level commands: heading / bullet / numbered / checklist. */
export function toggleLine(model, sel, cmd) {
  let { text, styles } = model;
  const { start, end } = lineBounds(text, sel.start);
  const line = text.slice(start, end);
  let caret = sel.start;

  if (cmd === 'h1') {
    const st = styles.slice(start, end);
    const on = st.length > 0 && st.every((f) => f & H);
    styles = styles.slice();
    for (let k = start; k < end; k += 1) styles[k] = on ? (styles[k] & ~H) : (styles[k] | H);
    return { model: { text, styles }, caret };
  }

  const replacePrefix = (oldLen, next) => {
    text = text.slice(0, start) + next + text.slice(start + oldLen);
    styles = styles.slice(0, start).concat(new Array(next.length).fill(0), styles.slice(start + oldLen));
    caret = Math.max(start + next.length, caret - oldLen + next.length);
  };

  const cur = listPrefixOf(line);
  const curLen = cur ? (line.startsWith(DONE) ? DONE.length : cur.length) : 0;
  if (cmd === 'check') {
    if (line.startsWith(TODO)) replacePrefix(TODO.length, DONE);
    else if (line.startsWith(DONE)) replacePrefix(DONE.length, TODO);
    else replacePrefix(curLen, TODO);
  } else if (cmd === 'ul') {
    if (line.startsWith(BULLET)) replacePrefix(BULLET.length, '');
    else replacePrefix(curLen, BULLET);
  } else if (cmd === 'ol') {
    if (/^\d+\.\s/.test(line)) replacePrefix(curLen, '');
    else {
      const prev = start > 0 ? text.slice(lineBounds(text, start - 1).start, start - 1) : '';
      const m = prev.match(/^(\d+)\.\s/);
      replacePrefix(curLen, (m ? parseInt(m[1], 10) + 1 : 1) + '. ');
    }
  }
  return { model: { text, styles }, caret };
}

/** Group characters into runs of equal style for rendering. */
export function toRuns(model) {
  const runs = [];
  const { text, styles } = model;
  let i = 0;
  while (i < text.length) {
    const f = styles[i] || 0;
    let j = i + 1;
    while (j < text.length && (styles[j] || 0) === f) j += 1;
    runs.push({ text: text.slice(i, j), flags: f, key: i });
    i = j;
  }
  return runs;
}

export default {
  B, I, U, C, H, fromMarkdown, toMarkdown, plainPreview, applyTextChange,
  toggleInline, toggleLine, isActive, toRuns,
};
