// sim-input: delivers touches, keys, hardware buttons and rotation to a booted iOS Simulator from inside it.
//
// Built for the iOS Simulator and started with `xcrun simctl spawn <udid> <path>/sim-input`. Simulator programs
// carry their entitlements in a __TEXT,__entitlements section; this one embeds the HID client entitlements
// (entitlements.plist) that allow it to dispatch events into the simulator's HID event system.
//
// Events are dispatched through an admin HID event system client and attributed to the simulator's
// "CoreDevice" services (a touchscreen per display, a keyboard, and the main screen's buttons): the system
// accepts input only from services it trusts. The simulator's dtuhidd (an on-demand launchd daemon) creates those
// services for each client session on its com.apple.coredevice.feature.remote.hid.digitizer service and removes
// them when the session ends, so this program keeps a session open for as long as it runs; no other input
// tool is needed. Each touch has the structure dtuhidd sends: a finger collection event with one finger contact.
// Keys are keyboard-page (0x07) events from the keyboard service, and any other text is a Unicode event from
// the same service, which the focused text field inserts as typed (any script, emoji); Home, Lock and Siri
// are consumer-page (0x0C) keys (Menu 0x40, Power 0x30, Voice Command 0xCF) from the buttons service.
//
// A touch that starts at the screen's edge carries the FromEdgeTip digitizer flag on all its events, as a
// device's touchscreen reports it: the system gestures (home, app switcher, Notification Center, Control
// Center) answer only touches marked that way.
//
// Rotation sets the simulated device orientation with BackBoardServices'
// BKSHIDServicesSetDeviceOrientationForAutomation (allowed by the com.apple.backboardd.setDeviceOrientation
// entitlement), the call CoreSimulator's own orientation control server makes. The app on screen then rotates
// if it supports that orientation. The device orientation is watched with BackBoardServices' BKSAccelerometer
// (passive orientation events) and the interface orientation with FrontBoardServices' FBSOrientationObserver,
// so rotations made by other tools are reported too. Touch coordinates stay in the panel's portrait layout
// whatever the orientation.
//
// Apps load their accessibility support, which element readers such as sim-ax query, only while the system's
// application accessibility setting is on (as it is under VoiceOver, Accessibility Inspector or UI tests); an app
// started while it is off answers with an empty element until it is turned on. "accessibility on" turns the
// setting on through libAccessibility's _AXSApplicationAccessibilitySetEnabled, and the helper turns it back off
// when it exits. Apps keep what they loaded. A preference in the helper's own domain records that the helper
// turned the setting on, so a later run restores it if this one was killed.
//
// stdin:  one command per line: "down x y [edge]", "move x y", "up x y", with x and y normalized to 0..1 in the
//         main display's portrait coordinates and "edge" marking a touch that starts at the screen's edge; "key U D" with U a keyboard-page HID usage and D 1 for down or 0 for
//         up (sent at least 8 ms apart, in order); "text B64" with B64 the base64 of UTF-8 text to insert;
//         "button home|lock|siri [HOLD_MS]" (held 50 ms unless given;
//         Siri answers a press of about a second, as on a device); or "orient N" with N a
//         UIDeviceOrientation (1 portrait, 2 upside down, 3 landscape left, 4 landscape right); or
//         "accessibility on"; "down2 x1 y1 x2 y2", "move2 ...", "up2 ..." for two fingers at once (pinches and
//         two-finger drags), in the same coordinates; or "hinge DEGREES [MS]" to fold a foldable to DEGREES (0 closed,
//         180 open) over MS milliseconds (500 unless given; a newer hinge command takes over from one still moving);
//         or "screen cover|inner" to send touches to a foldable's cover or inner screen (the caller reads which one
//         is lit). The program exits when stdin closes or on SIGTERM.
// stdout: "touchscreen yes|no", "keyboard yes|no" and "buttons yes|no" at start and whenever they change
//         (re-checked every second), so the caller knows whether to send input here or use another path; and
//         "device N" with N the UIDeviceOrientation and "orientation N" with N the UIInterfaceOrientation of
//         the app on screen, at start and whenever they change. Both use UIKit's numbering: 1 portrait,
//         2 upside down, 3 landscape with the top of the device on the left, 4 with the top on the right.
//         "accessibility yes|no" answers "accessibility on": whether the setting is now on.
//         On a foldable (two built-in displays, such as the iPhone Duo): "fold yes|no" says whether the hinge can be
//         moved from here, and "hinge N" is CoreMotion's hinge angle in degrees as it changes. Readings trail a
//         moving hinge, and SpringBoard picks the screen it uses from how the hinge moves, not from the angle alone,
//         so the angle does not say which screen is lit.
//
// Folding sends the device-control message a hinge slider sends, {provider: com.apple.Virtualization.VirtualMachines,
// type: range, value: degrees, source: hinge-slider-control}, serialized by IOKit, as a vendor-defined event
// (page 0xFF61, usage 0x5B) from the session's "CoreDevice avpCustom" service. CoreMotion (locationd) takes it as
// the hinge angle and SpringBoard moves its interface between the displays. The angle is read back from CoreMotion's
// hinge service (CoreMotion_DeviceStateRelay_Crane): its latest event when the helper starts, then each change.

#import <Foundation/Foundation.h>
#import <objc/message.h>
#include <dlfcn.h>
#include <mach/mach_time.h>
#include <math.h>
#include <signal.h>
#include <unistd.h>
#include <xpc/xpc.h>

#define MSG(ret, ...) ((ret(*)(__VA_ARGS__))objc_msgSend)

typedef struct __IOHIDEvent *IOHIDEventRef;
typedef struct __IOHIDEventSystemClient *IOHIDEventSystemClientRef;

enum {
  kEventRange = 1 << 0,
  kEventTouch = 1 << 1,
  kEventPosition = 1 << 2,
  // IOHIDEventField values for digitizer events (IOHIDFamily): base 11 << 16.
  kFieldIsDisplayIntegrated = 0xB0019,
  kFieldQuality = 0xB0011,
  kFieldDensity = 0xB0012,
  kFieldIrregularity = 0xB0013,
  kFieldMajorRadius = 0xB0014,
  kFieldMinorRadius = 0xB0015,
  kCollectionIndex = 0x400002,
  kEventFromEdgeTip = 1 << 11,  // IOHIDDigitizerEventMask
};

static uint32_t touchFlags;  // extra digitizer flags for the touch in progress (kEventFromEdgeTip or 0)

static IOHIDEventRef (*CreateKeyboard)(CFAllocatorRef, uint64_t, uint32_t, uint32_t, Boolean, uint32_t);
static IOHIDEventRef (*CreateUnicode)(CFAllocatorRef, uint64_t, const uint8_t *, uint32_t, uint32_t /* 0: UTF-8 */, uint32_t);
static IOHIDEventRef (*CreateFinger)(CFAllocatorRef, uint64_t, uint32_t, uint32_t, uint32_t, double, double, double, double, double, Boolean, Boolean, uint32_t);
static void (*AppendEvent)(IOHIDEventRef, IOHIDEventRef, uint32_t);
static void (*SetInteger)(IOHIDEventRef, uint32_t, long);
static void (*SetFloat)(IOHIDEventRef, uint32_t, double);
static void (*SetSenderID)(IOHIDEventRef, uint64_t);
static IOHIDEventSystemClientRef (*ClientCreate)(CFAllocatorRef, int, CFDictionaryRef);
static void (*ClientDispatch)(IOHIDEventSystemClientRef, IOHIDEventRef);

static IOHIDEventSystemClientRef dispatcher;
static id monitor;
static NSString *mainDisplay;
// Folding (a foldable such as the iPhone Duo; see the header). The inner display is a second built-in display; the
// session's avpCustom service carries device controls; CoreMotion's "Crane" relay reports the hinge angle.
static NSString *innerDisplay;
static uint64_t customService;
static double hingeAngle = 0;     // degrees; read from CoreMotion when its hinge service appears
static double sentHinge = -1;     // the last angle this helper sent, where its next move starts (-1 before any)
static volatile double lastHingeStepAt;  // system uptime of this helper's last hinge step
static volatile int hingeMove;    // bumped by each hinge command, so a newer one stops an older sweep
static dispatch_queue_t hingeQueue;
static BOOL hingeKnown;
static CFTypeRef (*CopyServiceEvent)(CFTypeRef, uint32_t, CFTypeRef, uint32_t);
static double reportedHinge = -1;
static BOOL innerActive;
static int reportedFold = -1;
static uint32_t (*IOHIDEventGetTypeFn)(IOHIDEventRef);
static IOHIDEventRef (*CreateVendor)(CFAllocatorRef, uint64_t, uint32_t, uint32_t, uint32_t, const uint8_t *, CFIndex, uint32_t);
static CFDataRef (*SerializeCF)(CFTypeRef, CFOptionFlags);
static uint64_t touchscreen;  // sender ID of the main display's CoreDevice touchscreen, 0 if none
static uint64_t buttons;      // sender ID of the CoreDevice mainScreenButtons service, 0 if none
static uint64_t keyboard;     // sender ID of the CoreDevice keyboard service, 0 if none
static int reportedTouchscreen = -1, reportedButtons = -1, reportedKeyboard = -1;

// --- the dtuhidd session that keeps the CoreDevice services alive ---

static const char *kSessionService = "com.apple.coredevice.feature.remote.hid.digitizer";
static xpc_connection_t (*CreateMachService)(const char *, dispatch_queue_t, uint64_t);  // unavailable in iOS headers
static xpc_connection_t session;

static void openSession(void) {
  if (!CreateMachService) return;
  xpc_connection_t connection = CreateMachService(kSessionService, dispatch_get_main_queue(), 0);
  session = connection;
  xpc_connection_set_event_handler(connection, ^(xpc_object_t event) {
    if (connection != session || xpc_get_type(event) != XPC_TYPE_ERROR) return;
    if (event == XPC_ERROR_CONNECTION_INTERRUPTED) {
      // dtuhidd exited (it is launched on demand); a message reconnects and starts a new session.
      xpc_connection_send_message(connection, xpc_dictionary_create(NULL, NULL, 0));
    } else {
      session = NULL;
      dispatch_after(dispatch_time(DISPATCH_TIME_NOW, NSEC_PER_SEC), dispatch_get_main_queue(), ^{ openSession(); });
    }
  });
  xpc_connection_resume(connection);
  xpc_connection_send_message(connection, xpc_dictionary_create(NULL, NULL, 0));  // the first message starts the session
}
static void (*SetDeviceOrientation)(int);  // NULL if BackBoardServices lacks it
static id orientationObserver;             // FBSOrientationObserver, nil if unavailable
static long long reportedOrientation = -1, reportedDeviceOrientation = -1;
static id accelerometer;  // BKSAccelerometer, nil if unavailable

static void reportOrientation(long long orientation) {
  if (orientation < 1 || orientation > 4 || orientation == reportedOrientation) return;
  reportedOrientation = orientation;
  printf("orientation %lld\n", orientation);
}

// Face up, face down and unknown keep the last upright orientation, as the system does.
static void reportDeviceOrientation(long long orientation) {
  if (orientation < 1 || orientation > 4 || orientation == reportedDeviceOrientation) return;
  reportedDeviceOrientation = orientation;
  printf("device %lld\n", orientation);
}

static void pollDeviceOrientation(void) {
  if (accelerometer) reportDeviceOrientation(MSG(long long, id, SEL)(accelerometer, NSSelectorFromString(@"currentDeviceOrientation")));
}

@interface SimInputAccelerometerDelegate : NSObject
@end
@implementation SimInputAccelerometerDelegate
- (void)accelerometer:(id)sender didChangeDeviceOrientation:(long long)orientation {
  dispatch_async(dispatch_get_main_queue(), ^{ reportDeviceOrientation(orientation); });
}
@end
static SimInputAccelerometerDelegate *accelerometerDelegate;

static void report(const char *name, uint64_t sender, int *reported) {
  int now = sender ? 1 : 0;
  if (now == *reported) return;
  *reported = now;
  printf("%s %s\n", name, now ? "yes" : "no");
}

// Several sessions (this one, other input tools) can each have a set of services; the oldest is kept, since
// this program's own session lasts while short-lived ones come and go.
static void hingeMoved(double degrees);

static void refreshServices(void) {
  uint64_t foundTouchscreen = 0, foundButtons = 0, foundKeyboard = 0, foundCustom = 0;
  double knownAngle = -1;
  // Touches go to the touchscreen of the screen in use: a foldable's inner one when the caller says it is lit.
  NSString *wantedTouchscreen = [NSString stringWithFormat:@"CoreDevice touchscreen(%@)", innerActive && innerDisplay ? innerDisplay : mainDisplay];
  for (id service in MSG(id, id, SEL)(monitor, NSSelectorFromString(@"services"))) {
    NSString *product = [MSG(id, id, SEL, id)(service, NSSelectorFromString(@"propertyForKey:"), @"Product") description];
    uint64_t sid = MSG(unsigned long long, id, SEL)(service, NSSelectorFromString(@"serviceID"));
    uint64_t *slot = [product isEqualToString:wantedTouchscreen] ? &foundTouchscreen
                     : [product isEqualToString:@"CoreDevice mainScreenButtons"] ? &foundButtons
                     : [product isEqualToString:@"CoreDevice keyboard"] ? &foundKeyboard
                     : [product isEqualToString:@"CoreDevice avpCustom"] ? &foundCustom : NULL;
    // How far a foldable is open now: the latest event of CoreMotion's hinge service (until then, hinge events).
    if (!hingeKnown && CopyServiceEvent && [product isEqualToString:@"CoreMotion_DeviceStateRelay_Crane"]) {
      hingeKnown = YES;
      CFTypeRef latest = CopyServiceEvent((__bridge CFTypeRef)service, 44, NULL, 0);
      if (latest) {
        knownAngle = MSG(double, id, SEL)((__bridge id)latest, NSSelectorFromString(@"hingeAngleAngleDegrees"));
        CFRelease(latest);
      }
    }
    if (slot && (*slot == 0 || sid < *slot)) *slot = sid;
  }
  touchscreen = foundTouchscreen;
  buttons = foundButtons;
  keyboard = foundKeyboard;
  customService = foundCustom;
  report("touchscreen", touchscreen, &reportedTouchscreen);
  report("keyboard", keyboard, &reportedKeyboard);
  report("buttons", buttons, &reportedButtons);
  report("fold", innerDisplay && customService ? customService : 0, &reportedFold);
  if (knownAngle >= 0) hingeMoved(knownAngle);
}

// Touches go to the inner screen's touchscreen while the caller says it is the one lit.
static void useScreen(BOOL inner) {
  if (inner == innerActive || (inner && !innerDisplay)) return;
  innerActive = inner;
  refreshServices();
}

static void hingeMoved(double degrees) {
  hingeAngle = degrees;
  // Readings that still disagree with the angle this helper last sent, seconds after its last step (readings trail a
  // move by up to a few), mean something else moved the hinge (Simulator's own control, another tool): the next move
  // starts where the hinge is, instead of jumping back to where this helper left it first, which SpringBoard may
  // take for a fold.
  if (sentHinge >= 0 && fabs(degrees - sentHinge) >= 3 && NSProcessInfo.processInfo.systemUptime - lastHingeStepAt > 3) {
    sentHinge = -1;
  }
  if (fabs(degrees - reportedHinge) >= 1 || ((degrees == 0 || degrees == 180) && degrees != reportedHinge)) {
    reportedHinge = degrees;
    printf("hinge %.0f\n", degrees);
  }
}

// Sends the hinge to `target` degrees as a device-control message from the session's avpCustom service, the way a
// hinge slider does: {provider: com.apple.Virtualization.VirtualMachines, type: range, value, source:
// hinge-slider-control}, serialized by IOKit, in steps about 15 ms apart over `ms` milliseconds. Runs on its own
// queue; a newer hinge command stops it where it is and moves on from there.
static void sendHinge(double target, double ms) {
  int move = ++hingeMove;
  dispatch_async(hingeQueue, ^{
    if (!customService || !CreateVendor || !SerializeCF) return;
    double from = sentHinge >= 0 ? sentHinge : hingeAngle;
    int steps = MAX(1, (int)(ms / 15));
    for (int i = 1; i <= steps && move == hingeMove; i++) {
      double value = from + (target - from) * i / steps;
      NSDictionary *message = @{@"provider": @"com.apple.Virtualization.VirtualMachines", @"type": @"range", @"value": @(value),
                                @"source": @"hinge-slider-control"};
      CFDataRef data = SerializeCF((__bridge CFTypeRef)message, 1 /* binary */);
      if (!data) return;
      // Dispatched from the main queue, like every other event this helper sends; only the waits happen here.
      dispatch_sync(dispatch_get_main_queue(), ^{
        IOHIDEventRef event = CreateVendor(kCFAllocatorDefault, mach_absolute_time(), 0xFF61, 0x5B, 0, CFDataGetBytePtr(data), CFDataGetLength(data), 1 /* absolute */);
        SetSenderID(event, customService);
        ClientDispatch(dispatcher, event);
        CFRelease(event);
      });
      CFRelease(data);
      sentHinge = value;
      lastHingeStepAt = NSProcessInfo.processInfo.systemUptime;
      if (i < steps) usleep(15000);
    }
  });
}

// options: kIOHIDEventOptionIsBuiltIn (0x10) marks the main screen's buttons as built in, as dtuhidd does;
// Siri ignores a button press without it.
static void dispatchKey(uint64_t sender, uint32_t page, uint32_t usage, BOOL down, uint32_t options) {
  if (!sender) return;
  IOHIDEventRef key = CreateKeyboard(kCFAllocatorDefault, mach_absolute_time(), page, usage, down, options);
  SetSenderID(key, sender);
  ClientDispatch(dispatcher, key);
  CFRelease(key);
}

static void insertText(NSData *utf8) {
  if (!keyboard) refreshServices();
  if (!keyboard || !CreateUnicode || utf8.length == 0) return;
  IOHIDEventRef text = CreateUnicode(kCFAllocatorDefault, mach_absolute_time(), utf8.bytes, (uint32_t)utf8.length, 0, 0);
  SetSenderID(text, keyboard);
  ClientDispatch(dispatcher, text);
  CFRelease(text);
}

static void pressButton(uint32_t usage, unsigned holdMs) {
  refreshServices();
  uint64_t sender = buttons;
  dispatchKey(sender, 0x0C, usage, YES, 0x10);
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)holdMs * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{
    dispatchKey(sender, 0x0C, usage, NO, 0x10);
  });
}

// One touch event: a finger collection with one child per finger (one, or two for pinches and two-finger drags).
static void sendFingers(const double *xs, const double *ys, int count, uint32_t mask, BOOL touching) {
  if (!touchscreen) return;
  uint64_t t = mach_absolute_time();
  IOHIDEventRef collection = CreateFinger(kCFAllocatorDefault, t, kCollectionIndex, 1, mask, xs[0], ys[0], 0, 0, 0, touching, touching, 0);
  SetInteger(collection, kFieldIsDisplayIntegrated, 1);
  for (int i = 0; i < count; i++) {
    IOHIDEventRef finger = CreateFinger(kCFAllocatorDefault, t, i + 1, i + 2, mask, xs[i], ys[i], 0, 0, 0, touching, touching, 0);
    SetInteger(finger, kFieldIsDisplayIntegrated, 1);
    SetFloat(finger, kFieldQuality, 1.5);
    SetFloat(finger, kFieldDensity, 1.5);
    SetFloat(finger, kFieldIrregularity, 0);
    SetFloat(finger, kFieldMajorRadius, 4.6);
    SetFloat(finger, kFieldMinorRadius, 3.8);
    AppendEvent(collection, finger, 0);
    CFRelease(finger);
  }
  SetSenderID(collection, touchscreen);
  ClientDispatch(dispatcher, collection);
  if (getenv("SIM_INPUT_DEBUG")) fprintf(stderr, "sent mask=%u touching=%d fingers=%d x=%.3f y=%.3f sender=%llu\n", mask, touching, count, xs[0], ys[0], touchscreen);
  CFRelease(collection);
}

static void sendTouch(double x, double y, uint32_t mask, BOOL touching) {
  sendFingers(&x, &y, 1, mask, touching);
}

static int (*AppAccessibilityEnabled)(void);
static void (*SetAppAccessibilityEnabled)(int);
static NSString *const kTurnedOnAccessibilityKey = @"TurnedOnApplicationAccessibility";
static BOOL turnedOnAccessibility;

static void enableAppAccessibility(void) {
  if (!AppAccessibilityEnabled || !SetAppAccessibilityEnabled) {
    printf("accessibility no\n");
    return;
  }
  if (!AppAccessibilityEnabled()) {
    SetAppAccessibilityEnabled(1);
    turnedOnAccessibility = YES;
    [NSUserDefaults.standardUserDefaults setBool:YES forKey:kTurnedOnAccessibilityKey];
    [NSUserDefaults.standardUserDefaults synchronize];
  }
  printf("accessibility %s\n", AppAccessibilityEnabled() ? "yes" : "no");
}

// Turns the setting back off if this helper (or an earlier run that was killed) turned it on.
static void restoreAppAccessibility(void) {
  if (!turnedOnAccessibility) return;
  turnedOnAccessibility = NO;
  SetAppAccessibilityEnabled(0);
  [NSUserDefaults.standardUserDefaults removeObjectForKey:kTurnedOnAccessibilityKey];
  [NSUserDefaults.standardUserDefaults synchronize];
}

int main(int argc, char **argv) {
  @autoreleasepool {
    setvbuf(stdout, NULL, _IOLBF, 0);
    void *libAccessibility = dlopen("/usr/lib/libAccessibility.dylib", RTLD_NOW);
    AppAccessibilityEnabled = libAccessibility ? dlsym(libAccessibility, "_AXSApplicationAccessibilityEnabled") : NULL;
    SetAppAccessibilityEnabled = libAccessibility ? dlsym(libAccessibility, "_AXSApplicationAccessibilitySetEnabled") : NULL;
    if (AppAccessibilityEnabled && SetAppAccessibilityEnabled && [NSUserDefaults.standardUserDefaults boolForKey:kTurnedOnAccessibilityKey]) {
      turnedOnAccessibility = AppAccessibilityEnabled() != 0;
      if (!turnedOnAccessibility) [NSUserDefaults.standardUserDefaults removeObjectForKey:kTurnedOnAccessibilityKey];
    }
    signal(SIGTERM, SIG_IGN);
    dispatch_source_t terminate = dispatch_source_create(DISPATCH_SOURCE_TYPE_SIGNAL, SIGTERM, 0, dispatch_get_main_queue());
    dispatch_source_set_event_handler(terminate, ^{
      restoreAppAccessibility();
      exit(0);
    });
    dispatch_resume(terminate);
    void *iokit = dlopen("/System/Library/Frameworks/IOKit.framework/IOKit", RTLD_NOW);
    dlopen("/System/Library/PrivateFrameworks/HID.framework/HID", RTLD_NOW);
    dlopen("/System/Library/Frameworks/QuartzCore.framework/QuartzCore", RTLD_NOW);
    CreateFinger = dlsym(iokit, "IOHIDEventCreateDigitizerFingerEvent");
    CreateKeyboard = dlsym(iokit, "IOHIDEventCreateKeyboardEvent");
    CreateUnicode = dlsym(iokit, "IOHIDEventCreateUnicodeEvent");
    CreateMachService = dlsym(RTLD_DEFAULT, "xpc_connection_create_mach_service");
    AppendEvent = dlsym(iokit, "IOHIDEventAppendEvent");
    SetInteger = dlsym(iokit, "IOHIDEventSetIntegerValue");
    SetFloat = dlsym(iokit, "IOHIDEventSetFloatValue");
    SetSenderID = dlsym(iokit, "IOHIDEventSetSenderID");
    ClientCreate = dlsym(iokit, "IOHIDEventSystemClientCreateWithType");
    ClientDispatch = dlsym(iokit, "IOHIDEventSystemClientDispatchEvent");
    if (!CreateFinger || !CreateKeyboard || !AppendEvent || !SetInteger || !SetFloat || !SetSenderID || !ClientCreate || !ClientDispatch) {
      fprintf(stderr, "sim-input: IOKit HID event functions are missing\n");
      return 1;
    }
    id display = MSG(id, Class, SEL)(NSClassFromString(@"CADisplay"), NSSelectorFromString(@"mainDisplay"));
    mainDisplay = [MSG(id, id, SEL)(display, NSSelectorFromString(@"uniqueId")) description];
    // A foldable's inner screen: another built-in display (type 0) with a size, next to the main one.
    for (id other in MSG(id, Class, SEL)(NSClassFromString(@"CADisplay"), NSSelectorFromString(@"displays"))) {
      CGSize size = MSG(CGRect, id, SEL)(other, NSSelectorFromString(@"bounds")).size;
      long long type = [other respondsToSelector:NSSelectorFromString(@"displayType")] ? MSG(long long, id, SEL)(other, NSSelectorFromString(@"displayType")) : -1;
      if (other != display && type == 0 && size.width > 0 && size.height > 0) {
        innerDisplay = [MSG(id, id, SEL)(other, NSSelectorFromString(@"uniqueId")) description];
      }
    }
    CreateVendor = dlsym(iokit, "IOHIDEventCreateVendorDefinedEvent");
    hingeQueue = dispatch_queue_create("sim-input.hinge", DISPATCH_QUEUE_SERIAL);
    IOHIDEventGetTypeFn = dlsym(iokit, "IOHIDEventGetType");
    CopyServiceEvent = dlsym(iokit, "IOHIDServiceClientCopyEvent");
    SerializeCF = dlsym(iokit, "IOCFSerialize");
    monitor = MSG(id, id, SEL, NSInteger)([NSClassFromString(@"HIDEventSystemClient") alloc], NSSelectorFromString(@"initWithType:"), 1 /* monitor */);
    if (!mainDisplay || !monitor) {
      fprintf(stderr, "sim-input: could not open the HID event system or find the main display\n");
      return 1;
    }
    MSG(void, id, SEL, id)(monitor, NSSelectorFromString(@"setMatching:"),
                           @[ @{ @"Transport" : @"CoreDevice" }, @{ @"Product" : @"CoreMotion_DeviceStateRelay_Crane" } ]);
    // CoreMotion's hinge-angle events (type 44) say how far a foldable is open.
    MSG(void, id, SEL, id)(monitor, NSSelectorFromString(@"setEventHandler:"), ^(id service, id event) {
      if ([event respondsToSelector:NSSelectorFromString(@"hingeAngleAngleDegrees")] && IOHIDEventGetTypeFn && IOHIDEventGetTypeFn((__bridge IOHIDEventRef)event) == 44) {
        hingeMoved(MSG(double, id, SEL)(event, NSSelectorFromString(@"hingeAngleAngleDegrees")));
      }
    });
    MSG(void, id, SEL, id)(monitor, NSSelectorFromString(@"setDispatchQueue:"), dispatch_get_main_queue());
    MSG(void, id, SEL)(monitor, NSSelectorFromString(@"activate"));
    openSession();
    refreshServices();
    dispatcher = ClientCreate(kCFAllocatorDefault, 0 /* admin */, NULL);
    if (!dispatcher) {
      fprintf(stderr, "sim-input: could not create the HID dispatch client\n");
      return 1;
    }
    [NSTimer scheduledTimerWithTimeInterval:1.0 repeats:YES block:^(NSTimer *timer) {
      refreshServices();
      pollDeviceOrientation();
    }];

    void *backboard = dlopen("/System/Library/PrivateFrameworks/BackBoardServices.framework/BackBoardServices", RTLD_NOW);
    SetDeviceOrientation = backboard ? dlsym(backboard, "BKSHIDServicesSetDeviceOrientationForAutomation") : NULL;
    dlopen("/System/Library/PrivateFrameworks/FrontBoardServices.framework/FrontBoardServices", RTLD_NOW);
    Class accelerometerClass = NSClassFromString(@"BKSAccelerometer");
    if (accelerometerClass) {
      accelerometer = [[accelerometerClass alloc] init];
      accelerometerDelegate = [SimInputAccelerometerDelegate new];
      MSG(void, id, SEL, id)(accelerometer, NSSelectorFromString(@"setDelegate:"), accelerometerDelegate);
      MSG(void, id, SEL, BOOL)(accelerometer, NSSelectorFromString(@"setPassiveOrientationEvents:"), YES);
      MSG(void, id, SEL, BOOL)(accelerometer, NSSelectorFromString(@"setOrientationEventsEnabled:"), YES);
      pollDeviceOrientation();
    }
    Class observerClass = NSClassFromString(@"FBSOrientationObserver");
    if (observerClass) {
      orientationObserver = [[observerClass alloc] init];
      MSG(void, id, SEL, id)(orientationObserver, NSSelectorFromString(@"setHandler:"), ^(id update) {
        long long orientation = MSG(long long, id, SEL)(update, NSSelectorFromString(@"orientation"));
        dispatch_async(dispatch_get_main_queue(), ^{ reportOrientation(orientation); });
      });
      reportOrientation(MSG(long long, id, SEL)(orientationObserver, NSSelectorFromString(@"activeInterfaceOrientation")));
    }

    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INTERACTIVE, 0), ^{
      char line[1024];
      while (fgets(line, sizeof line, stdin)) {
        if (strncmp(line, "text ", 5) == 0) {
          NSString *encoded = [[NSString stringWithUTF8String:line + 5] stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
          NSData *utf8 = [[NSData alloc] initWithBase64EncodedString:encoded options:0];
          if (utf8) dispatch_sync(dispatch_get_main_queue(), ^{ insertText(utf8); });
          usleep(8000);
          continue;
        }
        int orientation;
        if (sscanf(line, "orient %d", &orientation) == 1) {
          if (SetDeviceOrientation && orientation >= 1 && orientation <= 4) {
            dispatch_async(dispatch_get_main_queue(), ^{ SetDeviceOrientation(orientation); });
          }
          continue;
        }
        unsigned usage, down;
        if (sscanf(line, "key %u %u", &usage, &down) == 2) {
          dispatch_sync(dispatch_get_main_queue(), ^{
            if (!keyboard) refreshServices();
            dispatchKey(keyboard, 0x07, usage, down != 0, 0);
          });
          usleep(8000);  // keep keys apart, as a keyboard does
          continue;
        }
        double hingeTarget, hingeMs = 500;
        if (sscanf(line, "hinge %lf %lf", &hingeTarget, &hingeMs) >= 1) {
          sendHinge(MAX(0, MIN(180, hingeTarget)), MAX(0, MIN(5000, hingeMs)));
          continue;
        }
        if (strncmp(line, "screen ", 7) == 0) {
          BOOL inner = strncmp(line + 7, "inner", 5) == 0;
          dispatch_sync(dispatch_get_main_queue(), ^{ useScreen(inner); });
          continue;
        }
        if (strncmp(line, "accessibility on", 16) == 0) {
          dispatch_sync(dispatch_get_main_queue(), ^{ enableAppAccessibility(); });
          continue;
        }
        char button[16];
        unsigned holdMs = 50;
        if (sscanf(line, "button %15s %u", button, &holdMs) >= 1) {
          uint32_t buttonUsage = !strcmp(button, "home") ? 0x40 : !strcmp(button, "lock") ? 0x30 : !strcmp(button, "siri") ? 0xCF : 0;
          unsigned hold = MIN(holdMs, 10000u);
          if (buttonUsage) dispatch_async(dispatch_get_main_queue(), ^{ pressButton(buttonUsage, hold); });
          continue;
        }
        double x1, y1, x2, y2;
        char command2[8];
        int kind2 = 0;
        if (sscanf(line, "%7s %lf %lf %lf %lf", command2, &x1, &y1, &x2, &y2) == 5) {
          kind2 = !strcmp(command2, "down2") ? 1 : !strcmp(command2, "move2") ? 2 : !strcmp(command2, "up2") ? 3 : 0;
        }
        if (kind2) {
          int kind = kind2;
          double ax = MAX(0, MIN(1, x1)), ay = MAX(0, MIN(1, y1)), bx = MAX(0, MIN(1, x2)), by = MAX(0, MIN(1, y2));
          dispatch_async(dispatch_get_main_queue(), ^{
            double xs[2] = {ax, bx}, ys[2] = {ay, by};
            if (kind == 1) refreshServices();
            if (kind == 1) sendFingers(xs, ys, 2, kEventRange | kEventTouch, YES);
            else if (kind == 2) sendFingers(xs, ys, 2, kEventPosition, YES);
            else if (kind == 3) sendFingers(xs, ys, 2, kEventRange | kEventTouch, NO);
          });
          continue;
        }
        char command[8], option[8] = "";
        double x, y;
        if (sscanf(line, "%7s %lf %lf %7s", command, &x, &y, option) < 3) continue;
        BOOL edge = strcmp(option, "edge") == 0;
        x = MAX(0, MIN(1, x));
        y = MAX(0, MIN(1, y));
        int kind = !strcmp(command, "down") ? 1 : !strcmp(command, "move") ? 2 : !strcmp(command, "up") ? 3 : 0;
        dispatch_async(dispatch_get_main_queue(), ^{
          if (kind == 1) {
            refreshServices();  // a session's services can go away; take the current ones for each gesture
            touchFlags = edge ? kEventFromEdgeTip : 0;
            sendTouch(x, y, kEventRange | kEventTouch | touchFlags, YES);
          } else if (kind == 2) {
            sendTouch(x, y, kEventPosition | touchFlags, YES);
          } else if (kind == 3) {
            sendTouch(x, y, kEventRange | kEventTouch | touchFlags, NO);
            touchFlags = 0;
          }
        });
      }
      dispatch_sync(dispatch_get_main_queue(), ^{ restoreAppAccessibility(); });
      exit(0);  // the caller closed stdin or went away
    });
    CFRunLoopRun();  // services the HID clients' run-loop sources and the main queue
  }
  return 0;
}
