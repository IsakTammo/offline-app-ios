/**
 * Photos and videos.
 *
 *   1. The message, at once. It goes through the Double Ratchet like any text
 *      and has a tiny blurred picture in it, and where the rest is: an id, a
 *      size and a key for each.
 *   2. A sharp picture of at most MID_BYTES (of a video: a still).
 *   3. The photo itself, or the video. That is what full screen and "Save to
 *      this device" use.
 * 2 and 3 lie on the relay as files (mediaParts.js), each with a key of its
 * own, put there once for everyone in the chat. They leave right after the
 * message, and whoever has got that waits for them. A break is continued where
 * it stopped, also after a restart, on both sides. If the relay no longer has a
 * file the sender is asked for it ("vneed").
 *
 * People with an older version of the app get it the older way:
 *   photos  a smaller copy inside the message
 *   videos  the file, or, if the store is full, 600 KB at a time, each in a
 *           sealed packet of its own "vchk|<vid>|<i>|<n>|<data>"
 * and what they send is fetched and put together here as before.
 *
 * On the phone every file is encrypted with a key of its own (files.js), kept
 * out of iCloud backup, and deleted with its message (sweep) and by Wipe
 * identity.
 */
import { AppState } from 'react-native';
import { ls } from './storage';
import { b64, unb64 } from '../utils/helpers';
import { newMediaKey, mediaSeal, randomHex } from './crypto';
import { join, pictureUri, read, sealOld, size as sizeOf, take, tidy } from './files';
import { sendMessage, sendGroupMessage, sendSealedNow, sendControl, tell, findApp, oldWay } from './messages';
import board from './board';
import { tinyUri } from '../utils/tiny';
import { knowsPerson, knowsGroup } from '../utils/known';
import { fitPhoto, photoSet, prepareVideo, saveToPhotos } from '../native/CallKitModule';
import { PART, canStore, fetchFile, getBytes, goodFile, goodSizes, onWifi, padFor, paddedSize, partNames, partsOf, putBytes, storeFile, tellDone, whenWifi } from './mediaParts';
import { blog } from '../bootlog';

let RNFS = null;
try { RNFS = require('react-native-fs'); } catch (e) {}

export const MAX_VIDEO_BYTES = 200 * 1024 * 1024;
const MAX_PIECES_BYTES = 25 * 1024 * 1024;
export const CHUNK = 614400; // multiple of 3: pieces are valid base64 on their own
const MAX_CHUNKS = Math.ceil(MAX_PIECES_BYTES / CHUNK) + 2;
export const MAX_PHOTO_BYTES = 10 * 1024 * 1024;
const MAX_PHOTO_CHUNKS = Math.ceil(MAX_PHOTO_BYTES / CHUNK);
const MID_BYTES = 61000;               // the sharp picture that comes first
const AS_IT_IS_BYTES = 1000 * 1024;    // a photo up to this is sent as it is, a bigger one is made smaller first
const OLD_PHOTO_BYTES = 700 * 1024;    // for older apps: the picture inside the message
// In pieces a group gets one upload per member: only while all of them
// together stay below this, otherwise the smaller copy has to do.
const MAX_PHOTO_UPLOAD = 30 * 1024 * 1024;
const PHOTO_EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/heic': 'heic' };
const VIDEO_TRIES = 3;                 // to those with an older app, in a group
const WEEK = 7 * 86400000;
const NEED_AFTER_MS = 30000;
const MAX_ASKS = 3;
const LOOKS = 5;                       // the relay waits 20 s for it each time. Then we ask for it
const NEW_MS = 10 * 60000;             // perhaps it is still on its way there
const VID_RE = /^[a-z0-9]{8,32}$/;

const mediaDir = () => RNFS.DocumentDirectoryPath + '/media';
const inDir = () => RNFS.CachesDirectoryPath + '/vin';
export const mediaPath = (name) => (name && RNFS ? mediaDir() + '/' + name : null);
const chunkPath = (vid, i) => inDir() + '/' + vid + '_' + i;
const partialPath = (vid) => inDir() + '/' + vid + '_dl'; // what a download has so far
const aadOf = (vid, i, n) => 'offline-video-v1|' + vid + '|' + i + '|' + n;
const newId = () => Date.now().toString(36) + randomHex(6);

let ctx = null; // { ws, getState, actions }
const have = {};        // vid -> Set of piece numbers on disk
const assembling = {};  // vid -> true
const uploading = {};   // vid -> true
const putting = {};     // message -> who asked for its files meanwhile
const fetching = {};    // vid -> true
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

const hasPhoto = (m) => m.type !== 'video' && !!m.vfile && (m.own || m.vstate === 'ready');

/** The picture itself, for <Image>, when it is on this phone, else null (then m.image is all there is). */
export const photoUri = (m) => (hasPhoto(m) ? pictureUri(m.vfile) : null);

/** "Save to this device": a copy in Photos. Throws with a user-facing message. */
export async function saveToDevice(m) {
  if (m.type !== 'video' && m.blur && m.vstate !== 'ready') throw new Error('Not here yet');
  try {
    if (m.type === 'video') await saveToPhotos(mediaPath(m.vfile), true);
    else if (hasPhoto(m) && (await RNFS.exists(mediaPath(m.vfile)))) await saveToPhotos(mediaPath(m.vfile), false);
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

// What we asked the store for is there after the next render.
async function settled(chatId, isGroup, msgId, ready = () => true) {
  for (let i = 0; i < 100; i++) {
    const m = findMessage(chatId, isGroup, msgId);
    if (m && ready(m)) return m;
    // eslint-disable-next-line no-await-in-loop
    await new Promise((r) => setTimeout(r, 30));
  }
  return null; // deleted
}

function membersOf(group, myId) {
  return (group.members || [])
    .map((m) => (typeof m === 'string' ? m : m && m.id))
    .filter((m) => m && m !== myId);
}

// ---------------------------------------------------------------- sending --

const TOO_LONG = 'Video is too long to send (15 minutes max)';

// iOS stops the conversion when the app leaves the screen: start again when
// it is back.
async function convert(uri) {
  let left = AppState.currentState === 'background';
  const watch = AppState.addEventListener('change', (s) => { if (s === 'background') left = true; });
  try {
    for (let i = 0; ; i++) {
      try {
        // eslint-disable-next-line no-await-in-loop
        return await prepareVideo(uri, MAX_VIDEO_BYTES);
      } catch (e) {
        if (!left || i >= 5 || (e && e.code === 'too_long')) throw e;
        // eslint-disable-next-line no-await-in-loop
        while (AppState.currentState !== 'active') await new Promise((r) => setTimeout(r, 500));
        left = false;
      }
    }
  } finally {
    watch.remove();
  }
}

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
    info = await convert(uri);
  } catch (e) {
    removeMessage(chatId, isGroup, msgId);
    throw new Error(e && e.code === 'too_long' ? TOO_LONG : 'Could not convert this video');
  } finally {
    forgetPicked({ uri });
  }
  if (!info || !info.path || info.size > MAX_VIDEO_BYTES) {
    if (info && info.path) RNFS.unlink(info.path).catch(() => {});
    removeMessage(chatId, isGroup, msgId);
    throw new Error(TOO_LONG);
  }
  const name = vid + '.mp4';
  await take(info.path, mediaPath(name));
  await askApps(chatId, isGroup);
  const { now, old } = splitUp(chatId, isGroup);
  patch(chatId, isGroup, msgId, {
    vfile: name, thumb: info.thumb || '', tiny: info.tiny || '', duration: info.duration || 0,
    w: info.width || 0, h: info.height || 0, size: info.size,
    vkey: newMediaKey(), vstate: 'sending', progress: 0,
    ...(now.length && info.thumb ? { mid: midOf(info.thumb, 'image/jpeg') } : {}),
  });
  if (!(await settled(chatId, isGroup, msgId, (m) => !!m.vfile))) return;
  if (!now.length || !info.thumb) { await upload(chatId, isGroup, msgId, { header: true, saveCb }); return; }
  if (old.length) toOlder(chatId, isGroup, msgId);
  await announce(chatId, isGroup, msgId, now, saveCb);
  put(chatId, isGroup, msgId);
}

// Those in a group with an older app. The message shows how it goes with the others.
function toOlder(chatId, isGroup, msgId, tries = 0) {
  upload(chatId, isGroup, msgId, { header: true, old: true }).catch(() => {
    if (tries + 1 < VIDEO_TRIES) setTimeout(() => toOlder(chatId, isGroup, msgId, tries + 1), 20000 * (tries + 1));
  });
}

/** Tap on a failed video of ours: send it again (same file, same key). */
export async function retryVideo(chatId, isGroup, msgId, saveCb) {
  const m = findMessage(chatId, isGroup, msgId);
  if (!m || !m.vfile || !(await RNFS.exists(mediaPath(m.vfile)))) {
    removeMessage(chatId, isGroup, msgId);
    throw new Error('The video file is gone');
  }
  patch(chatId, isGroup, msgId, { vstate: 'sending', progress: 0 });
  if (m.mid) {
    if (!m.said) await announce(chatId, isGroup, msgId, splitUp(chatId, isGroup).now, saveCb);
    put(chatId, isGroup, msgId);
    return;
  }
  await upload(chatId, isGroup, msgId, { header: true, saveCb });
}

function removeMessage(chatId, isGroup, msgId) {
  if (isGroup) ctx.actions.deleteGroupMessage(chatId, msgId);
  else ctx.actions.deleteMessage(chatId, msgId);
}

/**
 * A picked photo (the picker's asset) made ready for the preview and for
 * sending: adds base64 (the sharp picture that comes first), tiny (the blurred
 * one inside the message) and, for a bigger one, full (the picture itself, a
 * file). older: somebody has an older app, and gets `old`.
 */
export async function preparePhoto(asset, { onSlow, older = false } = {}) {
  const size = Number(asset.fileSize) || 0;
  if (asset.type === 'image/gif' && size > MAX_PHOTO_BYTES && onSlow) onSlow(); // takes a few seconds
  const made = await photoSet(asset.uri, MID_BYTES, AS_IT_IS_BYTES, MAX_PHOTO_BYTES);
  return { ...asset, ...made, ...(older ? { old: (await fitPhoto(asset.uri, OLD_PHOTO_BYTES)).base64 } : {}) };
}

/** Deletes the copies that picking a photo or video made. (The one in Photos stays, of course.) */
export function forgetPicked(asset) {
  const paths = [asset && asset.uri, asset && asset.full && asset.full.path].filter(Boolean)
    .map((p) => (String(p).startsWith('file://') ? decodeURIComponent(String(p).slice(7)) : String(p)));
  for (const p of new Set(paths)) if (/\/tmp\//.test(p)) RNFS.unlink(p).catch(() => {});
}

// ---- the usual way ----

const everyoneIn = (chatId, isGroup) => {
  const st = ctx.getState();
  return isGroup ? membersOf(st.groups[chatId] || {}, st.myId) : [chatId];
};
const splitUp = (chatId, isGroup) => {
  const to = everyoneIn(chatId, isGroup);
  return { now: to.filter((id) => !oldWay(id)), old: to.filter(oldWay) };
};
/** Find out which app they have, where we do not know it yet. Before the first splitUp. */
const askApps = (chatId, isGroup) => Promise.all(everyoneIn(chatId, isGroup).map((id) => findApp(id)));
/** Does anybody in this chat have an older app? Then preparePhoto makes a copy for them too. */
export const olderApps = (chatId, isGroup) => !!ctx && splitUp(chatId, isGroup).old.length > 0;

const plainOf = (uri) => String(uri || '').replace(/^data:[^,]*,/, '');
const bytesIn = (data) => Math.floor(data.length / 4) * 3 - (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0);
const midOf = (data, type) => ({ vid: randomHex(10), key: newMediaKey(), size: bytesIn(data), type });

/** What the others get to know: see 1 at the top. */
function pictureOf(m) {
  return {
    t: m.tiny || '', w: Math.round(m.w || 0), h: Math.round(m.h || 0), m: { vid: m.mid.vid, key: m.mid.key, size: m.mid.size, type: m.mid.type },
    ...(m.vkey ? { f: { vid: m.vid, key: m.vkey, size: m.size, ...(m.type === 'video' ? {} : { ext: m.ext }) } } : {}),
  };
}

/** The message, to those with a new app. */
async function announce(chatId, isGroup, msgId, to, saveCb) {
  const m = await settled(chatId, isGroup, msgId, (x) => !!x.mid);
  if (!m || !to.length) return;
  const st = ctx.getState();
  const extra = { pic: pictureOf(m), ...(m.type === 'video' ? { duration: Math.round((m.duration || 0) * 10) / 10 } : {}) };
  if (isGroup) {
    await sendGroupMessage(ctx.ws, st.myKeys, st.myId, chatId, st.groups[chatId], '', {
      id: msgId, to, extra: { ...extra, ...(m.type === 'video' ? { kind: 'video' } : {}) }, disappear: m.disappear || 0,
    });
  } else {
    await sendMessage(ctx.ws, st.myKeys, st.myId, chatId, st.contacts, '', {
      rawPayload: JSON.stringify({ type: m.type === 'video' ? 'video' : 'msg', text: '', id: msgId, ts: m.ts, ...extra, ...(m.disappear ? { disappear: m.disappear } : {}) }),
    }, saveCb);
  }
  patch(chatId, isGroup, msgId, { said: true });
}

const bytesOfMid = (m) => new Uint8Array(unb64(m.type === 'video' ? m.thumb : plainOf(m.image)));
const midIn = (m) => ({ ...m.mid, pad: padFor(m.mid.size) });
const fileIn = (m) => ({ path: mediaPath(m.vfile), vid: m.vid, key: m.vkey, size: m.size, pad: padFor(m.size) });
const copiesFor = (chatId, isGroup) => splitUp(chatId, isGroup).now.length;

/** Puts the files there: goes on until it is done, or the message is deleted. */
async function put(chatId, isGroup, msgId) {
  if (putting[msgId]) return;
  const asked = putting[msgId] = new Set();
  const m = await settled(chatId, isGroup, msgId, (x) => !!x.mid);
  if (!m) { delete putting[msgId]; return; }
  const going = () => !!findMessage(chatId, isGroup, msgId);
  const video = m.type === 'video';
  try {
    const copies = copiesFor(chatId, isGroup);
    if (!m.midUp) {
      await putBytes(midIn(m), bytesOfMid(m), { copies, going });
      patch(chatId, isGroup, msgId, { midUp: true });
    }
    if (m.vkey) {
      const file = fileIn(m), before = m.up || 0;
      await storeFile(file, {
        copies, going, parts: [...Array(partsOf(file.pad)).keys()].slice(before),
        onPart: (k, n, next) => patch(chatId, isGroup, msgId, { ...(next > 0 ? { up: before + next } : {}), ...(video ? { progress: (before + k) / (before + n) } : {}) }),
      });
    }
    patch(chatId, isGroup, msgId, { vstate: 'sent', progress: 1 });
    for (const who of asked) sayReady(who, m);
  } catch (e) {
    if (e.code === 'stopped') return;
    blog('[media] not there yet: ' + (e.code || e.message));
    if (e.code === 'store' || e.code === 'network') setTimeout(() => put(chatId, isGroup, msgId), e.code === 'store' ? 60000 : 10000);
    else patch(chatId, isGroup, msgId, { vstate: 'failed' });
  } finally {
    delete putting[msgId];
  }
}
const sayReady = (who, m) => { for (const vid of [m.mid.vid, m.vkey && m.vid]) if (vid) tell(ctx.ws, who, { vid, ready: true }); };

/** Sends a picked photo (see preparePhoto). Throws when the message could not be made. */
export async function sendPhoto({ chatId, isGroup, asset, disappear, saveCb }) {
  if (!RNFS || !ctx) throw new Error('Photos are not available');
  const st = ctx.getState();
  const full = asset.full && await keepFull(asset.full);
  forgetPicked(asset);
  const msg = {
    id: newId(), text: '', ts: Math.floor(Date.now() / 1000), from: st.myId, status: 'sent', own: true, disappear: disappear || 0,
    // Our own copy: the picker's file is deleted by iOS later.
    image: `data:${asset.type || 'image/jpeg'};base64,${asset.base64}`, w: asset.width || 0, h: asset.height || 0, tiny: asset.tiny || '',
    mid: midOf(asset.base64, asset.type || 'image/jpeg'), vstate: 'sending', ...full,
  };
  if (isGroup) ctx.actions.addGroupMessage(chatId, msg, false); else ctx.actions.addMessage(chatId, msg);
  await askApps(chatId, isGroup);
  const { now, old } = splitUp(chatId, isGroup);
  if (old.length) {
    const image = asset.old || asset.base64;
    if (isGroup) await sendGroupMessage(ctx.ws, st.myKeys, st.myId, chatId, st.groups[chatId], '', { id: msg.id, to: old, old: true, image, disappear: msg.disappear });
    else await sendMessage(ctx.ws, st.myKeys, st.myId, chatId, st.contacts, '', { rawPayload: JSON.stringify({ type: 'msg', text: '', image, id: msg.id, ts: msg.ts, ...(msg.disappear ? { disappear: msg.disappear } : {}) }) }, saveCb);
  }
  if (!now.length) { patch(chatId, isGroup, msg.id, { vstate: 'sent' }); return; }
  await announce(chatId, isGroup, msg.id, now, saveCb);
  put(chatId, isGroup, msg.id);
}

/** Our own copy of the photo itself: the fields its message gets. */
async function keepFull(full) {
  const ext = PHOTO_EXT[full.type];
  if (!ext || !(full.fileSize > 0) || full.fileSize > MAX_PHOTO_BYTES) return {};
  try {
    await ensureDirs();
    const vid = newId();
    const vfile = vid + '.' + ext;
    await take(full.path, mediaPath(vfile));
    return { vid, vfile, ext, size: full.fileSize, vkey: newMediaKey() };
  } catch (e) {
    blog('[photo] keep failed ' + (e && e.message));
    return {}; // the smaller one still goes
  }
}

// ---- the older way ----

const oldFile = (m) => ({ path: mediaPath(m.vfile), size: m.size, pad: m.pad || paddedSize(m.size), vid: m.vid, key: m.vkey });

/**
 * Our file on its way to `to`. Resolves true when it lies on the relay for
 * them to fetch, false when it went out in pieces (the older way).
 */
async function sendFile(chatId, isGroup, msgId, m, to, { parts, only }) {
  const mine = !parts && !only && !m.mid; // the whole file, for everyone: keep count
  if (!to.length) return false;
  const going = () => !!findMessage(chatId, isGroup, msgId);
  if (canStore() && !only) {
    try {
      const file = oldFile(m);
      await storeFile(file, {
        copies: to.length, parts: parts || [...Array(partsOf(file.pad)).keys()],
        onPart: mine ? (up, n) => patch(chatId, isGroup, msgId, { progress: up / n }) : null,
        going,
      });
      return true;
    } catch (e) {
      if (e.code !== 'store' || parts) throw e;
      blog('[media] the relay did not take it, sending in pieces');
    }
  }
  if (m.size > (m.type === 'video' ? MAX_PIECES_BYTES : MAX_PHOTO_UPLOAD / to.length)) throw new Error('too big for pieces');
  const n = Math.max(1, Math.ceil(m.size / CHUNK));
  const list = only && only.length ? only.filter((i) => i >= 0 && i < n) : [...Array(n).keys()];
  for (let k = 0; k < list.length; k++) {
    const i = list[k];
    if (!going()) return false; // deleted meanwhile
    // eslint-disable-next-line no-await-in-loop
    const piece = await read(mediaPath(m.vfile), i * CHUNK, CHUNK);
    const ciphertext = 'vchk|' + m.vid + '|' + i + '|' + n + '|' + mediaSeal(m.vkey, piece, aadOf(m.vid, i, n));
    for (const id of to) {
      // eslint-disable-next-line no-await-in-loop
      await sendSealedNow(ctx.ws, { to_id: id, ciphertext, silent: true });
    }
    if (mine) patch(chatId, isGroup, msgId, { progress: (k + 1) / list.length });
  }
  return false;
}

/** The file to everyone in the chat and, for a video, the message that announces it. */
async function upload(chatId, isGroup, msgId, { header, saveCb, old = false } = {}) {
  const m = findMessage(chatId, isGroup, msgId);
  if (!m) return;
  const st = ctx.getState();
  const all = splitUp(chatId, isGroup);
  const to = old ? all.old : [...all.now, ...all.old];
  try {
    uploading[m.vid] = true;
    const stored = await sendFile(chatId, isGroup, msgId, m, to, {});
    if (!header || !findMessage(chatId, isGroup, msgId)) return;
    const meta = {
      vid: m.vid, n: Math.max(1, Math.ceil(m.size / CHUNK)), key: m.vkey, thumb: m.thumb, duration: m.duration,
      w: m.w, h: m.h, size: m.size, ...(stored ? { pad: oldFile(m).pad } : {}),
    };
    if (isGroup) {
      await sendGroupMessage(ctx.ws, st.myKeys, st.myId, chatId, ctx.getState().groups[chatId], '', {
        id: msgId, to, old, extra: { kind: 'video', ...meta }, disappear: m.disappear || 0,
      });
    } else {
      const contacts = ctx.getState().contacts;
      await sendMessage(ctx.ws, st.myKeys, st.myId, chatId, contacts, '', {
        rawPayload: JSON.stringify({ type: 'video', id: msgId, ts: m.ts, text: '', ...meta, ...(m.disappear ? { disappear: m.disappear } : {}) }),
      }, saveCb);
    }
    if (!old) patch(chatId, isGroup, msgId, { vstate: 'sent', progress: 1 });
  } catch (e) {
    if (e && e.code === 'stopped') return; // deleted meanwhile
    blog('[video] send failed ' + (e && e.message));
    if (header && !old) patch(chatId, isGroup, msgId, { vstate: 'failed' });
    throw new Error('Video send failed. Tap it to try again.');
  } finally {
    delete uploading[m.vid];
  }
}

/** The other phone is missing something: send just that again, just to them. */
export async function onNeed(fromId, data) {
  if (!ctx || !data || !VID_RE.test(String(data.vid || ''))) return;
  if (uploading[data.vid]) return; // still on its way
  const st = ctx.getState();
  const missing = (Array.isArray(data.missing) ? data.missing : []).map(Number)
    .filter((x) => Number.isInteger(x) && x >= 0).slice(0, partsOf(MAX_VIDEO_BYTES) + 10);
  const search = [
    ...Object.keys(st.contacts || {}).filter((id) => id === fromId).map((id) => [id, false]),
    ...Object.keys(st.groups || {}).filter((g) => membersOf(st.groups[g], st.myId).includes(fromId)).map((g) => [g, true]),
  ];
  for (const [chatId, isGroup] of search) {
    const c = (isGroup ? st.groups : st.contacts)[chatId];
    const m = ((c && c.messages) || []).find((x) => x.own && (x.vid === data.vid || (x.mid && x.mid.vid === data.vid)));
    if (m && m.mid && data.store && !board.old(fromId)) {
      if (m.vstate !== 'sent') { put(chatId, isGroup, m.id); if (putting[m.id]) putting[m.id].add(fromId); return; }
      const mid = data.vid === m.mid.vid, how = { copies: copiesFor(chatId, isGroup), going: () => !!findMessage(chatId, isGroup, m.id) };
      const file = mid ? midIn(m) : fileIn(m), parts = missing.filter((i) => i < partsOf(file.pad));
      (mid ? putBytes(file, bytesOfMid(m), { ...how, parts }) : storeFile(file, { ...how, parts }))
        .then(() => tell(ctx.ws, fromId, { vid: data.vid, ready: true }), () => {});
      return;
    }
    if (m && m.vfile) {
      const what = data.store
        ? { parts: missing.filter((i) => i < partsOf(oldFile(m).pad)) }
        : { only: missing.slice(0, MAX_CHUNKS) };
      sendFile(chatId, isGroup, m.id, m, [fromId], what).catch(() => {});
      return;
    }
  }
}

// -------------------------------------------------------------- receiving --

// Someone we added (that gives them a name, if only an empty one) or have
// written to. A person who found our id and writes to us is neither.
/** Who may send us pieces: people we know, members of groups we know, and whoever's file we tapped. */
export function mayReceiveFrom(id) {
  if (!ctx || !id) return false;
  const st = ctx.getState();
  if (knowsPerson((st.contacts || {})[id])) return true;
  if (Object.values(st.groups || {}).some((g) => knowsGroup(g, st) && !g.kicked && membersOf(g, st.myId).includes(id))) return true;
  return Object.values(pendingAll()).some((p) => p.from === id && p.tapped);
}

const known = (p) => {
  const st = ctx.getState();
  return p.isGroup ? knowsGroup((st.groups || {})[p.chatId], st) : knowsPerson((st.contacts || {})[p.chatId]);
};

/**
 * May this file be fetched by itself? As in Signal: photos always, videos on
 * Wi-Fi, and nothing at all from someone we do not know. A tap fetches
 * anything. (Pieces from an older app come whether we are on Wi-Fi or not.)
 */
async function mayFetch(vid) {
  const p = pendingAll()[vid];
  if (!p) return true; // deleted meanwhile, see `going`
  return !!p.tapped || (known(p) && (!p.pad || !!p.mid || !!p.ext || (await onWifi())));
}

// Not now: the message shows an arrow to tap. A video from someone we know
// goes on by itself when there is Wi-Fi.
let waitingForWifi = false;
function hold(vid) {
  const p = pendingAll()[vid];
  if (!p) return;
  if (p.tapped) { start(vid); return; } // just now
  clearTimeout(needTimers[vid]);
  change(vid, { held: true });
  patch(p.chatId, p.isGroup, p.msgId, { vstate: 'waiting' });
  if (!known(p) || !p.pad || waitingForWifi) return;
  waitingForWifi = true;
  whenWifi().then(() => { waitingForWifi = false; startHeld(); }, () => { waitingForWifi = false; });
}

function startHeld() {
  const all = pendingAll();
  for (const vid of Object.keys(all)) if (all[vid].held) start(vid);
}

/** The arrow was tapped (or a download that failed): fetch it now. */
export function fetchMedia(vid) {
  const all = pendingAll();
  const p = all[vid];
  if (!p || !ctx) return;
  // The sharp picture and what comes after it: one tap.
  for (const v of Object.keys(all)) if (v === vid || (p.pic && all[v].msgId === p.msgId && all[v].chatId === p.chatId)) {
    change(v, { tapped: true, at: Date.now(), asks: 0, looks: 0 });
    start(v);
  }
  patch(p.chatId, p.isGroup, p.msgId, { vstate: 'downloading' });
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

/** What is said about a photo or a video, checked: { mid, file, video } or null. */
function pictureIn(d) {
  const p = d && d.pic;
  const video = !!d && (d.type === 'video' || d.kind === 'video');
  const mid = p && goodFile(p.m, MID_BYTES);
  const file = p && p.f ? goodFile(p.f, video ? MAX_VIDEO_BYTES : MAX_PHOTO_BYTES) : null;
  if (!mid || !Object.keys(PHOTO_EXT).includes(p.m.type)) return null;
  if ((video || p.f) && !file) return null;
  if (file && !video && !Object.values(PHOTO_EXT).includes(p.f.ext)) return null;
  return { mid: { ...mid, type: p.m.type }, file: file && { ...file, ...(video ? {} : { ext: p.f.ext }) }, video };
}
const side = (x) => Math.min(20000, Math.max(0, Math.round(Number(x) || 0)));

/** What the message of a photo or a video gets, however it is sent ({} when it is neither). */
export function pictureFields(d) {
  const p = pictureIn(d);
  if (p) {
    const all = { w: side(d.pic.w), h: side(d.pic.h), vid: (p.file || p.mid).vid, size: (p.file || p.mid).size, blur: true, vstate: 'downloading' };
    const tiny = tinyUri(d.pic.t);
    return p.video
      ? { ...all, type: 'video', tiny, thumb: '', duration: Math.max(0, Number(d.duration) || 0), progress: 0 }
      : { ...all, image: tiny || EMPTY, ...(p.file ? { ext: p.file.ext } : {}) };
  }
  if (d && !d.pic && (d.type === 'video' || d.kind === 'video')) {
    return {
      type: 'video', vid: d.vid, n: d.n, thumb: d.thumb || '', duration: d.duration || 0,
      w: d.w || 0, h: d.h || 0, size: d.size || 0, vstate: 'downloading', progress: 0,
    };
  }
  return d && typeof d.image === 'string' && d.image ? { image: `data:image/jpeg;base64,${d.image}`, ...photoFields(d) } : {};
}
const EMPTY = tinyUri('AQGEEA=='); // grey

/** Such a message has been stored: fetch what belongs to it. */
export function onPicture(chatId, isGroup, msgId, d, fromId) {
  if (!ctx) return;
  if (!d.pic) { onHeader(chatId, isGroup, msgId, d.type === 'video' || d.kind === 'video' ? d : d.file, fromId); return; }
  const p = pictureIn(d);
  if (!p) return;
  const all = pendingAll();
  const base = { chatId, isGroup: !!isGroup, msgId, from: fromId, at: Date.now(), sent: (Number(d.ts) || 0) * 1000, asks: 0, looks: 0, pic: true };
  const { mid, file, video } = p;
  if (!all[mid.vid]) all[mid.vid] = { ...base, ...mid, mid: true, video, only: !file };
  if (file && !all[file.vid]) all[file.vid] = { ...base, ...file, video };
  savePending(all);
  for (const f of [mid, file]) if (f && all[f.vid].from === fromId) start(f.vid);
}

/** The sharp picture that comes first. */
async function fetchMid(vid) {
  const p = pendingAll()[vid];
  if (!p || fetching[vid]) return;
  fetching[vid] = true;
  clearTimeout(needTimers[vid]);
  try {
    const data = b64(await getBytes(p, { going: () => !!pendingAll()[vid], may: () => mayFetch(vid), wait: isNew(p) }));
    patch(p.chatId, p.isGroup, p.msgId, {
      blur: false, ...(p.video ? { thumb: data } : { image: `data:${p.type};base64,${data}` }), ...(p.only ? { vstate: 'ready' } : {}),
    });
    finished(vid, p);
  } catch (e) { notGot(vid, p, e); } finally { delete fetching[vid]; }
}
const isNew = (p) => !!p.asks || Date.now() - (p.sent || p.at) < NEW_MS;
function notGot(vid, p, e) {
  const code = e && e.code;
  if (code === 'gone') {
    lookAgain(vid, e.at);
  } else if (code === 'held') {
    hold(vid);
  } else if (code !== 'stopped') {
    blog('[media] fetch failed ' + (code || (e && e.message)));
    patch(p.chatId, p.isGroup, p.msgId, { vstate: 'failed' });
    if (code === 'damaged') finished(vid, p); // else (a full phone, say) tried again at the next start
  }
}

/** They have put there what was missing. */
export function onReady(from, vid) {
  const p = pendingAll()[vid];
  if (p && p.pad && p.from === from && !p.held) { change(vid, { looks: 0 }); start(vid); }
}
/** They have the app open: whatever of theirs we still miss. */
export function onHere(id) {
  const all = pendingAll();
  for (const vid of Object.keys(all)) if (all[vid].pic && all[vid].from === id && all[vid].asks && !all[vid].held && !fetching[vid]) { change(vid, { asks: 1 }); start(vid); }
}

/** The older way: what a received photo message keeps about the picture that follows ({} without one). */
function photoFields(d) {
  const f = d && d.image && d.file;
  return f && Object.values(PHOTO_EXT).includes(f.ext)
    ? { vid: String(f.vid || ''), n: Number(f.n) || 0, size: Number(f.size) || 0, ext: f.ext, vstate: 'downloading' }
    : {};
}

/**
 * The announcement (1:1 'video', group gmsg kind 'video', or the `file` of a
 * photo) was stored as a message.
 */
function onHeader(chatId, isGroup, msgId, h, fromId) {
  if (!ctx || !h || !VID_RE.test(String(h.vid || '')) || !h.key) return;
  const n = Number(h.n);
  if (h.ext && !Object.values(PHOTO_EXT).includes(h.ext)) return;
  const stored = !!h.pad && canStore();
  if (stored && !goodSizes(h.size, h.pad, h.ext ? MAX_PHOTO_BYTES : MAX_VIDEO_BYTES)) return;
  if (!stored && (!Number.isInteger(n) || n < 1 || n > (h.ext ? MAX_PHOTO_CHUNKS : MAX_CHUNKS))) return;
  const all = pendingAll();
  if (all[h.vid] && all[h.vid].from !== fromId) return; // someone else's
  all[h.vid] = {
    chatId, isGroup: !!isGroup, msgId, key: h.key, n, from: fromId, at: Date.now(), asks: 0, ...(h.ext ? { ext: h.ext } : {}),
    ...(stored ? { size: h.size, pad: h.pad, looks: 0 } : {}),
  };
  savePending(all);
  start(h.vid);
}

async function start(vid) {
  if (!(await mayFetch(vid))) { hold(vid); return; }
  const p = pendingAll()[vid];
  if (!p) return;
  if (p.held) {
    change(vid, { held: false });
    patch(p.chatId, p.isGroup, p.msgId, { vstate: 'downloading' });
  }
  if (p.mid) { fetchMid(vid); return; }
  if (p.pad) { fetchStored(vid); return; }
  // Pieces that came while it was held were not kept: ask for them.
  if (p.held || p.tapped) askMissing(vid); else armNeed(vid);
  tryAssemble(vid);
}

/** Fetch a file that lies on the relay, or the rest of it. */
async function fetchStored(vid) {
  const p = pendingAll()[vid];
  if (!p || !p.pad || !ctx || fetching[vid]) return;
  fetching[vid] = true;
  clearTimeout(needTimers[vid]);
  const file = { path: partialPath(vid), size: p.size, pad: p.pad, vid, key: p.key };
  let begun = false;
  try {
    await ensureDirs();
    const has = (await RNFS.exists(file.path)) ? await sizeOf(file.path).catch(() => 0) : 0;
    // How many of the first parts we have. The file can hold later ones too, so
    // its size does not say it, except of a download that an older app began.
    const from = Math.min(p.got === undefined ? Infinity : p.got, Math.floor(has / PART), partsOf(p.pad));
    change(vid, { got: from });
    patch(p.chatId, p.isGroup, p.msgId, { vstate: 'downloading', progress: from / partsOf(p.pad) });
    await fetchFile(file, {
      from, wait: isNew(p),
      // Until the message is deleted (it may not be in the list yet at first).
      going: () => !!pendingAll()[vid] && (!begun || !!findMessage(p.chatId, p.isGroup, p.msgId)),
      may: () => mayFetch(vid),
      onPart: (k, n) => {
        begun = true;
        change(vid, { got: k, looks: 0, asks: 0 });
        patch(p.chatId, p.isGroup, p.msgId, { progress: k / n });
      },
    });
    const name = newId() + '.' + (p.ext || 'mp4'); // our own name: no one else can aim at a file here
    await RNFS.moveFile(file.path, mediaPath(name));
    patch(p.chatId, p.isGroup, p.msgId, { vfile: name, vstate: 'ready', progress: 1 });
    finished(vid, p);
  } catch (e) {
    notGot(vid, p, e);
  } finally {
    delete fetching[vid];
  }
}

// The part is not there. It may still be on its way up: look again a few times,
// then ask the sender for it.
function lookAgain(vid, at) {
  const p = pendingAll()[vid];
  if (!p) return;
  const again = isNew(p) && (p.looks || 0) < LOOKS;
  if (!again && (p.asks || 0) >= MAX_ASKS) {
    patch(p.chatId, p.isGroup, p.msgId, { vstate: 'failed' }); // tried again at the next start
    return;
  }
  if (again) change(vid, { looks: (p.looks || 0) + 1 });
  else {
    change(vid, { asks: (p.asks || 0) + 1, looks: 0 });
    const what = { vid, store: true, missing: [...Array(partsOf(p.pad)).keys()].slice(at) };
    if (p.pic) tell(ctx.ws, p.from, what).catch(() => {}); else ask(p, what);
  }
  clearTimeout(needTimers[vid]);
  needTimers[vid] = setTimeout(() => start(vid), again ? 500 : p.pic ? 1000 : NEED_AFTER_MS);
}

function change(vid, p) {
  const all = pendingAll();
  if (!all[vid]) return;
  all[vid] = { ...all[vid], ...p };
  savePending(all);
}

/** Done with a file, one way or the other: forget it here and on the relay. */
function finished(vid, p) {
  clearTimeout(needTimers[vid]);
  dropPieces(vid, p.n);
  const all = pendingAll();
  delete all[vid];
  savePending(all);
  if (p.pad) sayDone(partNames({ vid, key: p.key, pad: p.pad }));
}

// The relay deletes a file when everyone has it. If it can't be reached now,
// it is told at the next start.
async function sayDone(names) {
  if (await tellDone(names)) return;
  ls('vdone', [...(ls('vdone') || []), names].slice(-50));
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
  await ask(p, { vid, missing });
  armNeed(vid);
}

async function ask(p, what) {
  const st = ctx.getState();
  const c = (st.contacts || {})[p.from];
  if (!c || !c.publicKey || !st.myKeys) return;
  try {
    await sendControl(ctx.ws, st.myKeys, p.from, c.publicKey, { type: 'vneed', ...what }, { silent: true });
  } catch (e) {}
}

async function tryAssemble(vid) {
  const all = pendingAll();
  const p = all[vid];
  if (!p || assembling[vid] || !have[vid] || have[vid].size < p.n) return;
  assembling[vid] = true;
  const name = newId() + '.' + (p.ext || 'mp4'); // our own name: no one else can aim at a file here
  try {
    await ensureDirs();
    const all = [...Array(p.n).keys()];
    await join({ pieces: all.map((i) => chunkPath(vid, i)), labels: all.map((i) => aadOf(vid, i, p.n)), key: p.key, path: mediaPath(name) });
    patch(p.chatId, p.isGroup, p.msgId, { vfile: name, vstate: 'ready', progress: 1 });
    finished(vid, p);
  } catch (e) {
    blog('[video] open failed ' + (e && e.message));
    patch(p.chatId, p.isGroup, p.msgId, { vstate: 'failed' });
    finished(vid, p);
  } finally {
    delete assembling[vid];
  }
}

function dropPieces(vid, n) {
  for (let i = 0; have[vid] && i < n; i++) RNFS.unlink(chunkPath(vid, i)).catch(() => {});
  delete have[vid];
  RNFS.unlink(partialPath(vid)).catch(() => {});
}

// ----------------------------------------------------------- housekeeping --

// Voice messages of ours were kept as plain files in Caches.
async function moveOldVoices() {
  const bag = ctx.getState().contacts || {};
  for (const id of Object.keys(bag)) {
    for (const m of (bag[id] && bag[id].messages) || []) {
      if (m.type !== 'voice' || !m.own || !/^(\/|file:)/.test(String(m.audio || ''))) continue;
      // The app's folder has another path after an update: only the name counts.
      const old = RNFS.CachesDirectoryPath + '/' + decodeURI(String(m.audio)).split('/').pop();
      // eslint-disable-next-line no-await-in-loop
      const kept = (await RNFS.exists(old).catch(() => false)) ? await keepVoice(old).catch(() => null) : null;
      patch(id, false, m.id, kept || { audio: '' });
    }
  }
}

/** A recording (plain file) as a sealed file: the fields its message gets. */
export async function keepVoice(path) {
  await ensureDirs();
  const vfile = newId() + '.' + (path.split('.').pop() || 'm4a');
  await take(path, mediaPath(vfile));
  return { vfile, audio: '' };
}

/** What VoiceMessage plays: { path } or { data } (base64), or null when it is gone. */
export const voiceSource = (m) => (m.vfile ? { path: mediaPath(m.vfile) } : m.audio && !m.own ? { data: m.audio } : null);

/** At start-up: re-learn which pieces are on disk, finish what can be finished. */
export async function resumeMedia() {
  if (!RNFS || !ctx) return;
  try {
    await ensureDirs();
    await moveOldVoices();
    await sealOld().catch((e) => blog('[media] sealing failed ' + (e && e.message)));
    tidy();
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
          if (m.own && m.mid && m.vstate === 'sending') {
            if (Date.now() - m.ts * 1000 > WEEK) { patch(id, isGroup, m.id, { vstate: 'failed' }); continue; }
            // eslint-disable-next-line no-await-in-loop
            if (!m.said) await announce(id, isGroup, m.id, splitUp(id, isGroup).now).catch(() => {});
            put(id, isGroup, m.id);
          } else if (m.type === 'video' && m.own && (m.vstate === 'sending' || m.vstate === 'preparing')) {
            patch(id, isGroup, m.id, { vstate: m.vfile ? 'failed' : 'gone' });
          }
        }
      }
    }
    // What never came: ask again after a restart, for a week. What waits for a
    // tap or for Wi-Fi stays as long as its message.
    const all = pendingAll();
    for (const vid of Object.keys(all)) {
      if (!all[vid].ext && !all[vid].pad) continue;
      if (!all[vid].held && Date.now() - all[vid].at > WEEK) delete all[vid]; else Object.assign(all[vid], { asks: 0, looks: 0 });
    }
    savePending(all);
    for (const vid of Object.keys(all)) start(vid);
    const done = ls('vdone') || [];
    ls('vdone', null);
    for (const names of done) sayDone(names);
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
        for (const m of (bag[id] && bag[id].messages) || []) if (m.vfile) used.add(m.vfile);
      }
    }
    const pend = pendingAll();
    const now = Date.now();
    if (await RNFS.exists(mediaDir())) {
      for (const f of await RNFS.readDir(mediaDir())) {
        const age = now - new Date(f.mtime || 0).getTime();
        if (!used.has(f.name) && age > 120000) RNFS.unlink(f.path).catch(() => {});
      }
    }
    // Pending videos whose message was deleted, and pieces nobody announced in 3 days.
    let changed = false;
    for (const vid of Object.keys(pend)) {
      const p = pend[vid];
      if (!findMessage(p.chatId, p.isGroup, p.msgId)) {
        dropPieces(vid, p.n);
        delete pend[vid];
        changed = true;
        if (p.pad) sayDone(partNames({ vid, key: p.key, pad: p.pad })); // no longer wanted
      }
    }
    if (changed) savePending(pend);
    startHeld(); // someone we have written to since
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
  try { ls('vpending', null); ls('vdone', null); } catch (e) {}
}
