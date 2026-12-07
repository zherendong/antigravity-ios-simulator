// sim-ax: reads what is on a booted iOS Simulator's screen for the agent: the accessibility element tree of the
// app in front, and screenshots.
//
// macOS's private AccessibilityPlatformTranslation framework (AXPTranslator, checked against Xcode 27) turns
// the simulator's iOS accessibility elements into macOS accessibility objects. It asks for each attribute
// through a bridge delegate; this helper answers by passing the request to the simulator with CoreSimulator's
// SimDevice -sendAccessibilityRequestAsync:completionQueue:completionHandler:. Frames come back in the app's
// upright screen points, the same space as taps.
//
// The helper keeps running so the translator stays warm: the first tree takes under a second, later ones tens
// of milliseconds for a typical screen.
//
// The tree holds the elements VoiceOver reaches, directly under the application element. An app that started
// while the simulator's application accessibility setting was off answers with an empty, zero-sized application
// element until the setting is turned on (sim-input does that).
//
// Usage: sim-ax --udid <UDID> [--developer-dir <dir>]
//        sim-ax --device-types [--developer-dir <dir>]
//
// With --device-types it prints one line, {"deviceTypes":[{"identifier","name","family","width","height","scale"}]},
// with each simulator model's main screen in points as CoreSimulator defines it (family is "iPhone", "iPad", ...),
// and exits.
//
// stdout: one JSON object per line.
//   First {"ready":true}, or {"ready":false,"error":"..."} followed by exit code 1.
//   Then one reply per request: {"id":N,"ok":true,"tree":NODE,"truncated":BOOL,"ms":N}
//                            or {"id":N,"ok":false,"error":"...","retry":BOOL}
//   retry marks a failure that usually passes within seconds (no app in front yet, as right after a boot, or the
//   simulator not answering in time).
//   NODE is {"type","label","identifier","value","enabled","frame":{"x","y","width","height"},"children":[NODE]};
//   type is the macOS role without its "AX" prefix (Button, StaticText, Application, ...), and absent text
//   fields are left out.
// stdin:  newline-separated requests, answered in order: "tree <id> [maxDepth]", or "shot <id> <degrees>" for a
//         JPEG of the main screen turned clockwise by degrees (0, 90, 180 or -90; the screen buffer keeps the
//         panel's portrait layout, so the caller turns it upright for the app), answered with
//         {"id":N,"ok":true,"image":BASE64,"mimeType":"image/jpeg","width":W,"height":H}. The helper exits when
//         stdin closes, so it never outlives its parent.

#import <AppKit/AppKit.h>
#import <CoreImage/CoreImage.h>
#import <ImageIO/ImageIO.h>
#import <IOSurface/IOSurface.h>
#import <objc/message.h>
#import <objc/runtime.h>
#include <dlfcn.h>
#include <math.h>
#include <signal.h>
#include <stdio.h>

#define MSG(ret, ...) ((ret(*)(__VA_ARGS__))objc_msgSend)

static const int kMaxNodes = 5000;
static const int kDefaultMaxDepth = 64;
static const int64_t kRequestTimeoutNs = 3 * NSEC_PER_SEC;

static id device;
static dispatch_queue_t requestQueue;
// Set when the simulator did not answer a request in time; the rest of that tree is skipped.
static BOOL requestTimedOut;

static void writeJson(NSDictionary *object) {
  NSError *error = nil;
  NSData *data = [NSJSONSerialization dataWithJSONObject:object options:0 error:&error];
  if (!data) {
    data = [NSJSONSerialization dataWithJSONObject:@{@"id": object[@"id"] ?: @0, @"ok": @NO,
                                                     @"error": [NSString stringWithFormat:@"Could not encode the reply: %@", error.localizedDescription]}
                                           options:0 error:nil];
  }
  fwrite(data.bytes, 1, data.length, stdout);
  fputc('\n', stdout);
  fflush(stdout);
}

@interface SimAccessibilityBridge : NSObject
@end

@implementation SimAccessibilityBridge
// The translator calls the returned block for every attribute it needs and waits for its answer.
- (id)accessibilityTranslationDelegateBridgeCallbackWithToken:(NSString *)token {
  return ^id(id request) {
    if (requestTimedOut) return nil;
    __block id response = nil;
    dispatch_semaphore_t done = dispatch_semaphore_create(0);
    MSG(void, id, SEL, id, dispatch_queue_t, id)(device, NSSelectorFromString(@"sendAccessibilityRequestAsync:completionQueue:completionHandler:"),
                                                 request, requestQueue, ^(id reply) {
                                                   response = reply;
                                                   dispatch_semaphore_signal(done);
                                                 });
    if (dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, kRequestTimeoutNs)) != 0) {
      requestTimedOut = YES;
      return nil;
    }
    return response;
  };
}
// Frames are already in the simulator's screen points.
- (CGRect)accessibilityTranslationConvertPlatformFrameToSystem:(CGRect)rect withToken:(NSString *)token {
  return rect;
}
- (id)accessibilityTranslationRootParentWithToken:(NSString *)token {
  return nil;
}
@end

static id attribute(id element, SEL selector) {
  return [element respondsToSelector:selector] ? MSG(id, id, SEL)(element, selector) : nil;
}

static NSString *textOf(id value) {
  if (!value || value == NSNull.null) return nil;
  NSString *text = nil;
  if ([value isKindOfClass:NSString.class]) text = value;
  else if ([value isKindOfClass:NSAttributedString.class]) text = [value string];
  else if ([value isKindOfClass:NSNumber.class]) text = [value stringValue];
  else text = [value description];
  return [text stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet].length > 0 ? text : nil;
}

static double finite(double value) {
  return isfinite(value) ? value : 0;
}

static NSString *typeOf(id element) {
  NSString *role = textOf(attribute(element, @selector(accessibilityRole)));
  if (!role) return @"Other";
  if ([role hasPrefix:@"AX"]) role = [role substringFromIndex:2];
  if (role.length == 0) return @"Other";
  return role;
}

static NSString *bridgeToken;

// Every element's translation must carry the bridge token, or the translator does not ask this helper for its
// attributes and children.
static void attachToken(id element) {
  id translation = attribute(element, NSSelectorFromString(@"translation"));
  if (translation) MSG(void, id, SEL, id)(translation, NSSelectorFromString(@"setBridgeDelegateToken:"), bridgeToken);
}

static NSDictionary *describe(id element, int depth, int maxDepth, int *count, BOOL *truncated) {
  (*count)++;
  attachToken(element);
  NSMutableDictionary *node = [NSMutableDictionary dictionary];
  node[@"type"] = typeOf(element);
  NSString *label = textOf(attribute(element, @selector(accessibilityLabel))) ?: textOf(attribute(element, @selector(accessibilityTitle)));
  NSString *identifier = textOf(attribute(element, @selector(accessibilityIdentifier)));
  NSString *value = textOf(attribute(element, @selector(accessibilityValue)));
  if (label) node[@"label"] = label;
  if (identifier) node[@"identifier"] = identifier;
  if (value) node[@"value"] = value;
  node[@"enabled"] = @([element respondsToSelector:@selector(isAccessibilityEnabled)] ? MSG(BOOL, id, SEL)(element, @selector(isAccessibilityEnabled)) : YES);
  NSRect frame = [element respondsToSelector:@selector(accessibilityFrame)] ? MSG(NSRect, id, SEL)(element, @selector(accessibilityFrame)) : NSZeroRect;
  node[@"frame"] = @{@"x": @(finite(frame.origin.x)), @"y": @(finite(frame.origin.y)),
                     @"width": @(finite(frame.size.width)), @"height": @(finite(frame.size.height))};
  NSMutableArray *children = [NSMutableArray array];
  NSArray *elements = attribute(element, @selector(accessibilityChildren));
  if ([elements isKindOfClass:NSArray.class] && elements.count > 0) {
    if (depth >= maxDepth) {
      *truncated = YES;
    } else {
      for (id child in elements) {
        if (*count >= kMaxNodes || requestTimedOut) {
          *truncated = YES;
          break;
        }
        @autoreleasepool {
          [children addObject:describe(child, depth + 1, maxDepth, count, truncated)];
        }
      }
    }
  }
  node[@"children"] = children;
  return node;
}

static NSDictionary *readTree(id translator, NSNumber *requestId, int maxDepth) {
  NSString *state = textOf(attribute(device, NSSelectorFromString(@"stateString")));
  if (![state isEqualToString:@"Booted"]) {
    return @{@"id": requestId, @"ok": @NO, @"error": [NSString stringWithFormat:@"The simulator is not booted (state: %@).", state ?: @"unknown"]};
  }
  requestTimedOut = NO;
  NSDate *start = [NSDate date];
  id app = MSG(id, id, SEL, unsigned, id)(translator, NSSelectorFromString(@"frontmostApplicationWithDisplayId:bridgeDelegateToken:"), 0, bridgeToken);
  if (!app) {
    NSString *reason = requestTimedOut ? @"The simulator did not answer the accessibility request in time."
                                       : @"No app is in front on the simulator's screen yet (it may still be starting).";
    return @{@"id": requestId, @"ok": @NO, @"error": reason, @"retry": @YES};
  }
  MSG(void, id, SEL, id)(app, NSSelectorFromString(@"setBridgeDelegateToken:"), bridgeToken);
  id root = MSG(id, id, SEL, id)(translator, NSSelectorFromString(@"macPlatformElementFromTranslation:"), app);
  if (!root) return @{@"id": requestId, @"ok": @NO, @"error": @"The app in front has no accessibility element."};
  int count = 0;
  BOOL truncated = NO;
  NSDictionary *tree = describe(root, 0, maxDepth, &count, &truncated);
  if (requestTimedOut && count <= 1) {
    return @{@"id": requestId, @"ok": @NO, @"error": @"The simulator did not answer the accessibility request in time.", @"retry": @YES};
  }
  return @{@"id": requestId, @"ok": @YES, @"tree": tree, @"truncated": @(truncated),
           @"ms": @((int)lround(-[start timeIntervalSinceNow] * 1000))};
}

// The main display's screen buffer, chosen as sim-stream chooses it: of the main-class displays (a foldable such as
// the iPhone Duo has two), the one with the device type's main screen size.
static IOSurfaceRef mainScreenSurface(void) {
  CGSize mainSize = CGSizeZero;
  id type = attribute(device, NSSelectorFromString(@"deviceType"));
  if ([type respondsToSelector:NSSelectorFromString(@"mainScreenSize")]) mainSize = MSG(CGSize, id, SEL)(type, NSSelectorFromString(@"mainScreenSize"));
  IOSurfaceRef first = NULL;
  for (id port in attribute(attribute(device, NSSelectorFromString(@"io")), NSSelectorFromString(@"ioPorts"))) {
    id descriptor = attribute(port, NSSelectorFromString(@"descriptor"));
    if (![descriptor conformsToProtocol:objc_getProtocol("SimScreen")]) continue;
    id state = attribute(descriptor, NSSelectorFromString(@"state"));
    SEL displayClass = NSSelectorFromString(@"displayClass");
    if (![state respondsToSelector:displayClass] || MSG(unsigned short, id, SEL)(state, displayClass) != 0) continue;
    IOSurfaceRef surface = (__bridge IOSurfaceRef)attribute(descriptor, NSSelectorFromString(@"framebufferSurface"));
    if (!surface) continue;
    if (IOSurfaceGetWidth(surface) == (size_t)mainSize.width && IOSurfaceGetHeight(surface) == (size_t)mainSize.height) return surface;
    if (!first) first = surface;
  }
  return first;
}

static NSDictionary *screenshot(NSNumber *requestId, int degrees) {
  static CIContext *context;
  if (!context) context = [CIContext contextWithOptions:@{kCIContextWorkingColorSpace: (__bridge id)CGColorSpaceCreateWithName(kCGColorSpaceSRGB)}];
  IOSurfaceRef surface = mainScreenSurface();
  if (!surface) return @{@"id": requestId, @"ok": @NO, @"error": @"The simulator has no main screen buffer (is it booted?)", @"retry": @YES};
  CIImage *image = [CIImage imageWithIOSurface:surface];
  // Turning the displayed picture clockwise by 90 is the "right" orientation, counter-clockwise the "left" one.
  int turn = ((degrees % 360) + 360) % 360;
  if (turn == 90) image = [image imageByApplyingCGOrientation:kCGImagePropertyOrientationRight];
  else if (turn == 180) image = [image imageByApplyingCGOrientation:kCGImagePropertyOrientationDown];
  else if (turn == 270) image = [image imageByApplyingCGOrientation:kCGImagePropertyOrientationLeft];
  CGImageRef cgImage = [context createCGImage:image fromRect:image.extent];
  if (!cgImage) return @{@"id": requestId, @"ok": @NO, @"error": @"Could not read the screen buffer"};
  NSMutableData *jpeg = [NSMutableData data];
  CGImageDestinationRef destination = CGImageDestinationCreateWithData((__bridge CFMutableDataRef)jpeg, CFSTR("public.jpeg"), 1, NULL);
  CGImageDestinationAddImage(destination, cgImage, (__bridge CFDictionaryRef) @{(id)kCGImageDestinationLossyCompressionQuality: @0.85});
  BOOL written = CGImageDestinationFinalize(destination);
  CFRelease(destination);
  size_t width = CGImageGetWidth(cgImage), height = CGImageGetHeight(cgImage);
  CGImageRelease(cgImage);
  if (!written) return @{@"id": requestId, @"ok": @NO, @"error": @"Could not encode the screenshot"};
  return @{@"id": requestId, @"ok": @YES, @"image": [jpeg base64EncodedStringWithOptions:0], @"mimeType": @"image/jpeg",
           @"width": @(width), @"height": @(height)};
}

static void failToStart(NSString *message) {
  writeJson(@{@"ready": @NO, @"error": message});
  exit(1);
}

static void printDeviceTypes(id context) {
  NSMutableArray *types = [NSMutableArray array];
  for (id type in MSG(id, id, SEL)(context, NSSelectorFromString(@"supportedDeviceTypes"))) {
    NSString *identifier = textOf(attribute(type, NSSelectorFromString(@"identifier")));
    CGSize pixels = [type respondsToSelector:NSSelectorFromString(@"mainScreenSize")] ? MSG(CGSize, id, SEL)(type, NSSelectorFromString(@"mainScreenSize")) : CGSizeZero;
    float scale = [type respondsToSelector:NSSelectorFromString(@"mainScreenScale")] ? MSG(float, id, SEL)(type, NSSelectorFromString(@"mainScreenScale")) : 0;
    if (!identifier || pixels.width <= 0 || pixels.height <= 0 || scale <= 0) continue;
    [types addObject:@{@"identifier": identifier,
                       @"name": textOf(attribute(type, NSSelectorFromString(@"name"))) ?: identifier,
                       @"family": textOf(attribute(type, NSSelectorFromString(@"productFamily"))) ?: @"",
                       @"width": @(pixels.width / scale), @"height": @(pixels.height / scale), @"scale": @(scale)}];
  }
  writeJson(@{@"deviceTypes": types});
}

int main(int argc, char **argv) {
  @autoreleasepool {
    signal(SIGPIPE, SIG_IGN);
    NSString *udid = nil;
    BOOL listDeviceTypes = NO;
    NSString *developerDir = NSProcessInfo.processInfo.environment[@"DEVELOPER_DIR"] ?: @"/Applications/Xcode.app/Contents/Developer";
    for (int i = 1; i < argc; i++) {
      NSString *flag = @(argv[i]);
      if ([flag isEqualToString:@"--device-types"]) listDeviceTypes = YES;
      else if (i + 1 < argc && [flag isEqualToString:@"--udid"]) udid = @(argv[++i]);
      else if (i + 1 < argc && [flag isEqualToString:@"--developer-dir"]) developerDir = @(argv[++i]);
      else failToStart([NSString stringWithFormat:@"Unknown option %@", flag]);
    }
    if (!udid && !listDeviceTypes) failToStart(@"Usage: sim-ax --udid <UDID> [--developer-dir <dir>] | --device-types [--developer-dir <dir>]");

    if (!dlopen("/Library/Developer/PrivateFrameworks/CoreSimulator.framework/CoreSimulator", RTLD_NOW)) {
      failToStart(@"CoreSimulator.framework is not available");
    }
    if (!dlopen("/System/Library/PrivateFrameworks/AccessibilityPlatformTranslation.framework/AccessibilityPlatformTranslation", RTLD_NOW)) {
      failToStart(@"AccessibilityPlatformTranslation.framework is not available");
    }
    NSError *error = nil;
    id context = MSG(id, Class, SEL, NSString *, NSError **)(NSClassFromString(@"SimServiceContext"),
                                                             NSSelectorFromString(@"sharedServiceContextForDeveloperDir:error:"),
                                                             developerDir, &error);
    if (listDeviceTypes) {
      if (!context) failToStart([NSString stringWithFormat:@"Could not open CoreSimulator: %@", error.localizedDescription]);
      printDeviceTypes(context);
      return 0;
    }
    id deviceSet = context ? MSG(id, id, SEL, NSError **)(context, NSSelectorFromString(@"defaultDeviceSetWithError:"), &error) : nil;
    if (!deviceSet) failToStart([NSString stringWithFormat:@"Could not open the simulator device set: %@", error.localizedDescription]);
    NSUUID *uuid = [[NSUUID alloc] initWithUUIDString:udid];
    device = uuid ? MSG(id, id, SEL)(deviceSet, NSSelectorFromString(@"devicesByUDID"))[uuid] : nil;
    if (!device) failToStart([NSString stringWithFormat:@"Simulator %@ not found", udid]);
    if (![device respondsToSelector:NSSelectorFromString(@"sendAccessibilityRequestAsync:completionQueue:completionHandler:")]) {
      failToStart(@"This Xcode's CoreSimulator cannot pass accessibility requests to a simulator");
    }

    Class translatorClass = NSClassFromString(@"AXPTranslator");
    id translator = translatorClass ? MSG(id, Class, SEL)(translatorClass, NSSelectorFromString(@"sharedInstance")) : nil;
    if (!translator) failToStart(@"AXPTranslator is not available");
    requestQueue = dispatch_queue_create("sim-ax.requests", DISPATCH_QUEUE_SERIAL);
    SimAccessibilityBridge *bridge = [SimAccessibilityBridge new];
    MSG(void, id, SEL, BOOL)(translator, NSSelectorFromString(@"setSupportsDelegateTokens:"), YES);
    MSG(void, id, SEL, BOOL)(translator, NSSelectorFromString(@"setAccessibilityEnabled:"), YES);
    MSG(void, id, SEL, id)(translator, NSSelectorFromString(@"setBridgeTokenDelegate:"), bridge);
    bridgeToken = [[NSUUID UUID] UUIDString];
    writeJson(@{@"ready": @YES});

    char *line = NULL;
    size_t capacity = 0;
    while (getline(&line, &capacity, stdin) > 0) {
      @autoreleasepool {
        NSString *request = [@(line) stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
        NSArray<NSString *> *parts = [request componentsSeparatedByString:@" "];
        if (parts.count >= 2 && [parts[0] isEqualToString:@"shot"]) {
          writeJson(screenshot(@(parts[1].longLongValue), parts.count > 2 ? parts[2].intValue : 0));
          continue;
        }
        if (parts.count < 2 || ![parts[0] isEqualToString:@"tree"]) {
          if (request.length > 0) writeJson(@{@"id": @0, @"ok": @NO, @"error": [NSString stringWithFormat:@"Unknown request: %@", request]});
          continue;
        }
        NSNumber *requestId = @(parts[1].longLongValue);
        int maxDepth = parts.count > 2 ? MAX(0, MIN(kDefaultMaxDepth, parts[2].intValue)) : kDefaultMaxDepth;
        writeJson(readTree(translator, requestId, maxDepth));
      }
    }
    free(line);
  }
  return 0;
}
