// LOOM optional Live Activity React Native bridge (Objective-C export).
//
// Exposes the Swift `LoomLiveBridge` as `NativeModules.LoomLive` with three promise
// methods: start(active, pending, verifiedAt), update(active, pending, verifiedAt),
// stop(). Original LOOM implementation; no third-party source was copied. Only the
// app target compiles this file, and only when LOOM_APP_INTENTS=1 and
// LOOM_LIVE_ACTIVITY=1.

#import <React/RCTBridgeModule.h>

@interface RCT_EXTERN_REMAP_MODULE(LoomLive, LoomLiveBridge, NSObject)

RCT_EXTERN_METHOD(start:(double)active
                  pending:(double)pending
                  verifiedAt:(double)verifiedAt
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(update:(double)active
                  pending:(double)pending
                  verifiedAt:(double)verifiedAt
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(stop:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

@end
