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
//        sim-ax --render-pdf <in.pdf> <scale> <out.png>
//        sim-ax --render-pdf-width <in.pdf> <width px> <out.png>
//        sim-ax --render-chrome <chrome dir> <screen width pt> <screen height pt> <scale> <out.png> [quarter turns]
//
// With --render-pdf it draws the first page of a PDF (Xcode's device frame artwork is vector PDF) at scale times its
// size into a PNG and prints {"width":W,"height":H,"pageWidth":PW,"pageHeight":PH}. --render-pdf-width draws it
// the given number of pixels wide instead: a screen mask's page is not in the screen's points (an iPhone's is in its
// pixels, the iPhone Duo's inner screen's in neither), so only the width wanted is known.
//
// With --render-chrome it draws a device's frame from Xcode's DeviceKit chrome (<chrome dir> is a .devicechrome
// bundle's Contents/Resources, described by its chrome.json) around a screen of the given size, the way the
// Simulator draws it: the composite picture when the chrome has one drawn for this screen size, otherwise the nine
// pieces (corners at their size, edges stretched), with the hardware buttons beneath the frame. For a screen the
// system shows turned (a foldable's inner screen: quarter turns clockwise), the button artwork, drawn for the turned
// view, is turned back. It prints
// {"width","height","screenX","screenY","screenWidth","screenHeight"} in points; the PNG is scale times that size.
//
// With --device-types it prints one line, {"deviceTypes":[{"identifier","name","family","width","height","scale"}]},
// with each simulator model's main screen in points as CoreSimulator defines it (family is "iPhone", "iPad", ...),
// and exits.
//
// stdout: one JSON object per line.
//   First {"ready":true}, or {"ready":false,"error":"..."} followed by exit code 1.
//   Then one reply per request: {"id":N,"ok":true,"tree":NODE,"process":"...","truncated":BOOL,"ms":N}
//                            or {"id":N,"ok":false,"error":"...","retry":BOOL}
//   process names the process in front (SpringBoard for the home screen); it is left out when unknown.
//   retry marks a failure that usually passes within seconds (no app in front yet, as right after a boot, or the
//   simulator not answering in time).
//   NODE is {"type","label","identifier","value","enabled","frame":{"x","y","width","height"},"children":[NODE]};
//   type is the macOS role without its "AX" prefix (Button, StaticText, Application, ...), and absent text
//   fields are left out.
// stdin:  newline-separated requests, answered in order: "tree <id> [maxDepth]", or "shot <id> <degrees>" for a
//         JPEG of the main screen turned clockwise by degrees (0, 90, 180 or -90; the screen buffer keeps the
//         panel's portrait layout, so the caller turns it upright for the app), answered with
//         {"id":N,"ok":true,"image":BASE64,"mimeType":"image/jpeg","width":W,"height":H}. The helper exits when
//         stdin closes, so it never outlives its parent. "shot <id> <degrees> inner" captures a foldable's inner
//         screen instead of its cover screen.

#import <AppKit/AppKit.h>
#import <CoreImage/CoreImage.h>
#import <ImageIO/ImageIO.h>
#import <IOSurface/IOSurface.h>
#import <objc/message.h>
#import <objc/runtime.h>
#include <dlfcn.h>
#include <libproc.h>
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

static NSDictionary *readTree(id translator, NSNumber *requestId, int maxDepth, unsigned displayId) {
  NSString *state = textOf(attribute(device, NSSelectorFromString(@"stateString")));
  if (![state isEqualToString:@"Booted"]) {
    return @{@"id": requestId, @"ok": @NO, @"error": [NSString stringWithFormat:@"The simulator is not booted (state: %@).", state ?: @"unknown"]};
  }
  requestTimedOut = NO;
  NSDate *start = [NSDate date];
  id app = MSG(id, id, SEL, unsigned, id)(translator, NSSelectorFromString(@"frontmostApplicationWithDisplayId:bridgeDelegateToken:"), displayId, bridgeToken);
  if (!app) {
    NSString *reason = requestTimedOut ? @"The simulator did not answer the accessibility request in time."
                                       : @"No app is in front on the simulator's screen yet (it may still be starting).";
    return @{@"id": requestId, @"ok": @NO, @"error": reason, @"retry": @YES};
  }
  MSG(void, id, SEL, id)(app, NSSelectorFromString(@"setBridgeDelegateToken:"), bridgeToken);
  // The process in front, by name (simulator processes run on the Mac): SpringBoard reports its elements differently.
  NSString *process = nil;
  if ([app respondsToSelector:NSSelectorFromString(@"pid")]) {
    char name[2 * MAXCOMLEN + 1] = {0};
    int pid = MSG(int, id, SEL)(app, NSSelectorFromString(@"pid"));
    if (pid > 0 && proc_name(pid, name, sizeof(name)) > 0) process = @(name);
  }
  id root = MSG(id, id, SEL, id)(translator, NSSelectorFromString(@"macPlatformElementFromTranslation:"), app);
  if (!root) return @{@"id": requestId, @"ok": @NO, @"error": @"The app in front has no accessibility element."};
  int count = 0;
  BOOL truncated = NO;
  NSDictionary *tree = describe(root, 0, maxDepth, &count, &truncated);
  if (requestTimedOut && count <= 1) {
    return @{@"id": requestId, @"ok": @NO, @"error": @"The simulator did not answer the accessibility request in time.", @"retry": @YES};
  }
  NSMutableDictionary *reply = [@{@"id": requestId, @"ok": @YES, @"tree": tree, @"truncated": @(truncated),
                                  @"ms": @((int)lround(-[start timeIntervalSinceNow] * 1000))} mutableCopy];
  if (process) reply[@"process"] = process;
  return reply;
}

// The main display's screen buffer, chosen as sim-stream chooses it: of the main-class displays (a foldable such as
// the iPhone Duo has two), the one with the device type's main screen size.
static IOSurfaceRef mainScreenSurface(BOOL inner) {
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
    BOOL isCover = IOSurfaceGetWidth(surface) == (size_t)mainSize.width && IOSurfaceGetHeight(surface) == (size_t)mainSize.height;
    if (isCover != inner) return surface;  // a foldable's inner screen is the other main-class display
    if (!first) first = surface;
  }
  return inner ? NULL : first;  // never the cover's picture for the inner screen (the caller retries)
}

static NSDictionary *screenshot(NSNumber *requestId, int degrees, BOOL inner) {
  static CIContext *context;
  if (!context) context = [CIContext contextWithOptions:@{kCIContextWorkingColorSpace: (__bridge id)CGColorSpaceCreateWithName(kCGColorSpaceSRGB)}];
  IOSurfaceRef surface = mainScreenSurface(inner);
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
    NSMutableDictionary *entry = [@{@"identifier": identifier,
                                    @"name": textOf(attribute(type, NSSelectorFromString(@"name"))) ?: identifier,
                                    @"family": textOf(attribute(type, NSSelectorFromString(@"productFamily"))) ?: @"",
                                    @"width": @(pixels.width / scale), @"height": @(pixels.height / scale), @"scale": @(scale)} mutableCopy];
    // Xcode's frame artwork for the model (DeviceKit chrome) and the shape of its main screen.
    NSString *chrome = textOf(attribute(type, NSSelectorFromString(@"chromeIdentifier")));
    NSString *chromeDir = chrome ? [NSString stringWithFormat:@"/Library/Developer/DeviceKit/Chrome/%@.devicechrome/Contents/Resources",
                                                              [chrome componentsSeparatedByString:@"."].lastObject] : nil;
    if (chromeDir && [NSFileManager.defaultManager fileExistsAtPath:[chromeDir stringByAppendingPathComponent:@"chrome.json"]]) entry[@"chromePath"] = chromeDir;
    NSURL *mask = attribute(type, NSSelectorFromString(@"framebufferMaskURL"));
    if ([mask isKindOfClass:NSURL.class] && [NSFileManager.defaultManager fileExistsAtPath:mask.path]) entry[@"screenMaskPath"] = mask.path;
    [types addObject:entry];
  }
  writeJson(@{@"deviceTypes": types});
}

static int renderPdf(NSString *input, double scale, double targetWidth, NSString *output) {
  CGPDFDocumentRef document = CGPDFDocumentCreateWithURL((__bridge CFURLRef)[NSURL fileURLWithPath:input]);
  CGPDFPageRef page = document ? CGPDFDocumentGetPage(document, 1) : NULL;
  CGRect box = page ? CGPDFPageGetBoxRect(page, kCGPDFMediaBox) : CGRectZero;
  if (targetWidth > 0 && box.size.width > 0) scale = targetWidth / box.size.width;
  if (!page || !(scale > 0)) {
    if (document) CGPDFDocumentRelease(document);
    writeJson(@{@"error": [NSString stringWithFormat:@"Could not read %@", input]});
    return 1;
  }
  size_t width = (size_t)ceil(box.size.width * scale), height = (size_t)ceil(box.size.height * scale);
  CGColorSpaceRef space = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
  CGContextRef context = CGBitmapContextCreate(NULL, MAX(width, 1), MAX(height, 1), 8, 0, space, (CGBitmapInfo)kCGImageAlphaPremultipliedLast);
  CGColorSpaceRelease(space);
  CGContextScaleCTM(context, scale, scale);
  CGContextTranslateCTM(context, -box.origin.x, -box.origin.y);
  CGContextDrawPDFPage(context, page);
  CGImageRef image = CGBitmapContextCreateImage(context);
  CGImageDestinationRef destination = CGImageDestinationCreateWithURL((__bridge CFURLRef)[NSURL fileURLWithPath:output], CFSTR("public.png"), 1, NULL);
  CGImageDestinationAddImage(destination, image, NULL);
  BOOL written = CGImageDestinationFinalize(destination);
  CFRelease(destination);
  CGImageRelease(image);
  CGContextRelease(context);
  CGPDFDocumentRelease(document);
  writeJson(written ? @{@"width": @(width), @"height": @(height), @"pageWidth": @(box.size.width), @"pageHeight": @(box.size.height)}
                    : @{@"error": [NSString stringWithFormat:@"Could not write %@", output]});
  return written ? 0 : 1;
}

static CGPDFDocumentRef openPdf(NSString *dir, NSString *name) {
  if (![name isKindOfClass:NSString.class]) return NULL;
  return CGPDFDocumentCreateWithURL((__bridge CFURLRef)[NSURL fileURLWithPath:[dir stringByAppendingPathComponent:[name stringByAppendingString:@".pdf"]]]);
}

static CGSize pdfSize(CGPDFDocumentRef document) {
  CGPDFPageRef page = document ? CGPDFDocumentGetPage(document, 1) : NULL;
  return page ? CGPDFPageGetBoxRect(page, kCGPDFMediaBox).size : CGSizeZero;
}

// Draws the PDF's first page stretched into rect, in a context whose y axis points down.
static void drawPdf(CGContextRef context, CGPDFDocumentRef document, CGRect rect) {
  CGPDFPageRef page = document ? CGPDFDocumentGetPage(document, 1) : NULL;
  if (!page || rect.size.width <= 0 || rect.size.height <= 0) return;
  CGRect box = CGPDFPageGetBoxRect(page, kCGPDFMediaBox);
  CGContextSaveGState(context);
  CGContextClipToRect(context, rect);  // a stretched 1-pt edge piece must not smear what lies outside its page
  CGContextTranslateCTM(context, rect.origin.x, rect.origin.y + rect.size.height);
  CGContextScaleCTM(context, rect.size.width / box.size.width, -rect.size.height / box.size.height);
  CGContextTranslateCTM(context, -box.origin.x, -box.origin.y);
  CGContextDrawPDFPage(context, page);
  CGContextRestoreGState(context);
}

// Draws a PDF page into rect turned by quarter turns counter-clockwise as seen. A foldable's inner-screen artwork
// draws its buttons as they look once the system has turned the screen a quarter clockwise; drawn turned back here,
// they come out right when the pane turns the whole frame.
static void drawPdfTurned(CGContextRef context, CGPDFDocumentRef document, CGRect rect, int turns) {
  turns = ((turns % 4) + 4) % 4;
  if (turns == 0) {
    drawPdf(context, document, rect);
    return;
  }
  CGContextSaveGState(context);
  CGContextTranslateCTM(context, CGRectGetMidX(rect), CGRectGetMidY(rect));
  CGContextRotateCTM(context, -turns * M_PI_2);  // y points down in this context, so a negative angle turns counter-clockwise
  CGSize size = turns % 2 ? CGSizeMake(rect.size.height, rect.size.width) : rect.size;
  drawPdf(context, document, CGRectMake(-size.width / 2, -size.height / 2, size.width, size.height));
  CGContextRestoreGState(context);
}

// A chrome input is placed against one edge of the device ("anchor"); along that edge it is measured from the start
// ("leading"), the end ("trailing") or the middle ("center"). Its offset moves it into the device: a side button
// shows only the part that stands out of the frame.
static void drawButtons(CGContextRef context, NSString *dir, NSArray *inputs, CGRect device, BOOL onTop, int turns) {
  for (NSDictionary *input in inputs) {
    if ([input[@"onTop"] boolValue] != onTop) continue;
    CGPDFDocumentRef button = openPdf(dir, input[@"image"]);
    CGSize size = pdfSize(button);
    if (turns % 2) size = CGSizeMake(size.height, size.width);
    NSDictionary *offset = input[@"offsets"][@"normal"];
    double ox = [offset[@"x"] doubleValue], oy = [offset[@"y"] doubleValue];
    NSString *anchor = input[@"anchor"], *align = input[@"align"];
    BOOL horizontal = [anchor isEqualToString:@"top"] || [anchor isEqualToString:@"bottom"];
    double along;
    if (horizontal) {
      along = [align isEqualToString:@"trailing"] ? CGRectGetMaxX(device) + ox - size.width
            : [align isEqualToString:@"center"] ? CGRectGetMidX(device) - size.width / 2 + ox : CGRectGetMinX(device) + ox;
    } else {
      along = [align isEqualToString:@"trailing"] ? CGRectGetMaxY(device) + oy - size.height
            : [align isEqualToString:@"center"] ? CGRectGetMidY(device) - size.height / 2 + oy : CGRectGetMinY(device) + oy;
    }
    CGRect rect = CGRectNull;
    if ([anchor isEqualToString:@"top"]) rect = CGRectMake(along, CGRectGetMinY(device) + oy - size.height, size.width, size.height);
    else if ([anchor isEqualToString:@"bottom"]) rect = CGRectMake(along, CGRectGetMaxY(device) + oy, size.width, size.height);
    else if ([anchor isEqualToString:@"right"]) rect = CGRectMake(CGRectGetMaxX(device) + ox, along, size.width, size.height);
    else if ([anchor isEqualToString:@"left"]) rect = CGRectMake(CGRectGetMinX(device) + ox - size.width, along, size.width, size.height);
    if (!CGRectIsNull(rect)) drawPdfTurned(context, button, rect, turns);
    if (button) CGPDFDocumentRelease(button);
  }
}

static int renderChrome(NSString *dir, double screenWidth, double screenHeight, double scale, NSString *output, int turns) {
  NSDictionary *chrome = [NSJSONSerialization JSONObjectWithData:[NSData dataWithContentsOfFile:[dir stringByAppendingPathComponent:@"chrome.json"]] ?: [NSData data] options:0 error:nil];
  NSDictionary *images = chrome[@"images"], *sizing = images[@"sizing"];
  if (![images isKindOfClass:NSDictionary.class] || ![sizing isKindOfClass:NSDictionary.class] || !(scale > 0)) {
    writeJson(@{@"error": [NSString stringWithFormat:@"No device chrome in %@", dir]});
    return 1;
  }
  double left = [sizing[@"leftWidth"] doubleValue], right = [sizing[@"rightWidth"] doubleValue];
  double top = [sizing[@"topHeight"] doubleValue], bottom = [sizing[@"bottomHeight"] doubleValue];
  const double margin = 24;  // room for buttons that stand out of the frame
  CGRect device = CGRectMake(margin, margin, screenWidth + left + right, screenHeight + top + bottom);
  double width = device.size.width + 2 * margin, height = device.size.height + 2 * margin;
  CGColorSpaceRef space = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
  CGContextRef context = CGBitmapContextCreate(NULL, (size_t)ceil(width * scale), (size_t)ceil(height * scale), 8, 0, space, (CGBitmapInfo)kCGImageAlphaPremultipliedLast);
  CGColorSpaceRelease(space);
  CGContextTranslateCTM(context, 0, ceil(height * scale));
  CGContextScaleCTM(context, scale, -scale);

  // Buttons beneath the frame first (the frame covers the part inside the device), then the frame, then the ones
  // drawn on top of it (a Home button).
  NSArray *inputs = [chrome[@"inputs"] isKindOfClass:NSArray.class] ? chrome[@"inputs"] : @[];
  drawButtons(context, dir, inputs, device, NO, turns);
  CGPDFDocumentRef composite = openPdf(dir, images[@"composite"]);
  CGSize compositeSize = pdfSize(composite);
  BOOL compositeFits = compositeSize.width > 0 && fabs(compositeSize.width / compositeSize.height - device.size.width / device.size.height) < 0.01 * device.size.width / device.size.height;
  if (compositeFits) {
    drawPdf(context, composite, device);
  } else {
    CGPDFDocumentRef pieces[8];
    NSArray *names = @[@"topLeft", @"top", @"topRight", @"right", @"bottomRight", @"bottom", @"bottomLeft", @"left"];
    for (int i = 0; i < 8; i++) pieces[i] = openPdf(dir, images[names[i]]);
    CGSize tl = pdfSize(pieces[0]), tr = pdfSize(pieces[2]), br = pdfSize(pieces[4]), bl = pdfSize(pieces[6]);
    double x0 = CGRectGetMinX(device), y0 = CGRectGetMinY(device), x1 = CGRectGetMaxX(device), y1 = CGRectGetMaxY(device);
    drawPdf(context, pieces[1], CGRectMake(x0 + tl.width, y0, x1 - x0 - tl.width - tr.width, pdfSize(pieces[1]).height));
    drawPdf(context, pieces[5], CGRectMake(x0 + bl.width, y1 - pdfSize(pieces[5]).height, x1 - x0 - bl.width - br.width, pdfSize(pieces[5]).height));
    drawPdf(context, pieces[7], CGRectMake(x0, y0 + tl.height, pdfSize(pieces[7]).width, y1 - y0 - tl.height - bl.height));
    drawPdf(context, pieces[3], CGRectMake(x1 - pdfSize(pieces[3]).width, y0 + tr.height, pdfSize(pieces[3]).width, y1 - y0 - tr.height - br.height));
    drawPdf(context, pieces[0], CGRectMake(x0, y0, tl.width, tl.height));
    drawPdf(context, pieces[2], CGRectMake(x1 - tr.width, y0, tr.width, tr.height));
    drawPdf(context, pieces[4], CGRectMake(x1 - br.width, y1 - br.height, br.width, br.height));
    drawPdf(context, pieces[6], CGRectMake(x0, y1 - bl.height, bl.width, bl.height));
    for (int i = 0; i < 8; i++) if (pieces[i]) CGPDFDocumentRelease(pieces[i]);
  }
  if (composite) CGPDFDocumentRelease(composite);
  drawButtons(context, dir, inputs, device, YES, turns);

  CGImageRef image = CGBitmapContextCreateImage(context);
  CGImageDestinationRef destination = CGImageDestinationCreateWithURL((__bridge CFURLRef)[NSURL fileURLWithPath:output], CFSTR("public.png"), 1, NULL);
  CGImageDestinationAddImage(destination, image, NULL);
  BOOL written = CGImageDestinationFinalize(destination);
  CFRelease(destination);
  CGImageRelease(image);
  CGContextRelease(context);
  writeJson(written ? @{@"width": @(width), @"height": @(height), @"screenX": @(CGRectGetMinX(device) + left), @"screenY": @(CGRectGetMinY(device) + top),
                        @"screenWidth": @(screenWidth), @"screenHeight": @(screenHeight), @"composite": @(compositeFits)}
                    : @{@"error": [NSString stringWithFormat:@"Could not write %@", output]});
  return written ? 0 : 1;
}

int main(int argc, char **argv) {
  @autoreleasepool {
    signal(SIGPIPE, SIG_IGN);
    if (argc == 5 && !strcmp(argv[1], "--render-pdf")) return renderPdf(@(argv[2]), atof(argv[3]), 0, @(argv[4]));
    if (argc == 5 && !strcmp(argv[1], "--render-pdf-width")) return renderPdf(@(argv[2]), 0, atof(argv[3]), @(argv[4]));
    if ((argc == 7 || argc == 8) && !strcmp(argv[1], "--render-chrome")) {
      return renderChrome(@(argv[2]), atof(argv[3]), atof(argv[4]), atof(argv[5]), @(argv[6]), argc == 8 ? atoi(argv[7]) : 0);
    }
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
          writeJson(screenshot(@(parts[1].longLongValue), parts.count > 2 ? parts[2].intValue : 0, parts.count > 3 && [parts[3] isEqualToString:@"inner"]));
          continue;
        }
        if (parts.count < 2 || ![parts[0] isEqualToString:@"tree"]) {
          if (request.length > 0) writeJson(@{@"id": @0, @"ok": @NO, @"error": [NSString stringWithFormat:@"Unknown request: %@", request]});
          continue;
        }
        NSNumber *requestId = @(parts[1].longLongValue);
        int maxDepth = parts.count > 2 ? MAX(0, MIN(kDefaultMaxDepth, parts[2].intValue)) : kDefaultMaxDepth;
        writeJson(readTree(translator, requestId, maxDepth, parts.count > 3 ? (unsigned)parts[3].intValue : 0));
      }
    }
    free(line);
  }
  return 0;
}
