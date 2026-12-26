/**
 * What one member writes to all the others at once, in JavaScript: the
 * reference for ios/OfflineApp/VaultGroups.swift and what tests run on. How it
 * is used is told in groupLine.js.
 *
 * Every member has a chain of keys for the group: ck -> HMAC(ck, 2) -> … Each
 * message uses up one. From its key HMAC(ck, 1) come the mark on the board, the
 * address the message lies at, and what it is locked with. Someone who takes a
 * phone finds no key of what has been read.
 *
 * The others get the start of the chain one by one ("wrap"): locked with the
 * key that only the two share (MARKS in cryptoCore.js) and sent inside an
 * ordinary encrypted message. A new chain is made now and then, and always when
 * someone is removed.
 *
 * Everybody in the group has the same chain, so it proves nothing about who
 * wrote. That is what the proofs are for: one of 16 bytes for each reader, made
 * with a key only that reader and the writer have. As in the rest of the app
 * nobody can show someone else that a text is genuine.
 */
import { b64, unb64 } from '../utils/helpers';

export const DATA = 6928;                 // as every piece on the relay (drops.js)
const HALF = DATA / 2, ROOM = HALF - 28;  // all of it is in the first half
const PROOF = 16, AHEAD = 100, KEEP_S = 86400, MOST = 200;
const SALT = 'offline-group-v1';

const utf8 = (s) => new TextEncoder().encode(s);
const text = (b) => new TextDecoder().decode(b);
const bytes = (s) => new Uint8Array(unb64(s));
const u32 = (n) => new Uint8Array([n >>> 24, n >>> 16, n >>> 8, n]);
const r32 = (b, o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
const fail = (m) => new Error(m);

/** tools: get, set, mac, hkdf, lock, unlock, sha256, randomBytes, toThem(id), fromThem(id), now() */
export function groupOps({ get, set, mac, hkdf, lock, unlock, sha256, randomBytes, toThem, fromThem, now }) {
  const load = (gid) => get('grp:' + gid) || { own: [], theirs: {}, skipped: [] };
  const keep = (gid, g) => {
    set('grp:' + gid, g);
    const all = get('gids') || [];
    if (!all.includes(gid)) set('gids', [...all, gid]);
  };
  const make = () => {
    const ck = randomBytes(32);
    return { c: b64(randomBytes(8)), ck: b64(ck), hk: b64(mac(ck, new Uint8Array([3]))), n: 0, at: now() };
  };
  const step = (ck) => ({ mk: mac(ck, new Uint8Array([1])), next: mac(ck, new Uint8Array([2])) });
  const of = (mk) => ({
    mark: b64(mac(mk, utf8('mark')).slice(0, 8)), address: b64(mac(mk, utf8('address')).slice(0, 16)), key: mac(mk, utf8('key')),
  });
  const proof = (pair, gid, c, n, body) => mac(hkdf(pair, utf8(SALT), 'proof|' + gid + '|' + c), concat(u32(n), sha256(body))).slice(0, PROOF);
  const label = (gid, c, n) => utf8('offline-group-v1|' + gid + '|' + c + '|' + n);
  const ownOf = (g, c) => { const o = c ? g.own.find((x) => x.c === c) : g.own[0]; if (!o) throw fail('no such chain'); return o; };
  const theirsOf = (g, id, c) => (g.theirs[id] || []).find((x) => x.c === c);

  /** Forward to n. The keys of what is passed over are kept for a while. */
  function forward(g, id, t, n, keepKeys) {
    if (n - t.n > (keepKeys ? AHEAD : 100000)) throw fail('too far ahead');
    let ck = bytes(t.ck);
    for (; t.n < n; t.n += 1) {
      const s = step(ck);
      if (keepKeys) g.skipped.push({ id, c: t.c, n: t.n, mk: b64(s.mk), at: now() });
      ck = s.next;
    }
    t.ck = b64(ck);
    g.skipped = g.skipped.filter((x) => now() - x.at < KEEP_S).slice(-MOST);
  }

  return {
    /** Our chains: the one in use, and the next one if there is one. */
    'grp.own': ({ gid }) => {
      const g = load(gid);
      if (!g.own.length) { g.own.push(make()); keep(gid, g); }
      return { chains: g.own.map(({ c, n, at }) => ({ c, n, at })) };
    },
    /** A new one, for later. */
    'grp.make': ({ gid }) => {
      const g = load(gid);
      const k = make();
      g.own = [...g.own.slice(0, 1), k];
      keep(gid, g);
      return { c: k.c };
    },
    /** From now on the later one. */
    'grp.turn': ({ gid }) => { const g = load(gid); if (g.own.length > 1) { g.own.shift(); keep(gid, g); } return {}; },
    /** Our chain, for one member. */
    'grp.wrap': ({ gid, id, c }) => {
      const o = ownOf(load(gid), c);
      return { w: b64(lock(hkdf(toThem(id), utf8(SALT), 'give|' + gid), concat(bytes(o.c), u32(o.n), bytes(o.ck), bytes(o.hk)), utf8(SALT))) };
    },
    'grp.take': ({ gid, id, w }) => {
      const pair = fromThem(id);
      if (!pair) throw fail('no key of theirs');
      const b = unlock(hkdf(pair, utf8(SALT), 'give|' + gid), bytes(w), utf8(SALT));
      if (b.length !== 76) throw fail('bad chain');
      const k = { c: b64(b.slice(0, 8)), n: r32(b, 8), ck: b64(b.slice(12, 44)), hk: b64(b.slice(44)) };
      const g = load(gid);
      // One we have is further on: never back.
      if (!theirsOf(g, id, k.c)) { g.theirs[id] = [...(g.theirs[id] || []), k].slice(-2); keep(gid, g); }
      return { c: k.c, n: k.n };
    },
    /** What the next messages of a member look like. */
    'grp.next': ({ gid, id, count }) => {
      const list = [];
      for (const t of load(gid).theirs[id] || []) {
        let ck = bytes(t.ck);
        for (let i = 0; i < count; i++) { const s = step(ck), k = of(s.mk); list.push({ c: t.c, n: t.n + i, mark: k.mark, address: k.address }); ck = s.next; }
      }
      return { list };
    },
    /** What we passed over and have not read. */
    'grp.missed': ({ gid, id }) => ({
      list: load(gid).skipped.filter((x) => x.id === id).map((x) => { const k = of(bytes(x.mk)); return { c: x.c, n: x.n, mark: k.mark, address: k.address }; }),
    }),
    /** Marks that say "here" or "gone" to the whole group. id: whose, or our own. */
    'grp.here': ({ gid, id, texts }) => {
      const g = load(gid);
      const list = id ? g.theirs[id] || [] : g.own.slice(0, 1);
      return { marks: list.flatMap((x) => texts.map((t) => b64(mac(bytes(x.hk), utf8(t)).slice(0, 8)))) };
    },
    'grp.seal': ({ gid, text: t, to }) => {
      const g = load(gid), o = ownOf(g), s = step(bytes(o.ck)), k = of(s.mk), body = utf8(t), { n } = o;
      const plain = concat(new Uint8Array([to.length, body.length >>> 8, body.length]), ...to.map((id) => proof(toThem(id), gid, o.c, n, body)), body);
      if (plain.length > ROOM || to.length > 255) throw fail('too long');
      const half = lock(k.key, concat(plain, new Uint8Array(ROOM - plain.length)), label(gid, o.c, n));
      o.ck = b64(s.next);
      o.n += 1;
      keep(gid, g);
      return { c: o.c, n, mark: k.mark, address: k.address, data: b64(concat(half, randomBytes(HALF))) };
    },
    'grp.open': ({ gid, id, c, n, data }) => {
      const g = load(gid), t = theirsOf(g, id, c), pair = fromThem(id);
      if (!t || !pair) throw fail('no such chain');
      const at = g.skipped.findIndex((x) => x.id === id && x.c === c && x.n === n);
      let mk;
      if (at >= 0) {
        mk = bytes(g.skipped[at].mk);
        g.skipped.splice(at, 1);
      } else {
        if (n < t.n) throw fail('read before');
        forward(g, id, t, n, true);
        const s = step(bytes(t.ck));
        mk = s.mk;
        t.ck = b64(s.next);
        t.n += 1;
      }
      const plain = unlock(of(mk).key, bytes(data).slice(0, HALF), label(gid, c, n));
      const count = plain[0], size = (plain[1] << 8) | plain[2], from = 3 + count * PROOF;
      if (from + size > plain.length) throw fail('bad message');
      const body = plain.slice(from, from + size), want = b64(proof(pair, gid, c, n, body));
      let good = false;
      for (let i = 0; i < count; i++) if (b64(plain.slice(3 + i * PROOF, 3 + (i + 1) * PROOF)) === want) good = true;
      if (!good) throw fail('not from them'); // and nothing is kept: the real one can still come
      keep(gid, g);
      return { text: text(body) };
    },
    /** Number n came another way. */
    'grp.skip': ({ gid, id, c, n }) => {
      const g = load(gid), t = theirsOf(g, id, c);
      if (!t) return {};
      const at = g.skipped.findIndex((x) => x.id === id && x.c === c && x.n === n);
      if (at >= 0) g.skipped.splice(at, 1);
      else if (n >= t.n) { forward(g, id, t, n, n - t.n <= AHEAD); forward(g, id, t, n + 1, false); } else return {};
      keep(gid, g);
      return {};
    },
    /** One member, or all of the group. */
    'grp.drop': ({ gid, id }) => {
      if (id) {
        const g = load(gid);
        delete g.theirs[id];
        g.skipped = g.skipped.filter((x) => x.id !== id);
        keep(gid, g);
      } else { set('grp:' + gid, null); set('gids', (get('gids') || []).filter((x) => x !== gid)); }
      return {};
    },
    'grp.ids': () => ({ ids: get('gids') || [] }),
  };
}
