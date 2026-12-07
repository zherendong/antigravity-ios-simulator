// sim-stream: streams a booted iOS Simulator's main screen as H.264.
//
// The screen comes straight from the simulator's framebuffer through CoreSimulator's private screen API
// (SimScreen / SimDisplayIOSurfaceRenderable, checked against Xcode 27) and is encoded by VideoToolbox
// with hardware, low-latency rate control and no B-frames. Encoding follows the simulator's own frame
// callbacks: each new frame is encoded right away, at most --fps times per second (the simulator draws
// up to 120 Hz), so a still screen costs nothing and motion is not re-sampled on a fixed clock.
//
// The framebuffer keeps the panel's portrait layout when the interface rotates, with the picture drawn
// sideways. Each frame is turned upright using the screen's reported interface orientation (the value
// `simctl io screenshot` also goes by), so a landscape interface streams as landscape video.
//
// Usage: sim-stream --udid <UDID> [--fps 120] [--scale 1.0] [--kbps 24000] [--developer-dir <dir>]
//
// stdout: binary messages, each [1-byte type][4-byte big-endian payload length][payload]
//   type 1  video config  UTF-8 JSON {"codec","width","height","description"}; description is the
//                         base64 AVCDecoderConfigurationRecord (avcC). Sent before the first keyframe
//                         and again whenever the encoder's parameters change (the screen resized or
//                         the interface rotated).
//   type 2  video frame   [1-byte flags, bit 0 = keyframe][8-byte big-endian timestamp in microseconds]
//                         [one H.264 access unit in AVCC form: 4-byte length-prefixed NAL units]
// stdin:  newline-separated commands. "keyframe" makes the next frame a keyframe and sends it even
//         if the screen is still. The helper exits when stdin closes, so it never outlives its parent.
// stderr: "ready <width>x<height>" once streaming; otherwise human-readable errors. Exit code 1 means
//         the stream could not start or the encoder failed, and the caller should use another source.

#import <CoreVideo/CoreVideo.h>
#import <Foundation/Foundation.h>
#import <IOSurface/IOSurface.h>
#import <VideoToolbox/VideoToolbox.h>
#import <objc/message.h>
#include <dlfcn.h>
#include <errno.h>
#include <mach/mach_time.h>
#include <os/lock.h>
#include <signal.h>
#include <unistd.h>

#define MSG(ret, ...) ((ret(*)(__VA_ARGS__))objc_msgSend)

static id call0(id obj, NSString *selector) {
  SEL sel = NSSelectorFromString(selector);
  return [obj respondsToSelector:sel] ? MSG(id, id, SEL)(obj, sel) : nil;
}

static void fail(NSString *message) {
  fprintf(stderr, "%s\n", message.UTF8String);
  exit(1);
}

static double hostSeconds(void) {
  static mach_timebase_info_data_t tb;
  if (!tb.denom) mach_timebase_info(&tb);
  return (double)mach_absolute_time() * tb.numer / tb.denom / 1e9;
}

// --- stdout framing ---------------------------------------------------------------------------

static os_unfair_lock writeLock = OS_UNFAIR_LOCK_INIT;

static void writeAll(const void *bytes, size_t length) {
  const uint8_t *p = bytes;
  while (length > 0) {
    ssize_t n = write(STDOUT_FILENO, p, length);
    if (n < 0) {
      if (errno == EINTR) continue;
      exit(0);  // the reader went away
    }
    p += n;
    length -= (size_t)n;
  }
}

static void writeMessage(uint8_t type, const void *head, size_t headLength, const void *body, size_t bodyLength) {
  uint32_t total = OSSwapHostToBigInt32((uint32_t)(headLength + bodyLength));
  os_unfair_lock_lock(&writeLock);
  writeAll(&type, 1);
  writeAll(&total, 4);
  if (headLength) writeAll(head, headLength);
  if (bodyLength) writeAll(body, bodyLength);
  os_unfair_lock_unlock(&writeLock);
}

// --- encoder output ---------------------------------------------------------------------------

static os_unfair_lock configLock = OS_UNFAIR_LOCK_INIT;
static NSData *lastAvcC;

static void sendConfigIfChanged(CMFormatDescriptionRef format) {
  CFDictionaryRef atoms = CMFormatDescriptionGetExtension(format, kCMFormatDescriptionExtension_SampleDescriptionExtensionAtoms);
  CFDataRef avcC = atoms ? CFDictionaryGetValue(atoms, CFSTR("avcC")) : NULL;
  if (!avcC || CFDataGetLength(avcC) < 4) return;
  NSData *record = (__bridge NSData *)avcC;

  os_unfair_lock_lock(&configLock);
  BOOL same = [record isEqualToData:lastAvcC];
  if (!same) lastAvcC = [record copy];
  os_unfair_lock_unlock(&configLock);
  if (same) return;

  const uint8_t *b = record.bytes;  // avcC: version, profile, profile compatibility, level, ...
  CMVideoDimensions dims = CMVideoFormatDescriptionGetDimensions(format);
  NSDictionary *json = @{
    @"codec" : [NSString stringWithFormat:@"avc1.%02X%02X%02X", b[1], b[2], b[3]],
    @"width" : @(dims.width),
    @"height" : @(dims.height),
    @"description" : [record base64EncodedStringWithOptions:0],
  };
  NSData *data = [NSJSONSerialization dataWithJSONObject:json options:0 error:nil];
  writeMessage(1, data.bytes, data.length, NULL, 0);
}

static void onEncoded(void *ref, void *frameRef, OSStatus status, VTEncodeInfoFlags flags, CMSampleBufferRef sample) {
  if (status != noErr) fail([NSString stringWithFormat:@"H.264 encoding failed (%d)", (int)status]);
  if (!sample || !CMSampleBufferDataIsReady(sample)) return;  // dropped frame

  CFArrayRef attachments = CMSampleBufferGetSampleAttachmentsArray(sample, false);
  BOOL key = !(attachments && CFArrayGetCount(attachments) > 0 &&
               CFDictionaryContainsKey(CFArrayGetValueAtIndex(attachments, 0), kCMSampleAttachmentKey_NotSync));
  if (key) sendConfigIfChanged(CMSampleBufferGetFormatDescription(sample));

  uint8_t head[9];
  head[0] = key ? 1 : 0;
  CMTime pts = CMTimeConvertScale(CMSampleBufferGetPresentationTimeStamp(sample), 1000000, kCMTimeRoundingMethod_Default);
  uint64_t tsBE = OSSwapHostToBigInt64((uint64_t)pts.value);
  memcpy(head + 1, &tsBE, 8);

  CMBlockBufferRef block = CMSampleBufferGetDataBuffer(sample);
  size_t length = CMBlockBufferGetDataLength(block);
  char *pointer = NULL;
  size_t contiguous = 0;
  if (CMBlockBufferGetDataPointer(block, 0, &contiguous, NULL, &pointer) == kCMBlockBufferNoErr && contiguous == length) {
    writeMessage(2, head, sizeof head, pointer, length);
  } else {
    NSMutableData *copy = [NSMutableData dataWithLength:length];
    CMBlockBufferCopyDataBytes(block, 0, length, copy.mutableBytes);
    writeMessage(2, head, sizeof head, copy.bytes, length);
  }
}

// --- encoder session (only touched on the capture queue) --------------------------------------

static VTCompressionSessionRef session;
static int32_t sessionWidth, sessionHeight;
static double fps = 120, scale = 1.0;
static int kbps = 24000;

static void setProperty(CFStringRef key, CFTypeRef value) { VTSessionSetProperty(session, key, value); }

static BOOL ensureSession(int32_t width, int32_t height) {
  if (session && width == sessionWidth && height == sessionHeight) return NO;
  if (session) {
    VTCompressionSessionCompleteFrames(session, kCMTimeInvalid);
    VTCompressionSessionInvalidate(session);
    CFRelease(session);
    session = NULL;
  }
  NSDictionary *lowLatency = @{(id)kVTVideoEncoderSpecification_EnableLowLatencyRateControl : @YES};
  OSStatus status = VTCompressionSessionCreate(NULL, width, height, kCMVideoCodecType_H264, (__bridge CFDictionaryRef)lowLatency,
                                               NULL, NULL, onEncoded, NULL, &session);
  if (status != noErr) {
    status = VTCompressionSessionCreate(NULL, width, height, kCMVideoCodecType_H264, NULL, NULL, NULL, onEncoded, NULL, &session);
  }
  if (status != noErr) fail([NSString stringWithFormat:@"Could not create an H.264 encoder for %dx%d (%d)", width, height, (int)status]);
  setProperty(kVTCompressionPropertyKey_RealTime, kCFBooleanTrue);
  setProperty(kVTCompressionPropertyKey_ProfileLevel, kVTProfileLevel_H264_High_AutoLevel);
  setProperty(kVTCompressionPropertyKey_AllowFrameReordering, kCFBooleanFalse);
  setProperty(kVTCompressionPropertyKey_AverageBitRate, (__bridge CFNumberRef) @(kbps * 1000));
  setProperty(kVTCompressionPropertyKey_ExpectedFrameRate, (__bridge CFNumberRef) @(fps));
  // Keyframes come on request (a viewer joins or resyncs); this only bounds how long a stream goes without one.
  setProperty(kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration, (__bridge CFNumberRef) @(10));
  VTCompressionSessionPrepareToEncodeFrames(session);
  sessionWidth = width;
  sessionHeight = height;
  return YES;  // the first frame of a new session is a keyframe
}

// --- upright frames ---------------------------------------------------------------------------

// How to turn the framebuffer so the interface reads upright, from the screen's uiOrientation
// (measured on Xcode 27: 4 has the picture's top along the framebuffer's right edge).
static CFStringRef uprightRotation(id screen) {
  id properties = call0(screen, @"screenProperties");
  SEL selector = NSSelectorFromString(@"uiOrientation");
  long long orientation = [properties respondsToSelector:selector] ? MSG(long long, id, SEL)(properties, selector) : 1;
  switch (orientation) {
    case 2: return kVTRotation_180;
    case 3: return kVTRotation_CW90;
    case 4: return kVTRotation_CCW90;
    default: return NULL;
  }
}

static VTPixelRotationSessionRef rotator;
static CFStringRef rotatorAngle;
static CVPixelBufferPoolRef uprightPool;  // full-size upright frames, for when the encoder also scales
static size_t uprightPoolWidth, uprightPoolHeight;
static OSType uprightPoolFormat;

static BOOL rotate(CVPixelBufferRef source, CVPixelBufferRef destination, CFStringRef angle) {
  if (!rotator && VTPixelRotationSessionCreate(NULL, &rotator) != noErr) return NO;
  if (angle != rotatorAngle) {
    VTSessionSetProperty(rotator, kVTPixelRotationPropertyKey_Rotation, angle);
    rotatorAngle = angle;
  }
  return VTPixelRotationSessionRotateImage(rotator, source, destination) == noErr;
}

static CVPixelBufferRef createUprightBuffer(size_t width, size_t height, OSType format) {
  if (!uprightPool || width != uprightPoolWidth || height != uprightPoolHeight || format != uprightPoolFormat) {
    if (uprightPool) CVPixelBufferPoolRelease(uprightPool);
    uprightPool = NULL;
    NSDictionary *attributes = @{
      (id)kCVPixelBufferWidthKey : @(width),
      (id)kCVPixelBufferHeightKey : @(height),
      (id)kCVPixelBufferPixelFormatTypeKey : @(format),
      (id)kCVPixelBufferIOSurfacePropertiesKey : @{},
    };
    CVPixelBufferPoolCreate(NULL, NULL, (__bridge CFDictionaryRef)attributes, &uprightPool);
    uprightPoolWidth = width;
    uprightPoolHeight = height;
    uprightPoolFormat = format;
  }
  CVPixelBufferRef buffer = NULL;
  if (uprightPool) CVPixelBufferPoolCreatePixelBuffer(NULL, uprightPool, &buffer);
  return buffer;
}

// --- main -------------------------------------------------------------------------------------

static id findMainScreen(id device) {
  for (id port in call0(call0(device, @"io"), @"ioPorts")) {
    id descriptor = call0(port, @"descriptor");
    if (![descriptor conformsToProtocol:objc_getProtocol("SimScreen")]) continue;
    id state = call0(descriptor, @"state");
    SEL displayClass = NSSelectorFromString(@"displayClass");
    if (![state respondsToSelector:displayClass] || MSG(unsigned short, id, SEL)(state, displayClass) != 0) continue;
    if (call0(descriptor, @"framebufferSurface")) return descriptor;
  }
  return nil;
}

int main(int argc, char **argv) {
  @autoreleasepool {
    signal(SIGPIPE, SIG_IGN);
    NSString *udid = nil;
    NSString *developerDir = NSProcessInfo.processInfo.environment[@"DEVELOPER_DIR"] ?: @"/Applications/Xcode.app/Contents/Developer";
    for (int i = 1; i + 1 < argc; i += 2) {
      NSString *flag = @(argv[i]), *value = @(argv[i + 1]);
      if ([flag isEqualToString:@"--udid"]) udid = value;
      else if ([flag isEqualToString:@"--fps"]) fps = MAX(1, MIN(120, value.doubleValue));
      else if ([flag isEqualToString:@"--scale"]) scale = MAX(0.1, MIN(1.0, value.doubleValue));
      else if ([flag isEqualToString:@"--kbps"]) kbps = MAX(250, MIN(50000, value.intValue));
      else if ([flag isEqualToString:@"--developer-dir"]) developerDir = value;
      else fail([NSString stringWithFormat:@"Unknown option %@", flag]);
    }
    if (!udid) fail(@"Usage: sim-stream --udid <UDID> [--fps 120] [--scale 1.0] [--kbps 24000] [--developer-dir <dir>]");

    if (!dlopen("/Library/Developer/PrivateFrameworks/CoreSimulator.framework/CoreSimulator", RTLD_NOW)) {
      fail(@"CoreSimulator.framework is not available");
    }
    NSError *error = nil;
    id context = MSG(id, Class, SEL, NSString *, NSError **)(NSClassFromString(@"SimServiceContext"),
                                                             NSSelectorFromString(@"sharedServiceContextForDeveloperDir:error:"),
                                                             developerDir, &error);
    id deviceSet = context ? MSG(id, id, SEL, NSError **)(context, NSSelectorFromString(@"defaultDeviceSetWithError:"), &error) : nil;
    if (!deviceSet) fail([NSString stringWithFormat:@"Could not open the simulator device set: %@", error.localizedDescription]);
    NSUUID *uuid = [[NSUUID alloc] initWithUUIDString:udid];
    id device = uuid ? MSG(id, id, SEL)(deviceSet, NSSelectorFromString(@"devicesByUDID"))[uuid] : nil;
    if (!device) fail([NSString stringWithFormat:@"Simulator %@ not found", udid]);
    // A simulator that was just booted may not have its screen yet: wait for it (up to 30 s) while it is booting.
    id screen = nil;
    for (int attempt = 0; attempt < 120 && !(screen = findMainScreen(device)); attempt++) {
      id state = call0(device, @"stateString");
      if ([state isKindOfClass:NSString.class] && ![state isEqualToString:@"Booted"] && ![state isEqualToString:@"Booting"]) break;
      usleep(250 * 1000);
    }
    if (!screen) fail([NSString stringWithFormat:@"Simulator %@ has no main screen framebuffer (is it booted?)", udid]);

    dispatch_queue_t queue = dispatch_queue_create("sim-stream.capture", DISPATCH_QUEUE_SERIAL);
    __block BOOL forceKey = YES;  // the first frame, and any frame after a "keyframe" request
    __block BOOL announced = NO;
    __block double lastEncodeAt = 0;
    __block BOOL trailingScheduled = NO;
    const double minInterval = 1.0 / fps;
    VTPixelTransferSessionRef transfer = NULL;
    VTPixelTransferSessionCreate(NULL, &transfer);

    // Encodes what the framebuffer shows right now. Runs only on `queue`.
    void (^encodeNow)(void) = ^{
      lastEncodeAt = hostSeconds();
      @autoreleasepool {
        IOSurfaceRef surface = (__bridge IOSurfaceRef)call0(screen, @"framebufferSurface");
        if (!surface) return;
        CFStringRef angle = uprightRotation(screen);
        BOOL quarterTurn = angle == kVTRotation_CW90 || angle == kVTRotation_CCW90;
        size_t uprightWidth = quarterTurn ? IOSurfaceGetHeight(surface) : IOSurfaceGetWidth(surface);
        size_t uprightHeight = quarterTurn ? IOSurfaceGetWidth(surface) : IOSurfaceGetHeight(surface);
        int32_t width = ((int32_t)(uprightWidth * scale) + 1) & ~1;
        int32_t height = ((int32_t)(uprightHeight * scale) + 1) & ~1;
        if (ensureSession(width, height)) forceKey = YES;
        if (!announced) {
          fprintf(stderr, "ready %dx%d\n", width, height);
          announced = YES;
        }
        CVPixelBufferRef source = NULL, copy = NULL;
        if (CVPixelBufferCreateWithIOSurface(NULL, surface, NULL, &source) != kCVReturnSuccess) return;
        CVPixelBufferPoolCreatePixelBuffer(NULL, VTCompressionSessionGetPixelBufferPool(session), &copy);
        // Copy (turn, scale) first so the encoder never reads a framebuffer the simulator is redrawing. The
        // rotation session does not scale or convert pixel formats, so it writes the encoder's buffer directly
        // only when sizes match; otherwise it goes through a full-size upright buffer in the framebuffer's format.
        BOOL copied = NO;
        if (copy && !angle) {
          copied = VTPixelTransferSessionTransferImage(transfer, source, copy) == noErr;
        } else if (copy) {
          BOOL sameShape = (size_t)width == uprightWidth && (size_t)height == uprightHeight &&
                           CVPixelBufferGetPixelFormatType(copy) == CVPixelBufferGetPixelFormatType(source);
          if (sameShape) {
            copied = rotate(source, copy, angle);
          } else {
            CVPixelBufferRef upright = createUprightBuffer(uprightWidth, uprightHeight, CVPixelBufferGetPixelFormatType(source));
            copied = upright && rotate(source, upright, angle) && VTPixelTransferSessionTransferImage(transfer, upright, copy) == noErr;
            if (upright) CVPixelBufferRelease(upright);
          }
        }
        if (copied) {
          NSDictionary *options = forceKey ? @{(id)kVTEncodeFrameOptionKey_ForceKeyFrame : @YES} : nil;
          forceKey = NO;
          CMTime pts = CMTimeMake((int64_t)(hostSeconds() * 1e6), 1000000);
          VTCompressionSessionEncodeFrame(session, copy, pts, kCMTimeInvalid, (__bridge CFDictionaryRef)options, NULL, NULL);
        }
        if (copy) CVPixelBufferRelease(copy);
        CVPixelBufferRelease(source);
      }
    };

    // A new simulator frame (or a keyframe request): encode now, or, if the last encode was under 1/fps ago,
    // once at the end of that interval with whatever is newest by then, so the last frame of a motion is never lost.
    void (^frameArrived)(void) = ^{
      double wait = lastEncodeAt + minInterval - hostSeconds();
      if (wait <= 0) {
        encodeNow();
        return;
      }
      if (trailingScheduled) return;
      trailingScheduled = YES;
      dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(wait * NSEC_PER_SEC)), queue, ^{
        trailingScheduled = NO;
        encodeNow();
      });
    };

    // Callback blocks take no parameters on purpose: extra arguments from CoreSimulator are ignored safely.
    MSG(void, id, SEL, NSUUID *, dispatch_queue_t, id, id, id)(
        screen,
        NSSelectorFromString(@"registerScreenCallbacksWithUUID:callbackQueue:frameCallback:surfacesChangedCallback:propertiesChangedCallback:"),
        [NSUUID UUID], queue, ^{ frameArrived(); }, ^{ frameArrived(); }, ^{ frameArrived(); });
    dispatch_async(queue, frameArrived);  // a still screen still produces its first keyframe

    // Exit once the simulator is no longer booted (shut down by another tool) so the caller can react.
    dispatch_source_t stateCheck = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, queue);
    dispatch_source_set_timer(stateCheck, dispatch_time(DISPATCH_TIME_NOW, NSEC_PER_SEC), NSEC_PER_SEC, NSEC_PER_SEC / 10);
    dispatch_source_set_event_handler(stateCheck, ^{
      id state = call0(device, @"stateString");
      if ([state isKindOfClass:NSString.class] && ![state isEqualToString:@"Booted"]) {
        fail([NSString stringWithFormat:@"Simulator %@ is no longer booted (%@)", udid, state]);
      }
    });
    dispatch_resume(stateCheck);

    dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
      char line[128];
      while (fgets(line, sizeof line, stdin)) {
        if (strncmp(line, "keyframe", 8) == 0) {
          dispatch_async(queue, ^{
            forceKey = YES;
            frameArrived();
          });
        }
      }
      exit(0);  // parent closed stdin or exited
    });

    dispatch_main();
  }
}
