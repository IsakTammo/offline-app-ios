//  NearbyModule.m: RN bridge for NearbyModule.swift
#import <React/RCTBridgeModule.h>
#import <React/RCTEventEmitter.h>

@interface RCT_EXTERN_MODULE(NearbyModule, RCTEventEmitter)

RCT_EXTERN_METHOD(start)
RCT_EXTERN_METHOD(stop:(BOOL)forget)
RCT_EXTERN_METHOD(send:(NSString *)packet to:(NSString *)phone)

@end
