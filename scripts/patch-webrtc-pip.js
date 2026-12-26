// Small fixes to react-native-webrtc on iOS, applied after every npm install
// (package.json "postinstall"): picture-in-picture (1-6), the cipher for
// call audio and video (7) and calls that go on over another network (8).
//
// Coming back to the app from the floating video window showed the other
// person's video zoomed in for about a second:
//  1. the library waited 0.5 s after the app came back before closing the
//     floating window, and
//  2. it never told iOS that the app was ready to take the video back
//     (restoreUserInterface... completion handler), so iOS waited for its own
//     timeout, showing the enlarged floating layer in the meantime.
// Both are fixed here. Safe to run more than once.
const fs = require('fs');
const path = require('path');

const file = path.join(__dirname, '..', 'node_modules', 'react-native-webrtc', 'ios', 'RCTWebRTC', 'PIPController.m');
if (!fs.existsSync(file)) {
  console.log('[patch-webrtc-pip] PIPController.m not found, skipped');
  process.exit(0);
}
let src = fs.readFileSync(file, 'utf8');
let changed = false;

const delayOld = 'dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 0.5 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{\n            [self.pipController stopPictureInPicture];\n        });';
const delayNew = 'dispatch_async(dispatch_get_main_queue(), ^{\n            [self.pipController stopPictureInPicture];\n        });';
if (src.includes(delayOld)) { src = src.replace(delayOld, delayNew); changed = true; }

const restoreSig = 'restoreUserInterfaceForPictureInPictureStopWithCompletionHandler:(void (^)(BOOL restored))completionHandler {';
const marker = 'completionHandler(YES); // offline-patch';
const idx = src.indexOf(restoreSig);
if (idx >= 0 && !src.includes(marker)) {
  const at = idx + restoreSig.length;
  src = src.slice(0, at) + '\n    ' + marker + src.slice(at);
  changed = true;
}

if (changed) {
  fs.writeFileSync(file, src);
  console.log('[patch-webrtc-pip] applied');
} else {
  console.log('[patch-webrtc-pip] already applied or not needed');
}

// 3. Coming back to the app, iOS grew the floating window to the size of the
//    video view, which is the whole screen on the call screen: the other
//    person's video covered the buttons and your own picture for about half
//    a second. iOS takes that size from the "source view". It is now a clear
//    view on top of the video: as big as the video while you are in the app
//    (leaving looks as before), and a small spot in the middle of it while
//    the window floats, so the window shrinks away and the call screen is
//    seen at once.
const SPOT = 'offline-patch: way back';
let p = fs.readFileSync(file, 'utf8');
if (!p.includes(SPOT)) {
  const edits = [
    ['@property(nonnull, nonatomic, strong) UIView *fallbackView;\n',
      `@property(nonnull, nonatomic, strong) UIView *fallbackView;
// ${SPOT}
@property(nonnull, nonatomic, strong) UIView *spotView;
`],
    ['        _contentSource = [[AVPictureInPictureControllerContentSource alloc]\n            initWithActiveVideoCallSourceView:sourceView\n',
      `        _spotView = [[UIView alloc] initWithFrame:sourceView.bounds];
        _spotView.backgroundColor = UIColor.clearColor;
        _spotView.userInteractionEnabled = NO;
        [sourceView addSubview:_spotView];
        [self placeSpot:NO];

        _contentSource = [[AVPictureInPictureControllerContentSource alloc]
            initWithActiveVideoCallSourceView:_spotView
`],
    ['- (void)addToCallViewController:(UIView *)view {',
      `// Where the floating window starts from (all of the video) and where it goes
// back to (a small spot in the middle of it).
- (void)placeSpot:(BOOL)floating {
    CGRect video = self.sourceView.bounds;
    CGSize spot = CGSizeMake(9, 16);
    if (floating && video.size.width > spot.width && video.size.height > spot.height) {
        _spotView.autoresizingMask = UIViewAutoresizingFlexibleLeftMargin | UIViewAutoresizingFlexibleRightMargin |
                                     UIViewAutoresizingFlexibleTopMargin | UIViewAutoresizingFlexibleBottomMargin;
        _spotView.frame = CGRectMake(CGRectGetMidX(video) - spot.width / 2,
                                     CGRectGetMidY(video) - spot.height / 2,
                                     spot.width,
                                     spot.height);
    } else {
        _spotView.autoresizingMask = UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleHeight;
        _spotView.frame = video;
    }
}

- (void)addToCallViewController:(UIView *)view {`],
    ['- (void)dealloc {\n', '- (void)dealloc {\n    [_spotView removeFromSuperview];\n'],
    ['- (void)pictureInPictureControllerDidStartPictureInPicture:(AVPictureInPictureController *)pictureInPictureController {\n',
      '- (void)pictureInPictureControllerDidStartPictureInPicture:(AVPictureInPictureController *)pictureInPictureController {\n    [self placeSpot:YES];\n'],
    ['- (void)pictureInPictureControllerDidStopPictureInPicture:(AVPictureInPictureController *)pictureInPictureController {\n',
      '- (void)pictureInPictureControllerDidStopPictureInPicture:(AVPictureInPictureController *)pictureInPictureController {\n    [self placeSpot:NO];\n'],
  ];
  if (edits.every(([from]) => p.split(from).length === 2)) {
    for (const [from, to] of edits) p = p.replace(from, () => to);
    fs.writeFileSync(file, p);
    console.log('[patch-webrtc-pip] way back applied');
  } else {
    console.log('[patch-webrtc-pip] PIPController.m has changed, way back skipped');
  }
}

// 4. Coming back from the floating window also showed the video crooked for about a
//    second. A phone camera frame arrives lying on its side; the library
//    turned and scaled the whole layer to make up for that, for the size the
//    window had at that moment. While iOS grew the window back into the app
//    the size no longer matched. Now the picture itself is turned upright
//    before it is shown and the layer is left alone, so it fits at any size.
const viewFile = path.join(__dirname, '..', 'node_modules', 'react-native-webrtc', 'ios', 'RCTWebRTC', 'SampleBufferVideoCallView.m');
const UPRIGHT = 'offline-patch: upright picture';
let v = fs.existsSync(viewFile) ? fs.readFileSync(viewFile, 'utf8') : '';
if (v && !v.includes(UPRIGHT)) {
  const edits = [
    ['@property(nonatomic, assign) NSInteger currentRotation;\n',
      `@property(nonatomic, assign) NSInteger currentRotation;
// ${UPRIGHT}
@property(nonatomic, assign) CVPixelBufferPoolRef uprightPool;
@property(nonatomic, assign) size_t uprightWidth;
@property(nonatomic, assign) size_t uprightHeight;
@property(nonatomic, assign) OSType uprightFormat;
`],
    ['- (void)recalculateScale:(RTCVideoRotation)rotation {',
      `// Fill the window like the call screen does. A picture that is wider than
// tall is shown whole.
- (void)fitFrame:(RTCVideoFrame *)frame {
    BOOL sideways = frame.rotation == RTCVideoRotation_90 || frame.rotation == RTCVideoRotation_270;
    BOOL tall = sideways ? frame.width > frame.height : frame.height > frame.width;
    AVLayerVideoGravity gravity = tall ? AVLayerVideoGravityResizeAspectFill : AVLayerVideoGravityResizeAspect;
    if (![self.sampleBufferLayer.videoGravity isEqualToString:gravity]) {
        self.sampleBufferLayer.videoGravity = gravity;
    }
}

static uint8_t OfflineTurn(RTCVideoRotation rotation) {
    if (rotation == RTCVideoRotation_90) {
        return kRotate90DegreesClockwise;
    }
    return rotation == RTCVideoRotation_270 ? kRotate270DegreesClockwise : kRotate180DegreesClockwise;
}

// A decoded frame (two planes: brightness and colour), turned upright.
// NULL if it is in another format. The caller releases it.
- (CVPixelBufferRef)uprightCopyOf:(CVPixelBufferRef)source rotation:(RTCVideoRotation)rotation {
    OSType format = CVPixelBufferGetPixelFormatType(source);
    if (format != kCVPixelFormatType_420YpCbCr8BiPlanarFullRange &&
        format != kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange) {
        return NULL;
    }
    BOOL sideways = rotation == RTCVideoRotation_90 || rotation == RTCVideoRotation_270;
    size_t width = sideways ? CVPixelBufferGetHeight(source) : CVPixelBufferGetWidth(source);
    size_t height = sideways ? CVPixelBufferGetWidth(source) : CVPixelBufferGetHeight(source);

    if (_uprightPool == NULL || _uprightWidth != width || _uprightHeight != height || _uprightFormat != format) {
        if (_uprightPool != NULL) {
            CVPixelBufferPoolRelease(_uprightPool);
            _uprightPool = NULL;
        }
        NSDictionary *attributes = @{
            (id)kCVPixelBufferPixelFormatTypeKey : @(format),
            (id)kCVPixelBufferWidthKey : @(width),
            (id)kCVPixelBufferHeightKey : @(height),
            (id)kCVPixelBufferIOSurfacePropertiesKey : @{}
        };
        CVPixelBufferPoolRef pool = NULL;
        if (CVPixelBufferPoolCreate(kCFAllocatorDefault, NULL, (__bridge CFDictionaryRef)attributes, &pool) !=
            kCVReturnSuccess) {
            return NULL;
        }
        _uprightPool = pool;
        _uprightWidth = width;
        _uprightHeight = height;
        _uprightFormat = format;
    }

    CVPixelBufferRef upright = NULL;
    if (CVPixelBufferPoolCreatePixelBuffer(kCFAllocatorDefault, _uprightPool, &upright) != kCVReturnSuccess) {
        return NULL;
    }

    CVPixelBufferLockBaseAddress(source, kCVPixelBufferLock_ReadOnly);
    CVPixelBufferLockBaseAddress(upright, 0);
    vImage_Buffer from[2];
    vImage_Buffer to[2];
    for (size_t plane = 0; plane < 2; plane++) {
        from[plane].data = CVPixelBufferGetBaseAddressOfPlane(source, plane);
        from[plane].width = CVPixelBufferGetWidthOfPlane(source, plane);
        from[plane].height = CVPixelBufferGetHeightOfPlane(source, plane);
        from[plane].rowBytes = CVPixelBufferGetBytesPerRowOfPlane(source, plane);
        to[plane].data = CVPixelBufferGetBaseAddressOfPlane(upright, plane);
        to[plane].width = CVPixelBufferGetWidthOfPlane(upright, plane);
        to[plane].height = CVPixelBufferGetHeightOfPlane(upright, plane);
        to[plane].rowBytes = CVPixelBufferGetBytesPerRowOfPlane(upright, plane);
    }
    uint8_t turn = OfflineTurn(rotation);
    vImage_Error error = vImageRotate90_Planar8(&from[0], &to[0], turn, 0, kvImageNoFlags);
    if (error == kvImageNoError) {
        // The two colour values of a pixel lie next to each other: move them as one.
        error = vImageRotate90_Planar16U(&from[1], &to[1], turn, 0, kvImageNoFlags);
    }
    CVPixelBufferUnlockBaseAddress(upright, 0);
    CVPixelBufferUnlockBaseAddress(source, kCVPixelBufferLock_ReadOnly);

    if (error != kvImageNoError) {
        CVPixelBufferRelease(upright);
        return NULL;
    }
    // Same colours; the shape notes are for the picture lying down.
    CVBufferPropagateAttachments(source, upright);
    CVBufferRemoveAttachment(upright, kCVImageBufferCleanApertureKey);
    CVBufferRemoveAttachment(upright, kCVImageBufferPixelAspectRatioKey);
    CVBufferRemoveAttachment(upright, kCVImageBufferDisplayDimensionsKey);
    return upright;
}

- (RTCI420Buffer *)uprightI420:(id<RTCI420Buffer>)source rotation:(RTCVideoRotation)rotation {
    if (rotation == RTCVideoRotation_0) {
        return (RTCI420Buffer *)source;
    }
    BOOL sideways = rotation == RTCVideoRotation_90 || rotation == RTCVideoRotation_270;
    RTCMutableI420Buffer *upright =
        [[RTCMutableI420Buffer alloc] initWithWidth:sideways ? source.height : source.width
                                             height:sideways ? source.width : source.height];
    const uint8_t *fromData[3] = {source.dataY, source.dataU, source.dataV};
    int fromStride[3] = {source.strideY, source.strideU, source.strideV};
    uint8_t *toData[3] = {upright.mutableDataY, upright.mutableDataU, upright.mutableDataV};
    int toStride[3] = {upright.strideY, upright.strideU, upright.strideV};
    for (int plane = 0; plane < 3; plane++) {
        vImage_Buffer from = {.data = (void *)fromData[plane],
                              .height = (vImagePixelCount)(plane ? source.chromaHeight : source.height),
                              .width = (vImagePixelCount)(plane ? source.chromaWidth : source.width),
                              .rowBytes = (size_t)fromStride[plane]};
        vImage_Buffer to = {.data = toData[plane],
                            .height = (vImagePixelCount)(plane ? upright.chromaHeight : upright.height),
                            .width = (vImagePixelCount)(plane ? upright.chromaWidth : upright.width),
                            .rowBytes = (size_t)toStride[plane]};
        vImageRotate90_Planar8(&from, &to, OfflineTurn(rotation), 0, kvImageNoFlags);
    }
    return upright;
}

- (void)recalculateScale:(RTCVideoRotation)rotation {`],
    ['        [self recalculateScale:frame.rotation];\n', '        [self fitFrame:frame];\n'],
    ['        if (!self.renderer.readyForMoreMediaData) {\n            return;',
      '        if (!self.renderer.readyForMoreMediaData) {\n            CFRelease(sampleBuffer);\n            return;'],
    [`        CVPixelBufferRetain(pixelBuffer);
        return [((RTCCVPixelBuffer *)videoFrame.buffer) pixelBuffer];
    } else {
        return [self pixelBufferFromI420:[videoFrame.buffer toI420]];
    }`,
    `        if (videoFrame.rotation == RTCVideoRotation_0) {
            CVPixelBufferRetain(pixelBuffer);
            return pixelBuffer;
        }
        CVPixelBufferRef upright = [self uprightCopyOf:pixelBuffer rotation:videoFrame.rotation];
        if (upright) {
            return upright;
        }
    }
    return [self pixelBufferFromI420:[self uprightI420:[videoFrame.buffer toI420] rotation:videoFrame.rotation]];`],
    ['- (void)dealloc {\n    [_i420Converter unprepareForAccelerateConversion];',
      '- (void)dealloc {\n    if (_uprightPool != NULL) {\n        CVPixelBufferPoolRelease(_uprightPool);\n    }\n    [_i420Converter unprepareForAccelerateConversion];'],
  ];
  // All or nothing: half of it would show the video lying on its side.
  if (edits.every(([from]) => v.split(from).length === 2)) {
    for (const [from, to] of edits) v = v.replace(from, () => to);
    fs.writeFileSync(viewFile, v);
    console.log('[patch-webrtc-pip] upright picture applied');
  } else {
    console.log('[patch-webrtc-pip] SampleBufferVideoCallView.m has changed, upright picture skipped');
  }
}

// 5. Back in the app by swiping or from the icon, the floating window could
//    stay on top of the call, so the same person was seen twice. Only a tap
//    on the window makes iOS close it by itself; otherwise the app has to ask,
//    and iOS can ignore that while the app is still on its way in. Telegram
//    asks several times for the same reason. Now the app asks until iOS says
//    that the window is closing.
const CLOSE = 'offline-patch: close the window';
let c = fs.readFileSync(file, 'utf8');
if (!c.includes(CLOSE)) {
  const edits = [
    ['@property(nonnull, nonatomic, strong) UIView *spotView;\n',
      `@property(nonnull, nonatomic, strong) UIView *spotView;
// ${CLOSE}
// YES from when the window opens until iOS says that it is closing.
@property(nonatomic, assign) BOOL floating;
`],
    ['                                                     name:UIApplicationWillEnterForegroundNotification\n                                                   object:nil];\n',
      `                                                     name:UIApplicationWillEnterForegroundNotification
                                                   object:nil];
        [[NSNotificationCenter defaultCenter] addObserver:self
                                                 selector:@selector(applicationDidBecomeActive:)
                                                     name:UIApplicationDidBecomeActiveNotification
                                                   object:nil];
`],
    ['// Where the floating window starts from (all of the video) and where it goes\n',
      `- (void)applicationDidBecomeActive:(NSNotification *)notification {
    [self closeWindow:20];
}

// Only while the app is in use: a person who leaves again keeps the window.
// A window that said it is closing gets about a second for that.
- (void)closeWindow:(NSInteger)tries {
    if (!_stopAutomatically || tries <= 0 || !(_floating || _pipController.isPictureInPictureActive) ||
        UIApplication.sharedApplication.applicationState != UIApplicationStateActive) {
        return;
    }
    if (_floating || tries % 7 == 0) {
        [_pipController stopPictureInPicture];
    }
    __weak PIPController *weakSelf = self;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(0.15 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
        [weakSelf closeWindow:tries - 1];
    });
}

// Where the floating window starts from (all of the video) and where it goes
`],
    ['- (void)pictureInPictureControllerWillStartPictureInPicture:(AVPictureInPictureController *)pictureInPictureController {\n',
      '- (void)pictureInPictureControllerWillStartPictureInPicture:(AVPictureInPictureController *)pictureInPictureController {\n    self.floating = YES;\n'],
    ['    [self placeSpot:YES];\n',
      '    [self placeSpot:YES];\n    self.floating = YES;\n    [self closeWindow:20]; // the window was still opening when the person came back\n'],
    ['    failedToStartPictureInPictureWithError:(NSError *)error {\n',
      '    failedToStartPictureInPictureWithError:(NSError *)error {\n    self.floating = NO;\n'],
    ['- (void)pictureInPictureControllerWillStopPictureInPicture:(AVPictureInPictureController *)pictureInPictureController {\n',
      '- (void)pictureInPictureControllerWillStopPictureInPicture:(AVPictureInPictureController *)pictureInPictureController {\n    self.floating = NO;\n'],
    ['    [self placeSpot:NO];\n    NSLog', '    self.floating = NO;\n    [self placeSpot:NO];\n    NSLog'],
  ];
  if (edits.every(([from]) => c.split(from).length === 2)) {
    for (const [from, to] of edits) c = c.replace(from, () => to);
    fs.writeFileSync(file, c);
    console.log('[patch-webrtc-pip] close the window applied');
  } else {
    console.log('[patch-webrtc-pip] PIPController.m has changed, close the window skipped');
  }
}

// 6. In a group call the floating window has a video view of its own, behind
//    the tile of the one who talks (GroupCallScreen). With windowOnly that
//    view draws nothing in the app, so it can never be seen as one more video.
const managerFile = path.join(__dirname, '..', 'node_modules', 'react-native-webrtc', 'ios', 'RCTWebRTC', 'RTCVideoViewManager.m');
const ONLY = 'offline-patch: window only';
let w = fs.existsSync(managerFile) ? fs.readFileSync(managerFile, 'utf8') : '';
if (w && !w.includes(ONLY)) {
  const from = '    _pipController.startAutomatically = startAutomatically;\n';
  if (w.split(from).length === 2) {
    w = w.replace(from, () => `    self.videoView.hidden = [pipOptions[@"windowOnly"] boolValue]; // ${ONLY}\n${from}`);
    fs.writeFileSync(managerFile, w);
    console.log('[patch-webrtc-pip] window only applied');
  } else {
    console.log('[patch-webrtc-pip] RTCVideoViewManager.m has changed, window only skipped');
  }
}

// 7. Calls: AES-256-GCM for audio and video, as Signal uses. The library
//    offers it but puts AES-128 first. This one must not be skipped silently.
const optFile = path.join(__dirname, '..', 'node_modules', 'react-native-webrtc', 'ios', 'RCTWebRTC', 'RCTConvert+WebRTC.m');
const o = fs.existsSync(optFile) ? fs.readFileSync(optFile, 'utf8') : '';
if (o.includes('srtpPreferGcmCryptoSuites:NO')) {
  fs.writeFileSync(optFile, o.replace('srtpPreferGcmCryptoSuites:NO', 'srtpPreferGcmCryptoSuites:YES'));
  console.log('[patch-webrtc-pip] AES-256-GCM first');
} else if (!o.includes('srtpPreferGcmCryptoSuites:YES')) {
  console.error('[patch-webrtc-pip] could not set AES-256-GCM for calls: react-native-webrtc has changed');
  process.exit(1);
}

// 8. Calls: from Wi-Fi to mobile or back in the middle of one. Without this the
//    routes are only looked for once, at the start.
const GATHER = 'config.continualGatheringPolicy = RTCContinualGatheringPolicyGatherContinually;';
const r = fs.readFileSync(optFile, 'utf8');
if (!r.includes(GATHER)) {
  const from = '    config.enableImplicitRollback = YES;\n';
  if (r.split(from).length !== 2) {
    console.error('[patch-webrtc-pip] could not turn on new routes during calls: react-native-webrtc has changed');
    process.exit(1);
  }
  fs.writeFileSync(optFile, r.replace(from, () => from + '\n    // offline-patch: new routes when the network changes\n    ' + GATHER + '\n'));
  console.log('[patch-webrtc-pip] new routes during calls');
}
