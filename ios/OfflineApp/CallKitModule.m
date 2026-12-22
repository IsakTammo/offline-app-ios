//  CallKitModule.m — RN bridge for CallKitModule.swift
#import <React/RCTBridgeModule.h>
#import <React/RCTEventEmitter.h>

@interface RCT_EXTERN_MODULE(CallKitModule, RCTEventEmitter)

RCT_EXTERN_METHOD(startCall:(NSString *)uuid handle:(NSString *)handle hasVideo:(BOOL)hasVideo)
RCT_EXTERN_METHOD(reportCallConnected:(NSString *)uuid)
RCT_EXTERN_METHOD(reportIncomingCall:(NSString *)uuid handle:(NSString *)handle hasVideo:(BOOL)hasVideo callerId:(NSString *)callerId)
RCT_EXTERN_METHOD(answerCall:(NSString *)uuid)
RCT_EXTERN_METHOD(endCall:(NSString *)uuid)
RCT_EXTERN_METHOD(reportCallEnded:(NSString *)uuid reason:(NSString *)reason)
RCT_EXTERN_METHOD(updateCall:(NSString *)uuid handle:(NSString *)handle callerId:(NSString *)callerId hasVideo:(BOOL)hasVideo)
RCT_EXTERN_METHOD(getPendingCalls:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(playTone:(NSString *)name loop:(BOOL)loop speaker:(BOOL)speaker kind:(NSString *)kind)
RCT_EXTERN_METHOD(stopTone)
RCT_EXTERN_METHOD(ensureCallAudio)
RCT_EXTERN_METHOD(setCameraZoom:(nonnull NSNumber *)factor front:(BOOL)front resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(getCameraZoomRange:(BOOL)front resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(encodeVoice:(NSString *)wavPath resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(prepareVideo:(NSString *)src maxBytes:(nonnull NSNumber *)maxBytes resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(saveToPhotos:(NSString *)src isVideo:(BOOL)isVideo resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(playVideo:(NSString *)path)
RCT_EXTERN_METHOD(haptic)
RCT_EXTERN_METHOD(copyExpiring:(NSString *)text seconds:(nonnull NSNumber *)seconds)

@end

// SecureStore lives in CallKitModule.swift (Keychain storage key + bundle hash).
@interface RCT_EXTERN_MODULE(SecureStore, NSObject)
RCT_EXTERN__BLOCKING_SYNCHRONOUS_METHOD(getStorageKey)
RCT_EXTERN__BLOCKING_SYNCHRONOUS_METHOD(bundleHash)
RCT_EXTERN__BLOCKING_SYNCHRONOUS_METHOD(p256Keypair)
RCT_EXTERN__BLOCKING_SYNCHRONOUS_METHOD(p256Ecdh:(NSString *)priv pub:(NSString *)pub)
RCT_EXTERN__BLOCKING_SYNCHRONOUS_METHOD(p256Sign:(NSString *)priv message:(NSString *)message)
RCT_EXTERN_METHOD(setCallerDirectory:(NSString *)json)
@end
