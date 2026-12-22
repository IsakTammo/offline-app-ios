//  ScreenCaptureModule.m — RN bridge for ScreenCaptureModule.swift
#import <React/RCTBridgeModule.h>
#import <React/RCTEventEmitter.h>

@interface RCT_EXTERN_MODULE(ScreenCaptureModule, RCTEventEmitter)

RCT_EXTERN_METHOD(isScreenRecording:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)

@end
