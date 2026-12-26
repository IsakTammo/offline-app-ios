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
RCT_EXTERN_METHOD(callSound:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(setCameraZoom:(nonnull NSNumber *)factor front:(BOOL)front resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(getCameraZoomRange:(BOOL)front resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(encodeVoice:(NSString *)wavPath resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(prepareVideo:(NSString *)src maxBytes:(nonnull NSNumber *)maxBytes resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(fitPhoto:(NSString *)src maxBytes:(nonnull NSNumber *)maxBytes fullBytes:(nonnull NSNumber *)fullBytes resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(photoSet:(NSString *)src sizes:(NSDictionary *)sizes resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(saveToPhotos:(NSString *)src isVideo:(BOOL)isVideo resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(playVideo:(NSString *)path)
RCT_EXTERN_METHOD(videoStill:(NSString *)src resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(clearForLock)
RCT_EXTERN_METHOD(isCovered:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(haptic)
RCT_EXTERN_METHOD(copyExpiring:(NSString *)text seconds:(nonnull NSNumber *)seconds)

@end

// MediaFiles.swift: sealed photos, videos and voice messages on this phone.
@interface RCT_EXTERN_MODULE(MediaFiles, NSObject)
RCT_EXTERN_METHOD(take:(NSString *)from to:(NSString *)to resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(size:(NSString *)path resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(read:(NSString *)path offset:(nonnull NSNumber *)offset length:(nonnull NSNumber *)length resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(join:(NSDictionary *)what resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(sealOld:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(tidy)
RCT_EXTERN_METHOD(playVoice:(NSDictionary *)source resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(stopVoice)
@end

// MediaStore.swift: parts of big photos and videos, encrypted, to and from the relay.
@interface RCT_EXTERN_MODULE(MediaStore, NSObject)
RCT_EXTERN_METHOD(sendBig:(NSDictionary *)part resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(putPart:(NSDictionary *)part resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(getPart:(NSDictionary *)part resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(isWifi:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(whenWifi:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(whenMoved:(nonnull NSNumber *)no resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
@end

// SecureStore lives in CallKitModule.swift (Keychain storage key + bundle hash).
@interface RCT_EXTERN_MODULE(SecureStore, NSObject)
RCT_EXTERN__BLOCKING_SYNCHRONOUS_METHOD(bundleHash)
RCT_EXTERN__BLOCKING_SYNCHRONOUS_METHOD(sha512Rounds:(NSString *)first key:(NSString *)key rounds:(NSString *)rounds)
RCT_EXTERN_METHOD(setCallerDirectory:(NSString *)json)
@end
