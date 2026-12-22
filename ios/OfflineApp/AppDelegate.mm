#import "AppDelegate.h"

#import <React/RCTBundleURLProvider.h>
#import <React/RCTLinkingManager.h>
#import <UserNotifications/UserNotifications.h>
#import <objc/message.h>

// The native call core (CallManager.swift) is reached through the ObjC runtime
// instead of the generated "OfflineApp-Swift.h" header, so this ObjC++ file
// doesn't depend on Swift-header/module settings.
static id OfflineCallManager(void) {
  Class cls = NSClassFromString(@"CallManager");
  SEL sel = NSSelectorFromString(@"shared");
  if (!cls || ![cls respondsToSelector:sel]) return nil;
  return ((id (*)(id, SEL))objc_msgSend)(cls, sel);
}

// ── Screenshot / screen-recording shield ────────────────────────────────────
// iOS leaves the contents of a secure text field's canvas out of screenshots,
// screen recordings and AirPlay mirroring. The whole React Native view is
// hosted inside such a canvas, with an "Offline" placeholder behind it: on
// screen you see the app, in a capture you only see the placeholder (black,
// logo + text). Screenshot detection (ScreenCaptureModule) keeps working, so
// the "took a screenshot" notice is still sent.
static UITextField *gOfflineSecureField = nil;

static UIView *OfflineSecureCanvas(void)
{
  gOfflineSecureField = [UITextField new];
  gOfflineSecureField.secureTextEntry = YES;
  [gOfflineSecureField layoutIfNeeded];
  UIView *canvas = gOfflineSecureField.subviews.firstObject;
  if (!canvas) return nil;
  for (UIView *v in [canvas.subviews copy]) [v removeFromSuperview];
  [canvas removeFromSuperview];
  canvas.userInteractionEnabled = YES;
  canvas.backgroundColor = UIColor.clearColor;
  return canvas;
}

static UIFont *OfflineMono(CGFloat size, BOOL bold)
{
  UIFont *f = [UIFont fontWithName:(bold ? @"JetBrainsMono-Bold" : @"JetBrainsMono-Regular") size:size];
  return f ?: [UIFont monospacedSystemFontOfSize:size weight:(bold ? UIFontWeightBold : UIFontWeightRegular)];
}

static UIView *OfflineShieldPlaceholder(CGRect frame)
{
  UIView *ph = [[UIView alloc] initWithFrame:frame];
  ph.backgroundColor = UIColor.blackColor;
  ph.autoresizingMask = UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleHeight;

  UIStackView *stack = [UIStackView new];
  stack.axis = UILayoutConstraintAxisVertical;
  stack.alignment = UIStackViewAlignmentCenter;
  stack.spacing = 14;
  stack.translatesAutoresizingMaskIntoConstraints = NO;

  UIImageView *logo = [[UIImageView alloc] initWithImage:[UIImage imageNamed:@"LaunchLogo"]];
  logo.contentMode = UIViewContentModeScaleAspectFit;
  [logo.widthAnchor constraintEqualToConstant:84].active = YES;
  [logo.heightAnchor constraintEqualToConstant:84].active = YES;
  [stack addArrangedSubview:logo];

  UILabel *title = [UILabel new];
  title.text = @"Offline";
  title.textColor = [UIColor colorWithRed:0.18 green:0.80 blue:0.30 alpha:1.0];
  title.font = OfflineMono(26, YES);
  [stack addArrangedSubview:title];

  UILabel *sub = [UILabel new];
  sub.text = @"Screenshots and screen recordings\nare blocked to protect this chat";
  sub.numberOfLines = 0;
  sub.textAlignment = NSTextAlignmentCenter;
  sub.textColor = [UIColor colorWithRed:0.48 green:0.54 blue:0.49 alpha:1.0];
  sub.font = OfflineMono(13, NO);
  [stack addArrangedSubview:sub];

  [ph addSubview:stack];
  [NSLayoutConstraint activateConstraints:@[
    [stack.centerXAnchor constraintEqualToAnchor:ph.centerXAnchor],
    [stack.centerYAnchor constraintEqualToAnchor:ph.centerYAnchor],
    [stack.leadingAnchor constraintGreaterThanOrEqualToAnchor:ph.leadingAnchor constant:24],
  ]];
  return ph;
}

@interface OfflineShieldViewController : UIViewController
@end

@implementation OfflineShieldViewController
- (UIStatusBarStyle)preferredStatusBarStyle { return UIStatusBarStyleLightContent; }
- (UIViewController *)childViewControllerForStatusBarStyle { return self.childViewControllers.firstObject; }
- (UIViewController *)childViewControllerForStatusBarHidden { return self.childViewControllers.firstObject; }
- (UIInterfaceOrientationMask)supportedInterfaceOrientations
{
  UIViewController *c = self.childViewControllers.firstObject;
  return c ? c.supportedInterfaceOrientations : UIInterfaceOrientationMaskPortrait;
}
@end

@implementation AppDelegate

- (void)offlineInstallCaptureShield
{
  UIViewController *rnVC = self.window.rootViewController;
  if (!rnVC || !rnVC.view) return;
  UIView *canvas = OfflineSecureCanvas();
  if (!canvas) return; // unknown iOS internals: run unshielded rather than break

  OfflineShieldViewController *shield = [OfflineShieldViewController new];
  UIView *host = [[UIView alloc] initWithFrame:self.window.bounds];
  host.backgroundColor = UIColor.blackColor;
  shield.view = host;
  [host addSubview:OfflineShieldPlaceholder(host.bounds)];

  canvas.frame = host.bounds;
  canvas.autoresizingMask = UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleHeight;
  [host addSubview:canvas];

  self.window.rootViewController = shield;
  [shield addChildViewController:rnVC];
  rnVC.view.frame = canvas.bounds;
  rnVC.view.autoresizingMask = UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleHeight;
  [canvas addSubview:rnVC.view];
  [rnVC didMoveToParentViewController:shield];
}

- (BOOL)application:(UIApplication *)application didFinishLaunchingWithOptions:(NSDictionary *)launchOptions
{
  self.moduleName = @"OfflineApp";
  // You can add your custom initial props in the dictionary below.
  // They will be passed down to the ViewController used by React Native.
  self.initialProps = @{};

  // Keep the camera running in the background during a video call (iOS 16+
  // VoIP apps). Set through the runtime so the build doesn't depend on the
  // react-native-webrtc header path.
  Class rtcOpts = NSClassFromString(@"WebRTCModuleOptions");
  if (rtcOpts && [rtcOpts respondsToSelector:@selector(sharedInstance)]) {
    id shared = ((id (*)(id, SEL))objc_msgSend)(rtcOpts, @selector(sharedInstance));
    @try { [shared setValue:@YES forKey:@"enableMultitaskingCameraAccess"]; } @catch (__unused NSException *e) {}
    // Quantum-safe key exchange (X25519 + ML-KEM-768) for call audio and video.
    // The second one is the library's own default, which this replaces.
    @try {
      [shared setValue:@{ @"WebRTC-EnableDtlsPqc" : @"Enabled", @"WebRTC-Network-UseNWPathMonitor" : @"Enabled" }
                forKey:@"fieldTrials"];
    } @catch (__unused NSException *e) {}
  }

  BOOL ok = [super application:application didFinishLaunchingWithOptions:launchOptions];

  [self offlineInstallCaptureShield];

  // Create the PushKit registry + CallKit provider NOW (not when JS loads), so
  // a VoIP push that woke the app is reported to CallKit immediately.
  id cm = OfflineCallManager();
  SEL setup = NSSelectorFromString(@"setupAtLaunch");
  if (cm && [cm respondsToSelector:setup]) {
    ((void (*)(id, SEL))objc_msgSend)(cm, setup);
  }

  return ok;
}

// Links to a person: https://offlineapp.org/app#<id> and offline://app#<id>.
// JS opens the chat (App.jsx).
- (BOOL)application:(UIApplication *)application
            openURL:(NSURL *)url
            options:(NSDictionary<UIApplicationOpenURLOptionsKey, id> *)options
{
  return [RCTLinkingManager application:application openURL:url options:options];
}

- (BOOL)application:(UIApplication *)application
    continueUserActivity:(NSUserActivity *)userActivity
      restorationHandler:(void (^)(NSArray<id<UIUserActivityRestoring>> *_Nullable))restorationHandler
{
  return [RCTLinkingManager application:application
                   continueUserActivity:userActivity
                     restorationHandler:restorationHandler];
}

- (void)application:(UIApplication *)application didRegisterForRemoteNotificationsWithDeviceToken:(NSData *)deviceToken
{
  id cm = OfflineCallManager();
  SEL sel = NSSelectorFromString(@"setAlertTokenData:");
  if (cm && [cm respondsToSelector:sel]) {
    ((void (*)(id, SEL, NSData *))objc_msgSend)(cm, sel, deviceToken);
  }
}

- (void)application:(UIApplication *)application didFailToRegisterForRemoteNotificationsWithError:(NSError *)error
{
  NSLog(@"[push] APNs registration failed: %@", error);
}

- (NSURL *)sourceURLForBridge:(RCTBridge *)bridge
{
  return [self bundleURL];
}

- (NSURL *)bundleURL
{
#if DEBUG
  return [[RCTBundleURLProvider sharedSettings] jsBundleURLForBundleRoot:@"index"];
#else
  return [[NSBundle mainBundle] URLForResource:@"main" withExtension:@"jsbundle"];
#endif
}

@end
