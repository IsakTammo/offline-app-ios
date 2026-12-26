//  SealedPictures.m: shows photos that lie sealed on the disk
//
//  <Image source={{ uri: 'offline-sealed:///name.jpg' }}> comes here. The
//  picture is opened in memory (MediaFiles.swift) and handed to React Native,
//  without a copy on the disk.
#import <Foundation/Foundation.h>
#import <React/RCTBridgeModule.h>
#import <React/RCTURLRequestDelegate.h>
#import <React/RCTURLRequestHandler.h>
#import <objc/message.h>

@interface SealedPictures : NSObject <RCTURLRequestHandler>
@end

@implementation SealedPictures {
  NSOperationQueue *_queue;
}

RCT_EXPORT_MODULE()

+ (BOOL)requiresMainQueueSetup { return NO; }

- (instancetype)init
{
  if (self = [super init]) {
    _queue = [NSOperationQueue new];
    _queue.maxConcurrentOperationCount = 2;
    _queue.qualityOfService = NSQualityOfServiceUserInitiated;
  }
  return self;
}

- (BOOL)canHandleRequest:(NSURLRequest *)request
{
  return [request.URL.scheme isEqualToString:@"offline-sealed"];
}

static NSData *OfflinePicture(NSString *name)
{
  Class files = NSClassFromString(@"MediaFiles");
  SEL ask = NSSelectorFromString(@"picture:");
  if (!name || ![files respondsToSelector:ask]) return nil;
  return ((NSData *(*)(id, SEL, NSString *))objc_msgSend)(files, ask, name);
}

- (id)sendRequest:(NSURLRequest *)request withDelegate:(id<RCTURLRequestDelegate>)delegate
{
  NSURL *url = request.URL;
  NSBlockOperation *op = [NSBlockOperation new];
  __weak NSBlockOperation *weakOp = op;
  [op addExecutionBlock:^{
    NSBlockOperation *me = weakOp;
    if (!me || me.isCancelled) return;
    NSData *data = OfflinePicture(url.lastPathComponent);
    if (!data) {
      [delegate URLRequest:me didCompleteWithError:[NSError errorWithDomain:NSURLErrorDomain code:NSURLErrorFileDoesNotExist userInfo:nil]];
      return;
    }
    NSDictionary *kinds = @{ @"png" : @"image/png", @"gif" : @"image/gif", @"heic" : @"image/heic" };
    [delegate URLRequest:me didReceiveResponse:[[NSURLResponse alloc] initWithURL:url
                                                                         MIMEType:kinds[url.pathExtension] ?: @"image/jpeg"
                                                            expectedContentLength:(NSInteger)data.length
                                                                 textEncodingName:nil]];
    [delegate URLRequest:me didReceiveData:data];
    [delegate URLRequest:me didCompleteWithError:nil];
  }];
  [_queue addOperation:op];
  return op;
}

- (void)cancelRequest:(id)requestToken
{
  [(NSOperation *)requestToken cancel];
}

@end
