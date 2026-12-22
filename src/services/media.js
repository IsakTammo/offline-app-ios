/**
 * Video messages.
 *
 * Sending:
 *   1. iOS re-encodes the picked video to H.264 MP4 (largest quality that fits
 *      MAX_VIDEO_BYTES) and makes a poster frame (native prepareVideo).
 *   2. A fresh AES-256-GCM key encrypts the file in 600 KB pieces. Each piece
 *      goes out as its own sealed, padded packet "vchk|<vid>|<i>|<n>|<data>"
 *      (queued for offline phones, but "silent": no push per piece).
 *   3. Then ONE normal message announces the video: id, piece count, poster,
 *      length and the key. It goes through the Double Ratchet, in groups to
 *      each member separately, like any text, so only the people in the chat can open it.
 *
 * Receiving: pieces are kept encrypted on disk until the announcement (with
 * the key) and every piece are here, then the file is decrypted into
 * Documents/media. Missing pieces after 30 s are asked for again ("vneed").
 *
 * Files are excluded from iCloud backup, deleted with their message (sweep)
 * and by Wipe identity.
 */
import { ls } from './storage';
import { b64, unb64 } from '../utils/helpers';
import { newMediaKey, mediaSeal, mediaOpen, randomHex } from './crypto';
import { sendMessage, sendGroupMessage, sendSealedNow, sendControl } from './messages';
import { prepareVideo, saveToPhotos } from '../native/CallKitModule';
import { blog } from '../bootlog';

let RNFS = null;
try { RNFS = require('react-native-fs'); } catch (e) {}

export const MAX_VIDEO_BYTES = 25 * 1024 * 1024;
export const CHUNK = 614400; // multiple of 3: pieces are valid base64 on their own
const MAX_CHUNKS = Math.ceil(MAX_VIDEO_BYTES / CHUNK) + 2;
const NEED_AFTER_MS = 30000;
const MAX_ASKS = 3;
const VID_RE = /^[a-z0-9]{8,32}$/;

const mediaDir = () => RNFS.DocumentDirectoryPath + '/media';
const inDir = () => RNFS.CachesDirectoryPath + '/vin';
export const mediaPath = (name) => (name && RNFS ? mediaDir() + '/' + name : null);
const chunkPath = (vid, i) => inDir() + '/' + vid + '_' + i;
const aadOf = (vid, i, n) => 'offline-video-v1|' + vid + '|' + i + '|' + n;
const newId = () => Date.now().toString(36) + randomHex(6);

let ctx = null; // { ws, getState, actions }
const have = {};        // vid -> Set of piece numbers on disk
const assembling = {};  // vid -> true
const needTimers = {};

export function configureMedia(ws, getState, actions) {
  ctx = { ws, getState, actions };
}

const pendingAll = () => ls('vpending') || {};
const savePending = (p) => ls('vpending', p);

async function ensureDirs() {
  for (const d of [mediaDir(), inDir()]) {
    // eslint-disable-next-line no-await-in-loop
    if (!(await RNFS.exists(d))) await RNFS.mkdir(d, { NSURLIsExcludedFromBackupKey: true });
  }
}

/** Is the whole video on this phone, so it can be played and saved? */
export function videoReady(m, isMine) {
  return !!m.vfile && (isMine ? m.vstate !== 'preparing' && m.vstate !== 'gone' : m.vstate === 'ready');
}

/** "Save to this device": a copy in Photos. Throws with a user-facing message. */
export async function saveToDevice(m) {
  try {
    if (m.type === 'video') await saveToPhotos(mediaPath(m.vfile), true);
    else await saveToPhotos(String(m.image).replace(/^data:[^,]*,/, ''), false);
  } catch (e) {
    blog('[media] save failed ' + ((e && (e.code || e.message)) || ''));
    throw new Error(e && e.code === 'denied' ? 'Allow Photos in iPhone Settings' : 'Could not save');
  }
}

function patch(chatId, isGroup, msgId, p) {
  if (ctx) ctx.actions.patchMessage(chatId, msgId, p, isGroup);
}

function findMessage(chatId, isGroup, msgId) {
  const st = ctx.getState();
  const c = (isGroup ? st.groups : st.contacts)[chatId];
  return ((c && c.messages) || []).find((m) => m.id === msgId) || null;
}

function membersOf(group, myId) {
  return (group.members || [])
    .map((m) => (typeof m === 'string' ? m : m && m.id))
    .filter((m) => m && m !== myId);
}

// ---------------------------------------------------------------- sending --

/**
 * Pick → convert → encrypt → send. Shows the bubble at once ("Preparing…")
 * and updates its progress. Throws with a user-facing message on failure.
 */
export async function sendVideo({ chatId, isGroup, uri, disappear, saveCb }) {
  if (!RNFS || !ctx) throw new Error('Video is not available');
  const st = ctx.getState();
  await ensureDirs();
  const vid = newId();
  const msgId = newId();
  const ts = Math.floor(Date.now() / 1000);
  const base = {
    id: msgId, type: 'video', text: '', ts, from: st.myId, own: true, status: 'sent',
    vid, vstate: 'preparing', progress: 0, disappear: disappear || 0,
  };
  if (isGroup) ctx.actions.addGroupMessage(chatId, base, false);
  else ctx.actions.addMessage(chatId, base);

  let info;
  try {
    info = await prepareVideo(uri, MAX_VIDEO_BYTES);
  } catch (e) {
    removeMessage(chatId, isGroup, msgId);
    throw new Error('Could not convert this video');
  }
  if (!info || !info.path || info.size > MAX_VIDEO_BYTES) {
    if (info && info.path) RNFS.unlink(info.path).catch(() => {});
    removeMessage(chatId, isGroup, msgId);
    throw new Error('Video is too long to send (about 25 MB max)');
  }
  const name = vid + '.mp4';
  await RNFS.moveFile(info.path, mediaPath(name));
  const n = Math.max(1, Math.ceil(info.size / CHUNK));
  patch(chatId, isGroup, msgId, {
    vfile: name, thumb: info.thumb || '', duration: info.duration || 0,
    w: info.width || 0, h: info.height || 0, size: info.size, n,
    vkey: b64(newMediaKey()), vstate: 'sending', progress: 0,
  });
  await upload(chatId, isGroup, msgId, { header: true, saveCb });
}

/** Tap on a failed video of ours: send it again (same file, same key). */
export async function retryVideo(chatId, isGroup, msgId, saveCb) {
  const m = findMessage(chatId, isGroup, msgId);
  if (!m || !m.vfile || !(await RNFS.exists(mediaPath(m.vfile)))) {
    removeMessage(chatId, isGroup, msgId);
    throw new Error('The video file is gone');
  }
  patch(chatId, isGroup, msgId, { vstate: 'sending', progress: 0 });
  await upload(chatId, isGroup, msgId, { header: true, saveCb });
}

function removeMessage(chatId, isGroup, msgId) {
  if (isGroup) ctx.actions.deleteGroupMessage(chatId, msgId);
  else ctx.actions.deleteMessage(chatId, msgId);
}

async function upload(chatId, isGroup, msgId, { header, saveCb, onlyTo, only } = {}) {
  const m = findMessage(chatId, isGroup, msgId);
  if (!m) return;
  const st = ctx.getState();
  const key = new Uint8Array(unb64(m.vkey));
  const path = mediaPath(m.vfile);
  const group = isGroup ? st.groups[chatId] : null;
  const to = onlyTo ? [onlyTo] : isGroup ? membersOf(group || {}, st.myId) : [chatId];
  const list = only && only.length ? only.filter((i) => i >= 0 && i < m.n) : [...Array(m.n).keys()];
  try {
    for (let k = 0; k < list.length; k++) {
      const i = list[k];
      // eslint-disable-next-line no-await-in-loop
      const piece = new Uint8Array(unb64(await RNFS.read(path, CHUNK, i * CHUNK, 'base64')));
      const ciphertext = 'vchk|' + m.vid + '|' + i + '|' + m.n + '|' + b64(mediaSeal(key, piece, aadOf(m.vid, i, m.n)));
      for (const id of to) {
        // eslint-disable-next-line no-await-in-loop
        await sendSealedNow(ctx.ws, { to_id: id, ciphertext, silent: true });
      }
      if (header) patch(chatId, isGroup, msgId, { progress: (k + 1) / list.length });
    }
    if (!header) return;
    const meta = {
      vid: m.vid, n: m.n, key: m.vkey, thumb: m.thumb, duration: m.duration,
      w: m.w, h: m.h, size: m.size,
    };
    if (isGroup) {
      await sendGroupMessage(ctx.ws, st.myKeys, st.myId, chatId, ctx.getState().groups[chatId], '', {
        id: msgId, extra: { kind: 'video', ...meta }, disappear: m.disappear || 0,
      });
    } else {
      const contacts = ctx.getState().contacts;
      await sendMessage(ctx.ws, st.myKeys, st.myId, chatId, contacts, '', {
        rawPayload: JSON.stringify({ type: 'video', id: msgId, ts: m.ts, text: '', ...meta, ...(m.disappear ? { disappear: m.disappear } : {}) }),
      }, saveCb);
    }
    patch(chatId, isGroup, msgId, { vstate: 'sent', progress: 1 });
  } catch (e) {
    blog('[video] send failed ' + (e && e.message));
    if (header) patch(chatId, isGroup, msgId, { vstate: 'failed' });
    throw new Error('Video send failed. Tap it to try again.');
  }
}

/** The other phone is missing pieces: send just those again, just to them. */
export async function onNeed(fromId, data) {
  if (!ctx || !data || !VID_RE.test(String(data.vid || ''))) return;
  const st = ctx.getState();
  const missing = (Array.isArray(data.missing) ? data.missing : []).map(Number).filter((x) => Number.isInteger(x)).slice(0, MAX_CHUNKS);
  const search = [
    ...Object.keys(st.contacts || {}).filter((id) => id === fromId).map((id) => [id, false]),
    ...Object.keys(st.groups || {}).filter((g) => membersOf(st.groups[g], st.myId).includes(fromId)).map((g) => [g, true]),
  ];
  for (const [chatId, isGroup] of search) {
    const c = (isGroup ? st.groups : st.contacts)[chatId];
    const m = ((c && c.messages) || []).find((x) => x.own && x.type === 'video' && x.vid === data.vid);
    if (m && m.vfile) {
      upload(chatId, isGroup, m.id, { onlyTo: fromId, only: missing }).catch(() => {});
      return;
    }
  }
}

// -------------------------------------------------------------- receiving --

/** Who may send us pieces: contacts and members of our groups. */
export function mayReceiveFrom(id) {
  if (!ctx || !id) return false;
  const st = ctx.getState();
  if ((st.contacts || {})[id] && !st.contacts[id].blocked) return true;
  return Object.values(st.groups || {}).some((g) => g && !g.kicked && membersOf(g, st.myId).includes(id));
}

/** A "vchk|…" packet. */
export async function onChunk(fromId, ciphertext) {
  if (!RNFS || !ctx) return;
  const parts = String(ciphertext).split('|');
  if (parts.length !== 5) return;
  const [, vid, si, sn, data] = parts;
  const i = Number(si);
  const n = Number(sn);
  if (!VID_RE.test(vid) || !Number.isInteger(i) || !Number.isInteger(n) || n < 1 || n > MAX_CHUNKS || i < 0 || i >= n) return;
  if (data.length > CHUNK * 1.4 + 200) return;
  await ensureDirs();
  if (!have[vid]) have[vid] = new Set();
  if (!have[vid].has(i)) {
    await RNFS.writeFile(chunkPath(vid, i), data, 'utf8');
    have[vid].add(i);
  }
  const p = pendingAll()[vid];
  if (!p) return;
  if (p.from && p.from !== fromId) return;
  const got = have[vid].size;
  if (got === p.n || got % 3 === 0) patch(p.chatId, p.isGroup, p.msgId, { progress: got / p.n });
  armNeed(vid);
  tryAssemble(vid);
}

/** The announcement (1:1 'video' or group gmsg kind 'video') was stored as a message. */
export function onHeader(chatId, isGroup, msgId, h, fromId) {
  if (!ctx || !h || !VID_RE.test(String(h.vid || '')) || !h.key) return;
  const n = Number(h.n);
  if (!Number.isInteger(n) || n < 1 || n > MAX_CHUNKS) return;
  const all = pendingAll();
  all[h.vid] = { chatId, isGroup: !!isGroup, msgId, key: h.key, n, from: fromId, at: Date.now(), asks: 0 };
  savePending(all);
  armNeed(h.vid);
  tryAssemble(h.vid);
}

function armNeed(vid) {
  clearTimeout(needTimers[vid]);
  needTimers[vid] = setTimeout(() => askMissing(vid), NEED_AFTER_MS);
}

async function askMissing(vid) {
  const all = pendingAll();
  const p = all[vid];
  if (!p || !ctx) return;
  const set = have[vid] || new Set();
  const missing = [];
  for (let i = 0; i < p.n; i++) if (!set.has(i)) missing.push(i);
  if (!missing.length) return;
  if ((p.asks || 0) >= MAX_ASKS) {
    patch(p.chatId, p.isGroup, p.msgId, { vstate: 'failed' });
    return;
  }
  p.asks = (p.asks || 0) + 1;
  savePending(all);
  const st = ctx.getState();
  const c = (st.contacts || {})[p.from];
  if (c && c.publicKey && st.myKeys) {
    try {
      await sendControl(ctx.ws, st.myKeys, p.from, c.publicKey, { type: 'vneed', vid, missing }, { silent: true });
    } catch (e) {}
  }
  armNeed(vid);
}

async function tryAssemble(vid) {
  const all = pendingAll();
  const p = all[vid];
  if (!p || assembling[vid] || !have[vid] || have[vid].size < p.n) return;
  assembling[vid] = true;
  const name = vid + '.mp4';
  const part = mediaPath(name) + '.part';
  try {
    await ensureDirs();
    if (await RNFS.exists(part)) await RNFS.unlink(part);
    await RNFS.writeFile(part, '', 'utf8');
    const key = new Uint8Array(unb64(p.key));
    for (let i = 0; i < p.n; i++) {
      // eslint-disable-next-line no-await-in-loop
      const data = await RNFS.readFile(chunkPath(vid, i), 'utf8');
      const plain = mediaOpen(key, new Uint8Array(unb64(data)), aadOf(vid, i, p.n));
      // eslint-disable-next-line no-await-in-loop
      await RNFS.appendFile(part, b64(plain), 'base64');
    }
    if (await RNFS.exists(mediaPath(name))) await RNFS.unlink(mediaPath(name));
    await RNFS.moveFile(part, mediaPath(name));
    patch(p.chatId, p.isGroup, p.msgId, { vfile: name, vstate: 'ready', progress: 1 });
    dropPieces(vid, p.n);
    const fresh = pendingAll();
    delete fresh[vid];
    savePending(fresh);
    clearTimeout(needTimers[vid]);
  } catch (e) {
    blog('[video] open failed ' + (e && e.message));
    RNFS.unlink(part).catch(() => {});
    patch(p.chatId, p.isGroup, p.msgId, { vstate: 'failed' });
    dropPieces(vid, p.n);
    const fresh = pendingAll();
    delete fresh[vid];
    savePending(fresh);
  } finally {
    delete assembling[vid];
  }
}

function dropPieces(vid, n) {
  for (let i = 0; i < n; i++) RNFS.unlink(chunkPath(vid, i)).catch(() => {});
  delete have[vid];
}

// ----------------------------------------------------------- housekeeping --

/** At start-up: re-learn which pieces are on disk, finish what can be finished. */
export async function resumeMedia() {
  if (!RNFS || !ctx) return;
  try {
    await ensureDirs();
    const files = await RNFS.readDir(inDir());
    for (const f of files) {
      const mm = /^([a-z0-9]+)_(\d+)$/.exec(f.name);
      if (!mm) continue;
      (have[mm[1]] = have[mm[1]] || new Set()).add(Number(mm[2]));
    }
    // Our own uploads cut off by a restart can be retried by tapping them.
    const st = ctx.getState();
    for (const [bag, isGroup] of [[st.contacts || {}, false], [st.groups || {}, true]]) {
      for (const id of Object.keys(bag)) {
        for (const m of (bag[id] && bag[id].messages) || []) {
          if (m.type === 'video' && m.own && (m.vstate === 'sending' || m.vstate === 'preparing')) {
            patch(id, isGroup, m.id, { vstate: m.vfile ? 'failed' : 'gone' });
          }
        }
      }
    }
    for (const vid of Object.keys(pendingAll())) { armNeed(vid); tryAssemble(vid); }
  } catch (e) {}
}

/** Delete video files whose message is gone (deleted, disappeared, chat removed). */
export async function sweepMedia() {
  if (!RNFS || !ctx) return;
  try {
    const st = ctx.getState();
    const used = new Set();
    for (const bag of [st.contacts || {}, st.groups || {}]) {
      for (const id of Object.keys(bag)) {
        for (const m of (bag[id] && bag[id].messages) || []) if (m.type === 'video' && m.vfile) used.add(m.vfile);
      }
    }
    const pend = pendingAll();
    const now = Date.now();
    if (await RNFS.exists(mediaDir())) {
      for (const f of await RNFS.readDir(mediaDir())) {
        const age = now - new Date(f.mtime || 0).getTime();
        if (!used.has(f.name) && !f.name.endsWith('.part') && age > 120000) RNFS.unlink(f.path).catch(() => {});
      }
    }
    // Pending videos whose message was deleted, and pieces nobody announced in 3 days.
    let changed = false;
    for (const vid of Object.keys(pend)) {
      const p = pend[vid];
      if (!findMessage(p.chatId, p.isGroup, p.msgId)) { dropPieces(vid, p.n); delete pend[vid]; changed = true; }
    }
    if (changed) savePending(pend);
    if (await RNFS.exists(inDir())) {
      for (const f of await RNFS.readDir(inDir())) {
        const vid = f.name.split('_')[0];
        const age = now - new Date(f.mtime || 0).getTime();
        if (!pend[vid] && age > 3 * 86400000) { RNFS.unlink(f.path).catch(() => {}); if (have[vid]) delete have[vid]; }
      }
    }
  } catch (e) {}
}

/** Wipe identity: every video and piece. */
export function wipeMedia() {
  if (!RNFS) return;
  RNFS.unlink(mediaDir()).catch(() => {});
  RNFS.unlink(inDir()).catch(() => {});
  try { ls('vpending', null); } catch (e) {}
}
