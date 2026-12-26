# Offline for iOS

End-to-end encrypted messages and calls. No phone number, no email, no
account: your identity is a key pair made on your phone.

- **Handshake:** PQXDH with X25519 + ML-KEM-768 (FIPS 203) + P-256
- **Messages:** Double Ratchet with ML-KEM-768 renewed during the chat,
  AES-256-GCM, a new key for every message, in groups too
- **Groups:** up to 50 members, a new key for every message, with the same
  post-quantum protection
- **Sealed sender:** every message is filled up to the same size and left at an
  address that only the people in the chat can work out, so the server is not
  told who it is from or who it is for
- **Six servers:** five gates and a relay. A gate can never open what passes
  through it, and the relay never talks to a phone directly
- **Receipts, typing, online status:** small marks that every open phone gets;
  only the contact's phone can tell which are for it
- **Calls:** WebRTC, DTLS-SRTP with X25519 + ML-KEM-768 and AES-256-GCM, always
  through our own relay, which passes on ciphertext only
- **Without internet:** texts and photos to people near you over Bluetooth, in
  the same encrypted envelope
- **Storage:** keys in the iOS Keychain, local data encrypted (MMKV)

Website: https://offlineapp.org · Server code: the `offline-server` repository.

## Building

Requirements: macOS, Xcode, Node 18+, CocoaPods.

```bash
npm install               # also applies the patches in scripts/
node scripts/pins.mjs     # the public keys of the servers, checked against our signature
cd ios && pod install && cd ..
node scripts/check_pods.mjs
npx react-native run-ios
```

The app only talks to servers whose keys it was built with
(`src/services/pins.json`, filled in by `scripts/pins.mjs`), so no server can
swap them later.
The app contains **no server secrets**: TURN credentials are fetched from
`/turn-credentials` and expire after about 12 hours.

## Licence

AGPL-3.0, see `LICENSE`. The name and logo are not covered by the licence,
see `TRADEMARKS.md`. Contributions: `CONTRIBUTING.md`. Security reports:
`SECURITY.md`.
