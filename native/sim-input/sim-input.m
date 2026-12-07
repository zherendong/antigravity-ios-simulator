// sim-input: delivers touches to a booted iOS Simulator from inside it.
//
// Built for the iOS Simulator and started with `xcrun simctl spawn <udid> <path>/sim-input`. Simulator programs
// carry their entitlements in a __TEXT,__entitlements section; this one embeds the HID client entitlements
// (entitlements.plist) that allow it to dispatch events into the simulator's HID event system.
//
// Touches are dispatched through an admin HID event system client and attributed to the main display's
// "CoreDevice touchscreen" service, which the simulator's dtuhidd creates once a CoreDevice input client (for
// example AXe's input broker) has used it: the system delivers touches only from a touchscreen it trusts. Each
// touch has the same structure dtuhidd sends: a finger collection event with one finger contact.
//
// stdin:  one command per line: "down x y", "move x y", "up x y", with x and y normalized to 0..1 in the main
//         display's portrait coordinates. The program exits when stdin closes.
// stdout: "touchscreen yes" or "touchscreen no" at start and whenever that changes (re-checked every second),
//         so the caller knows whether to send touches here or use another input path.

#import <Foundation/Foundation.h>
#import <objc/message.h>
#include <dlfcn.h>
#include <mach/mach_time.h>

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
};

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
static uint64_t touchscreen;  // sender ID of the main display's CoreDevice touchscreen, 0 if none
static int reported = -1;

static void refreshTouchscreen(void) {
  uint64_t found = 0;
  NSString *wanted = [NSString stringWithFormat:@"CoreDevice touchscreen(%@)", mainDisplay];
  for (id service in MSG(id, id, SEL)(monitor, NSSelectorFromString(@"services"))) {
    id product = MSG(id, id, SEL, id)(service, NSSelectorFromString(@"propertyForKey:"), @"Product");
    if (![[product description] isEqualToString:wanted]) continue;
    uint64_t sid = MSG(unsigned long long, id, SEL)(service, NSSelectorFromString(@"serviceID"));
    if (sid > found) found = sid;  // the newest one if dtuhidd registered several
  }
  touchscreen = found;
  int now = found ? 1 : 0;
  if (now != reported) {
    reported = now;
    printf("touchscreen %s\n", now ? "yes" : "no");
  }
}

static void sendTouch(double x, double y, uint32_t mask, BOOL touching) {
  if (!touchscreen) return;
  uint64_t t = mach_absolute_time();
  IOHIDEventRef collection = CreateFinger(kCFAllocatorDefault, t, kCollectionIndex, 1, mask, x, y, 0, 0, 0, touching, touching, 0);
  SetInteger(collection, kFieldIsDisplayIntegrated, 1);
  IOHIDEventRef finger = CreateFinger(kCFAllocatorDefault, t, 1, 2, mask, x, y, 0, 0, 0, touching, touching, 0);
  SetInteger(finger, kFieldIsDisplayIntegrated, 1);
  SetFloat(finger, kFieldQuality, 1.5);
  SetFloat(finger, kFieldDensity, 1.5);
  SetFloat(finger, kFieldIrregularity, 0);
  SetFloat(finger, kFieldMajorRadius, 4.6);
  SetFloat(finger, kFieldMinorRadius, 3.8);
  AppendEvent(collection, finger, 0);
  SetSenderID(collection, touchscreen);
  ClientDispatch(dispatcher, collection);
  if (getenv("SIM_INPUT_DEBUG")) fprintf(stderr, "sent mask=%u touching=%d x=%.3f y=%.3f sender=%llu\n", mask, touching, x, y, touchscreen);
  CFRelease(finger);
  CFRelease(collection);
}

int main(int argc, char **argv) {
  @autoreleasepool {
    setvbuf(stdout, NULL, _IOLBF, 0);
    void *iokit = dlopen("/System/Library/Frameworks/IOKit.framework/IOKit", RTLD_NOW);
    dlopen("/System/Library/PrivateFrameworks/HID.framework/HID", RTLD_NOW);
    dlopen("/System/Library/Frameworks/QuartzCore.framework/QuartzCore", RTLD_NOW);
    CreateFinger = dlsym(iokit, "IOHIDEventCreateDigitizerFingerEvent");
    AppendEvent = dlsym(iokit, "IOHIDEventAppendEvent");
    SetInteger = dlsym(iokit, "IOHIDEventSetIntegerValue");
    SetFloat = dlsym(iokit, "IOHIDEventSetFloatValue");
    SetSenderID = dlsym(iokit, "IOHIDEventSetSenderID");
    ClientCreate = dlsym(iokit, "IOHIDEventSystemClientCreateWithType");
    ClientDispatch = dlsym(iokit, "IOHIDEventSystemClientDispatchEvent");
    if (!CreateFinger || !AppendEvent || !SetInteger || !SetFloat || !SetSenderID || !ClientCreate || !ClientDispatch) {
      fprintf(stderr, "sim-input: IOKit HID event functions are missing\n");
      return 1;
    }
    id display = MSG(id, Class, SEL)(NSClassFromString(@"CADisplay"), NSSelectorFromString(@"mainDisplay"));
    mainDisplay = [MSG(id, id, SEL)(display, NSSelectorFromString(@"uniqueId")) description];
    monitor = MSG(id, id, SEL, NSInteger)([NSClassFromString(@"HIDEventSystemClient") alloc], NSSelectorFromString(@"initWithType:"), 1 /* monitor */);
    if (!mainDisplay || !monitor) {
      fprintf(stderr, "sim-input: could not open the HID event system or find the main display\n");
      return 1;
    }
    MSG(void, id, SEL, id)(monitor, NSSelectorFromString(@"setMatching:"), @{ @"PrimaryUsagePage" : @0x0D, @"PrimaryUsage" : @0x04 });
    MSG(void, id, SEL, id)(monitor, NSSelectorFromString(@"setEventHandler:"), ^(id service, id event) {});
    MSG(void, id, SEL, id)(monitor, NSSelectorFromString(@"setDispatchQueue:"), dispatch_get_main_queue());
    MSG(void, id, SEL)(monitor, NSSelectorFromString(@"activate"));
    refreshTouchscreen();
    dispatcher = ClientCreate(kCFAllocatorDefault, 0 /* admin */, NULL);
    if (!dispatcher) {
      fprintf(stderr, "sim-input: could not create the HID dispatch client\n");
      return 1;
    }
    [NSTimer scheduledTimerWithTimeInterval:1.0 repeats:YES block:^(NSTimer *timer) { refreshTouchscreen(); }];

    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INTERACTIVE, 0), ^{
      char line[128];
      while (fgets(line, sizeof line, stdin)) {
        char command[8];
        double x, y;
        if (sscanf(line, "%7s %lf %lf", command, &x, &y) != 3) continue;
        x = MAX(0, MIN(1, x));
        y = MAX(0, MIN(1, y));
        int kind = !strcmp(command, "down") ? 1 : !strcmp(command, "move") ? 2 : !strcmp(command, "up") ? 3 : 0;
        dispatch_async(dispatch_get_main_queue(), ^{
          if (kind == 1) {
            if (!touchscreen) refreshTouchscreen();
            sendTouch(x, y, kEventRange | kEventTouch, YES);
          } else if (kind == 2) {
            sendTouch(x, y, kEventPosition, YES);
          } else if (kind == 3) {
            sendTouch(x, y, kEventRange | kEventTouch, NO);
          }
        });
      }
      exit(0);  // the caller closed stdin or went away
    });
    CFRunLoopRun();  // services the HID clients' run-loop sources and the main queue
  }
  return 0;
}
