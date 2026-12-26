// After "pod install": is what was fetched what we have looked at? WebRTC comes
// as a finished program without a checksum, and it holds all calls. A new
// version (ios/Podfile) needs a new line here:
//   shasum -a 256 ios/Pods/JitsiWebRTC/WebRTC.xcframework/ios-arm64/WebRTC.framework/WebRTC
import fs from 'node:fs';
import crypto from 'node:crypto';

const WANT = {
  'JitsiWebRTC/WebRTC.xcframework/ios-arm64/WebRTC.framework/WebRTC': '4b14b804c86ad5ca8d0ff6e70574ee445d795a35c3f15c5cdf6470a409dd429a', // 155.0.1
};
const pods = new URL('../ios/Pods/', import.meta.url);
for (const [file, sum] of Object.entries(WANT)) {
  const at = new URL(file, pods);
  if (!fs.existsSync(at)) { console.error('[pods] STOPPED: ' + file + ' is not there. Has the version changed? See scripts/check_pods.mjs'); process.exit(1); }
  const got = crypto.createHash('sha256').update(fs.readFileSync(at)).digest('hex');
  if (got !== sum) { console.error(`[pods] STOPPED: ${file} is another one than before (${got}).`); process.exit(1); }
  console.log('[pods] ' + file + ' is the one we know');
}
