/**
 * ML-KEM-768 for cryptoCore.js, so for tests: the phone uses mlkem-native
 * (ios/OfflineApp/mlkem). FIPS 203, 7.2 wants a public key to be checked
 * before it is used. This version of the library leaves that to us.
 */
import { ml_kem768 as kem } from '@noble/post-quantum/ml-kem';

const Q = 3329;
function check(pub) {
  if (!(pub instanceof Uint8Array) || pub.length !== 1184) throw new Error('bad ML-KEM key');
  for (let i = 0; i < 1152; i += 3) {
    if ((pub[i] | ((pub[i + 1] & 15) << 8)) >= Q || ((pub[i + 1] >> 4) | (pub[i + 2] << 4)) >= Q) throw new Error('bad ML-KEM key');
  }
  return pub;
}

export const ml_kem768 = {
  keygen: (seed) => kem.keygen(seed),
  encapsulate: (pub, random) => kem.encapsulate(check(pub), random),
  decapsulate: (ct, priv) => {
    if (ct.length !== 1088 || priv.length !== 2400) throw new Error('bad ML-KEM ciphertext');
    return kem.decapsulate(ct, priv);
  },
};
