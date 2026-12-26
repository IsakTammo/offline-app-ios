//  Vault.m: the key room (Vault.swift) for JavaScript
#import <React/RCTBridgeModule.h>

@interface RCT_EXTERN_MODULE(Vault, NSObject)
RCT_EXTERN__BLOCKING_SYNCHRONOUS_METHOD(call:(NSString *)op args:(NSString *)args)
RCT_EXTERN__BLOCKING_SYNCHRONOUS_METHOD(storageId)
RCT_EXTERN__BLOCKING_SYNCHRONOUS_METHOD(hasOldStorageKey)
RCT_EXTERN__BLOCKING_SYNCHRONOUS_METHOD(dropStorage:(NSString *)name)
RCT_EXTERN__BLOCKING_SYNCHRONOUS_METHOD(forgetOldStorageKey)
@end
