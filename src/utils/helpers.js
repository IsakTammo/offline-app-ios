/**
 * Offline misc helpers.
 *
 * API (as imported across the app):
 *   b64(bytes)          Uint8Array|ArrayBuffer -> base64 string
 *   unb64(str)          base64 string -> Uint8Array
 *   shortId(id)         long id/key string -> short human-readable form
 *   extractUrls(text)   string -> string[] of http(s) URLs
 *   splitLinks(text)    string -> [{ text, url? }] for showing links
 *   fetchLinkPreview(url) -> Promise<{url,title,description,image}|null>
 *
 * b64/unb64 are used throughout crypto.js for key material, so they must be
 * exact round-trips over arbitrary bytes. Implemented in pure JS (no reliance
 * on btoa/atob being present in the RN runtime).
 *
 * NOTE: b64/unb64 are byte-exact; shortId/extractUrls/fetchLinkPreview are
 * reconstructed from usage and behaviour is inferred, not recovered verbatim.
 */

const B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_LOOKUP = (() => {
  const t = new Uint8Array(256);
  for (let i = 0; i < B64_CHARS.length; i++) t[B64_CHARS.charCodeAt(i)] = i;
  return t;
})();

function _toBytes(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  if (Array.isArray(input)) return Uint8Array.from(input);
  throw new TypeError('b64: expected bytes');
}

/** Uint8Array|ArrayBuffer -> standard base64 (with padding). */
export function b64(input) {
  const bytes = _toBytes(input);
  let out = '';
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    out += B64_CHARS[(n >> 18) & 63] + B64_CHARS[(n >> 12) & 63] + B64_CHARS[(n >> 6) & 63] + B64_CHARS[n & 63];
  }
  const rem = bytes.length - i;
  if (rem === 1) {
    const n = bytes[i] << 16;
    out += B64_CHARS[(n >> 18) & 63] + B64_CHARS[(n >> 12) & 63] + '==';
  } else if (rem === 2) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8);
    out += B64_CHARS[(n >> 18) & 63] + B64_CHARS[(n >> 12) & 63] + B64_CHARS[(n >> 6) & 63] + '=';
  }
  return out;
}

/** base64 (standard or URL-safe, padded or not) -> Uint8Array. */
export function unb64(str) {
  if (typeof str !== 'string') throw new TypeError('unb64: expected string');
  let s = str.replace(/-/g, '+').replace(/_/g, '/').replace(/[^A-Za-z0-9+/]/g, '');
  const pad = s.length % 4;
  if (pad === 2) s += '==';
  else if (pad === 3) s += '=';
  else if (pad === 1) s = s.slice(0, -1); // malformed tail — drop
  const len = s.length;
  const outLen = (len >> 2) * 3 - (s.endsWith('==') ? 2 : s.endsWith('=') ? 1 : 0);
  const out = new Uint8Array(Math.max(0, outLen));
  let o = 0;
  for (let i = 0; i < len; i += 4) {
    const a = B64_LOOKUP[s.charCodeAt(i)];
    const b = B64_LOOKUP[s.charCodeAt(i + 1)];
    const c = B64_LOOKUP[s.charCodeAt(i + 2)];
    const d = B64_LOOKUP[s.charCodeAt(i + 3)];
    const n = (a << 18) | (b << 12) | (c << 6) | d;
    if (o < out.length) out[o++] = (n >> 16) & 255;
    if (o < out.length) out[o++] = (n >> 8) & 255;
    if (o < out.length) out[o++] = n & 255;
  }
  return out;
}

/** Shorten a long id/pubkey for display, e.g. "A1B2…9Z8Y". */
export function shortId(id) {
  if (!id) return '';
  const s = String(id);
  if (s.length <= 12) return s;
  return `${s.slice(0, 6)}…${s.slice(-4)}`;
}

const URL_RE = /(https?:\/\/[^\s<>"']+)/gi;

/** Return all http(s) URLs found in a block of text. */
export function extractUrls(text) {
  if (!text || typeof text !== 'string') return [];
  const found = text.match(URL_RE);
  if (!found) return [];
  // strip common trailing punctuation
  return found.map((u) => u.replace(/[),.;!?]+$/, ''));
}

/** Text cut up for showing: [{ text }, { text, url }, …]. */
export function splitLinks(text) {
  const all = String(text || '');
  const parts = [];
  let at = 0;
  for (const url of extractUrls(all)) {
    const i = all.indexOf(url, at);
    if (i > at) parts.push({ text: all.slice(at, i) });
    parts.push({ text: url, url });
    at = i + url.length;
  }
  if (at < all.length) parts.push({ text: all.slice(at) });
  return parts;
}

/**
 * Best-effort link preview. Fetches the target and scrapes OpenGraph/title.
 * Returns null on any failure (offline-friendly; never throws).
 *
 * NOTE: network access to arbitrary URLs leaks metadata to third parties;
 * the UI only calls this when the user has link previews enabled.
 */
export async function fetchLinkPreview(url) {
  try {
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const t = controller ? setTimeout(() => controller.abort(), 8000) : null;
    const res = await fetch(url, controller ? { signal: controller.signal } : undefined);
    if (t) clearTimeout(t);
    if (!res || !res.ok) return null;
    const html = await res.text();
    const pick = (re) => { const m = html.match(re); return m ? m[1].trim() : null; };
    const title =
      pick(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i) ||
      pick(/<title[^>]*>([^<]+)<\/title>/i);
    const description =
      pick(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']+)["']/i) ||
      pick(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i);
    const image = pick(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i);
    if (!title && !description && !image) return null;
    return { url, title, description, image };
  } catch (e) {
    return null;
  }
}

export default { b64, unb64, shortId, extractUrls, fetchLinkPreview };
