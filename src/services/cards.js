/**
 * CARDS. Whoever hears from someone for the first time has to know if that key
 * is really theirs (keylog.js), and which prekeys to answer with. Asking the
 * relay about it at that very moment would tell it who has just written to
 * whom, and the members of a new group would ask about each other all at once.
 * So nobody asks. It comes along:
 *
 *   - in the first message to someone new: our own card, inside the envelope
 *   - to the members of a group: the cards of the others, from whoever made it
 *
 * A card proves itself, wherever it came from: the proof is signed by the relay
 * and a witness, the prekeys by the person.
 *
 *   { p: proof (keylog.js), b: signed prekeys, o: one that is used once, k: the key, w: where they are reached }
 *
 * o is only in our own: fetching one from the relay to answer us with would say
 * just as much. k and w are only in those of others: our envelope says that anyway.
 */
import { ls } from './storage';
import { checkProof, proofOf } from './keylog';
import { verifyBundle } from './crypto';

const MARK = 'card|';
const MOST = 12000;           // letters
const WAY_RE = /^\d{1,3}\.[A-Za-z0-9+/]{22}==$/;

const parts = (b) => (b ? { spk_id: b.spk_id, spk: b.spk, kem_id: b.kem_id, kem: b.kem, keys_ts: b.keys_ts, keys_sig: b.keys_sig } : null);

/** Ours, to go in front of what is in the envelope. '' when we have no proof yet. once: { id, key } */
export function ourCard(myId, once) {
  const p = proofOf(myId), b = parts(ls('myBundle'));
  return p && b && b.keys_sig ? MARK + JSON.stringify({ p, b, o: once }) + '\n' : '';
}
/** { card, payload }: takes it off again. */
export function takeCard(payload) {
  if (typeof payload !== 'string' || !payload.startsWith(MARK)) return { card: null, payload };
  const nl = payload.indexOf('\n');
  if (nl < 0) return { card: null, payload: '' };
  let card = null;
  try { if (nl < MOST) card = JSON.parse(payload.slice(MARK.length, nl)); } catch (e) {}
  return { card: card && typeof card === 'object' ? card : null, payload: payload.slice(nl + 1) };
}

/**
 * Someone else's, for a group. way: { g, w }. bundle: as it stands in messages.js.
 * Null when we could not prove it, or only know them by what stands on the relay.
 */
export function cardOf(id, pub, bundle, way) {
  const p = proofOf(id);
  return p && bundle && bundle.sig && way && !way.s ? { k: pub, p, b: { spk_id: bundle.spk_id, spk: bundle.spk, kem_id: bundle.kem_id, kem: bundle.kem, keys_ts: bundle.ts, keys_sig: bundle.sig }, w: way.g + '.' + way.w } : null;
}

/** What a card says about this person: { said: 'ok' | 'bad' | 'later', info, once, way }. info: as from the relay. */
export function readCard(id, pub, card) {
  const said = checkProof(id, pub, card && card.p);
  if (said !== 'ok') return { said };
  const info = card.b && typeof card.b === 'object' ? { ...parts(card.b), user_id: id, identity_key: pub } : null;
  const [g, w] = WAY_RE.test(card.w || '') ? card.w.split('.') : [];
  const o = card.o && Number.isSafeInteger(card.o.id) && typeof card.o.key === 'string' && card.o.key.length === 44 ? { id: card.o.id, key: card.o.key } : null;
  return { said, once: o, info: info && verifyBundle(pub, id, info, true) ? info : null, way: w ? { g: Number(g), w } : null };
}
