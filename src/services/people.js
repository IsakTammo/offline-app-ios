/**
 * Adding someone: whose id is this, and is the key the server gives us really
 * theirs? The server is not trusted for that. Either the link or QR code
 * carries a fingerprint of the key, or the public key log must prove it.
 */
import { fetchIdentity, identityIsGone } from './api';
import { splitCode, keyMark } from './links';
import { checkKey } from './keylog';

const FALSE_KEY = 'The server gives a false key for this ID. Nobody was added.';

/**
 * code: out of codeFromText or inviteId. known: the contact, if we have them.
 * Resolves { id, publicKey } or { id, error }: a sentence to show.
 */
export async function lookUpPerson(code, known) {
  const { id, mark } = splitCode(code);
  if (known && known.publicKey) {
    return mark && keyMark(known.publicKey) !== mark
      ? { id, error: 'Warning: this code has another key than the one you have for this ID. Ask them for a new code, in person if you can.' }
      : { id, publicKey: known.publicKey };
  }
  const info = await fetchIdentity(id);
  if (!info || !info.identity_key) {
    return { id, error: (await identityIsGone(id)) ? 'No user found for that ID' : 'Could not reach the server. Try again.' };
  }
  const publicKey = info.identity_key;
  if (mark) return keyMark(publicKey) === mark ? { id, publicKey } : { id, error: 'The key from the server does not match this code. Nobody was added. Ask them for a new code.' };
  const r = await checkKey(id, publicKey);
  if (r === 'ok') return { id, publicKey };
  return { id, error: r === 'later' ? 'Could not verify the key of this ID right now. Try again in a moment.' : FALSE_KEY };
}
