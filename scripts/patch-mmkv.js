// The key of the app's storage goes from the phone's key room (ios/OfflineApp/
// Vault.swift) straight to MMKV. react-native-mmkv only takes it as text from
// JavaScript; with this it takes the name of a key and asks Vault for it.
// Applied after every npm install (package.json "postinstall"). Stops the
// build if the library has changed and this no longer fits.
const fs = require('fs');
const path = require('path');

const file = path.join(__dirname, '..', 'node_modules', 'react-native-mmkv', 'ios', 'MmkvHostObject.mm');
const MARK = '// offline-patch';
const changes = [
  ['#import <Foundation/Foundation.h>\n', `#import <Foundation/Foundation.h>
#import <objc/message.h>

${MARK}: \`name\` says which key, the app's Vault has it.
static NSData* offlineKey(NSString* name) {
  if (name == nil) {
    return nil;
  }
  Class vault = NSClassFromString(@"Vault");
  SEL ask = NSSelectorFromString(@"storageKey:");
  NSData* key = nil;
  if ([vault respondsToSelector:ask]) {
    key = ((NSData * (*)(id, SEL, NSString*)) objc_msgSend)(vault, ask, name);
  }
  if ([key length] != 16) {
    throw std::runtime_error("There is no such storage key!");
  }
  return key;
}
`],
  ['NSData* cryptData = cryptKey == nil ? nil : [cryptKey dataUsingEncoding:NSUTF8StringEncoding];', 'NSData* cryptData = offlineKey(cryptKey);'],
  ['NSData* encryptionKeyBytes = [encryptionKey dataUsingEncoding:NSUTF8StringEncoding];', 'NSData* encryptionKeyBytes = offlineKey(encryptionKey);'],
];

let src = fs.readFileSync(file, 'utf8');
if (src.includes(MARK)) {
  console.log('[patch-mmkv] already applied');
} else {
  for (const [from, to] of changes) {
    if (src.split(from).length !== 2) {
      console.error('[patch-mmkv] MmkvHostObject.mm is not what it was, stopping');
      process.exit(1);
    }
    src = src.replace(from, () => to);
  }
  fs.writeFileSync(file, src);
  console.log('[patch-mmkv] applied');
}
