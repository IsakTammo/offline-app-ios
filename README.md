# Offline for iOS

End-to-end encrypted messages and calls. No phone number, no email, no
account: your identity is a key pair made on your phone.

- **Handshake:** PQXDH with X25519 + ML-KEM-768 (FIPS 203) + P-256
- **Messages:** Double Ratchet with ML-KEM-768 renewed during the chat,
  AES-256-GCM, a new key for every message, in groups too
- **Sealed sender:** the server sees who a packet is *for*, not who sent it
  (messages and calls); the envelope uses P-256 + ML-KEM-768
- **Receipts, typing, online status, call setup:** same post-quantum
  protection, one key per packet
- **Calls:** WebRTC, DTLS-SRTP with X25519 + ML-KEM-768 and AES-256-GCM, always
  through our own TURN relay, so nobody in a call sees your IP address; the relay sees only ciphertext and uses short-lived credentials issued by the server
- **Storage:** keys in the iOS Keychain, local data encrypted (MMKV)

Website: https://offlineapp.org · Server code: the `offline-server` repository.

## Building

Requirements: macOS, Xcode, Node 18+, CocoaPods.

```bash
npm install          # also applies scripts/patch-webrtc-pip.js
cd ios && pod install && cd ..
npx react-native run-ios
```

The app talks to `https://offlineapp.org` (`API_BASE` in
`src/services/api.js`). To run against your own server, change it there.
The app contains **no server secrets**: TURN credentials are fetched from
`/turn-credentials` and expire after about 12 hours.

## Licence

AGPL-3.0, see `LICENSE`. The name and logo are not covered by the licence,
see `TRADEMARKS.md`. Contributions: `CONTRIBUTING.md`. Security reports:
`SECURITY.md`.
