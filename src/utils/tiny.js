/**
 * The blurred picture that is inside the message itself, until the real one
 * has come: at most 16 by 16 points, two bytes each (5 bits red, 6 green, 5
 * blue), after a byte for the width and one for the height. The phone that
 * sends makes it in CallKitModule.swift (tinyPicture). Here it becomes a PNG
 * for <Image>, four times as wide and smooth, so that no squares are seen.
 */
import { b64, unb64 } from './helpers';

const MOST = 16, TIMES = 4;

const crcs = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1; t[n] = c; }
  return t;
})();
function part(name, data) {
  const out = new Uint8Array(12 + data.length);
  const v = new DataView(out.buffer);
  v.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = name.charCodeAt(i);
  out.set(data, 8);
  let c = -1;
  for (let i = 4; i < 8 + data.length; i++) c = (c >>> 8) ^ crcs[(c ^ out[i]) & 255];
  v.setUint32(8 + data.length, ~c >>> 0);
  return out;
}

/** rgb: three bytes a point. Not compressed: it is small and lives on this phone only. */
function png(w, h, rgb) {
  const head = new Uint8Array(13);
  const v = new DataView(head.buffer);
  v.setUint32(0, w); v.setUint32(4, h);
  head[8] = 8; head[9] = 2;
  const raw = new Uint8Array(h * (1 + 3 * w));
  for (let y = 0; y < h; y++) raw.set(rgb.subarray(3 * w * y, 3 * w * (y + 1)), y * (1 + 3 * w) + 1);
  const z = new Uint8Array(raw.length + 11); // one stored block: under 65536 bytes
  z.set([0x78, 1, 1, raw.length & 255, raw.length >> 8, ~raw.length & 255, (~raw.length >> 8) & 255]);
  z.set(raw, 7);
  let a = 1, b = 0;
  for (const x of raw) { a = (a + x) % 65521; b = (b + a) % 65521; }
  new DataView(z.buffer).setUint32(raw.length + 7, ((b << 16) | a) >>> 0);
  const parts = [Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]), part('IHDR', head), part('IDAT', z), part('IEND', new Uint8Array(0))];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

const curve = (t) => [(1 - t) ** 3 / 6, (3 * t ** 3 - 6 * t ** 2 + 4) / 6, (-3 * t ** 3 + 3 * t ** 2 + 3 * t + 1) / 6, t ** 3 / 6];
function wider(from, w, h, across) { // four times as wide (or high) along a smooth curve
  const W = across ? w * TIMES : w, H = across ? h : h * TIMES, n = across ? w : h;
  const out = new Float32Array(W * H * 3);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const at = ((across ? x : y) + 0.5) / TIMES - 0.5, i = Math.floor(at), c = curve(at - i);
      for (let k = 0; k < 4; k++) {
        const j = Math.min(n - 1, Math.max(0, i + k - 1)), p = 3 * (across ? y * w + j : j * w + x);
        for (let q = 0; q < 3; q++) out[3 * (y * W + x) + q] += c[k] * from[p + q];
      }
    }
  }
  return out;
}

/** For <Image>, or '' when it is not one. */
export function tinyUri(text) {
  let b;
  try { b = unb64(String(text || '').slice(0, 800)); } catch (e) { return ''; }
  const [w, h] = b;
  if (!(w >= 1 && w <= MOST && h >= 1 && h <= MOST) || b.length !== 2 + 2 * w * h) return '';
  const rgb = new Float32Array(3 * w * h);
  for (let i = 0; i < w * h; i++) {
    const v = (b[2 + 2 * i] << 8) | b[3 + 2 * i];
    rgb[3 * i] = ((v >> 11) & 31) * 255 / 31; rgb[3 * i + 1] = ((v >> 5) & 63) * 255 / 63; rgb[3 * i + 2] = (v & 31) * 255 / 31;
  }
  const big = wider(wider(rgb, w, h, true), w * TIMES, h, false);
  return 'data:image/png;base64,' + b64(png(w * TIMES, h * TIMES, Uint8Array.from(big, (x) => Math.round(Math.min(255, Math.max(0, x))))));
}
