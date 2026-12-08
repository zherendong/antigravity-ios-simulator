# How it works

## Parts

```text
Antigravity (or another MCP Apps host)
  ├── agent chat  ── stdio MCP ──────────────┐
  └── side pane   ── postMessage ────────────┤ (MCP tool calls, proxied by the host)
                  ── ws://127.0.0.1:<port> ──┤ (video, touch, logs)
                                             ▼
                            scripts/launch.mjs (launcher)
                                             │ stdio MCP
                                             ▼
                            dist/server/index.js (MCP server)
                              ├── SimulatorWsHub: pane connections, video or image frames, touch, logs
                              ├── sim-stream (macOS helper): screen buffer → H.264
                              ├── sim-input (runs inside the simulator): touch, keys, buttons, rotation, folding
                              ├── sim-ax (macOS helper): the element tree, screenshots, each model's screen and frame
                              ├── InteractionCoordinator: keeps pane input and agent steps apart
                              └── SimulatorBackend
                                   ├── SimctlBackend: xcrun simctl only
                                   ├── AxeBackend: adds AXe for input and the element tree
                                   └── MockBackend: demo mode and tests
```

- **The pane** (`src/ui`, built into one file, `dist/ui/app.html`) is the MCP App view. It talks to the server through MCP tool calls proxied by the host (`app_*` tools, visible only to the app), and over a loopback WebSocket with a per-server token for live data.
- **The agent tools** are `sim_device`, `sim_inspect`, `sim_interact` and `sim_capture`. Coordinates are logical points (pt) in the app's upright screen, the same space as the element tree.

## Drivers

- **`xcrun simctl`** (always available with Xcode): device lifecycle, app install and launch, deep links, appearance, status bar, location, screenshots and console logs.
- **AXe** (optional): input and the element tree where the native helpers do not run, through one persistent `axe serve` process per simulator. AXe runs one command at a time per simulator across processes, so the plugin never runs a second AXe process for the same simulator. AXe is a separate GPL program used through a subprocess boundary.

## Live video

`native/sim-stream` reads the simulator's screen buffer through CoreSimulator's screen API and encodes it with VideoToolbox (H.264 High profile, no B-frames, low-latency rate control). It encodes each frame the simulator draws as it arrives, up to 120 fps, and nothing while the screen is still. The pane decodes with WebCodecs `VideoDecoder` and draws each frame at its on-screen size with high-quality scaling.

The stream carries the screen's colour as the simulator tags its framebuffer (Display P3 on most iPhones and a foldable's cover, sRGB primaries on the iPhone Duo's inner screen, both with the sRGB transfer function), and the pane draws into Display P3 canvases, so wide-colour screens keep their colours.

H.264 allows at most 2,073,600 macroblocks (16×16 pixels) a second at its highest level, 5.2, and the hardware encoder encodes nothing past it, so a larger screen gets a lower frame rate: an iPad Pro 13-inch (2064×2752) streams at up to 93 fps.

Measured on an iPhone 18 Pro Max simulator (Xcode 27, 1320×2868): encoded frames follow the simulator's own frame timing; a Chromium decoder kept up with app-launch bursts at 60–80 fps; decoded keyframes are about 47 dB PSNR from a lossless screenshot at 24 Mbps; the helper uses a few percent of one CPU core.

Without the helper or a decoder, the pane shows `simctl` screenshot frames; when the host blocks the WebSocket, it polls frames over MCP.

## Input

`native/sim-input` is an iOS Simulator executable started with `xcrun simctl spawn`. Its entitlements (embedded in its `__TEXT,__entitlements` section) let it dispatch HID events through an admin event-system client, attributed to the simulator's "CoreDevice" input services, which the system trusts:

- **The services**: the simulator's `dtuhidd`, an on-demand launchd daemon, creates them (a touchscreen per display, a keyboard, the main screen's buttons) for each client session on its `com.apple.coredevice.feature.remote.hid.digitizer` service and removes them when the session ends. The helper opens a session when it starts and keeps it, so no other input tool is needed.
- **Touch**: a finger collection event from the touchscreen service. An event takes well under a millisecond; AXe's finger-down takes about 300 ms.
- **Keys and text**: keyboard-page events from the keyboard service. Text that the US keyboard layout covers is sent as its key presses (with Shift for capitals and symbols), so apps see real keys; other text (other scripts, emoji) is a Unicode event from the same service, which the focused field inserts as typed, with a Return key press for each line break.
- **Edge gestures**: a touch that starts within 10 pt of the screen's edge (16 pt at the bottom, where the home indicator is) carries the FromEdgeTip digitizer flag on all its events, as a device's touchscreen reports it; the system gestures (home, app switcher, Notification Center, Control Center) answer only touches marked that way. Taps are never marked. In the pane, a press on the bezel starts a touch at the nearest point of the screen's edge.
- **Two fingers**: one collection event with two finger contacts. In the pane, Option-drag pinches with the second finger mirrored through the screen's center, and Shift+Option-drag moves two fingers together, as in Apple's Simulator app; the agent's `pinch` moves two fingers apart or together around a point, optionally turning them. Only the helper can deliver them.
- **Home, Lock and Siri**: consumer-page keys (Menu, Power, Voice Command) from the buttons service, marked as built in; Siri answers a press held for about a second, as on a device.

The pane's gestures, typing and buttons and the agent's `sim_interact` taps, swipes, typing, keys and buttons all go through the helper when it is available, starting it if no pane has; otherwise they use the driver.

## Rotation

`sim-input` sets the simulated device orientation with BackBoardServices (`BKSHIDServicesSetDeviceOrientationForAutomation`, allowed by the `com.apple.backboardd.setDeviceOrientation` entitlement) and reports both the device orientation (`BKSAccelerometer`) and the orientation of the app on screen (`FBSOrientationObserver`), including rotations made by other tools.

The screen buffer keeps the panel's portrait layout in every orientation; an app that rotates draws its picture sideways into it. So the pane turns the whole device with an animation by the device orientation and shows the buffer inside it unchanged: an app that supports the orientation appears upright, and one that does not (such as the iPhone home screen) appears sideways, as on a real phone. The inspect overlay and annotations are drawn in the app's own orientation within the turned screen, pointer positions are mapped back through both turns, and saved screenshots are upright for the app. Touches reach the touchscreen in portrait panel coordinates.

## Element tree

`native/sim-ax` is a macOS helper that reads the element tree of the app in front through macOS's private AccessibilityPlatformTranslation framework, which turns a simulator's iOS accessibility elements into macOS accessibility objects. The framework asks for each attribute through a delegate, and the helper passes each request to the simulator with CoreSimulator (`SimDevice -sendAccessibilityRequestAsync:completionQueue:completionHandler:`). One helper keeps running per simulator, so the first tree takes about a second and later ones tens of milliseconds.

The tree holds what VoiceOver reaches (buttons, text, fields, images, each with its label, identifier, value and frame in the app's upright screen points) directly under the application element; AXe's tree also includes the layout containers between them. While a system alert is in front, the tree is the alert's, as VoiceOver would present it.

Apps report their frames in the upright screen, but SpringBoard reports its elements in the panel's portrait coordinates whatever the interface orientation, as on an iPad's home screen in landscape. `sim-ax` names the process in front with each tree, and the server turns SpringBoard's elements upright with the interface orientation `sim-input` reports.

An iOS app loads its accessibility support only while the system's application accessibility setting is on, as it is under VoiceOver, Accessibility Inspector or UI tests; an app started while the setting is off answers with an empty element. Before reading a tree, the server asks `sim-input` to turn the setting on (`_AXSApplicationAccessibilitySetEnabled` in the simulator's libAccessibility) and gives an app that is still loading a moment. `sim-input` turns the setting off again when it stops; apps keep what they loaded.

The pane's inspector, `sim_inspect` and taps by label or identifier read the tree this way. AXe is used when the helper cannot run or does not answer. Right after a simulator boots, no app is in front for several seconds; a read keeps trying for up to 5 s.

The same helper takes the agent's screenshots (`sim_capture`): it reads the screen buffer, turns it upright for the app on screen (the orientation `sim-input` reports), and encodes a JPEG, in tens of milliseconds where `simctl io screenshot` takes about half a second to two seconds. Without the helpers, `simctl` takes them.

## Devices

iPhone and iPad simulators are listed. Each model's screen size in points comes from CoreSimulator (`SimDeviceType` `mainScreenSize` and `mainScreenScale`), which `sim-ax --device-types` reads once when the server starts; a table of known models is the fallback until then, and in demo mode. Choosing a simulator in the pane makes it the current one at once, for the pane and the server alike: its frame appears right away, a simulator that is shut down boots in the background (listed as booting meanwhile), and video starts once it is up. The device list groups booted simulators first.

The pane draws each model's frame from Xcode's own device artwork (DeviceKit chrome under `/Library/Developer/DeviceKit`), as the Simulator does: `sim-ax --render-chrome` draws the model's composite picture when it has one for its screen size, otherwise its nine pieces (corners at their size, edges stretched), with the side buttons, into a PNG kept in the plugin's data folder. The screen takes the model's shape from its framebuffer mask (`SimDeviceType framebufferMaskURL`). Without the artwork, a drawn frame stands in, with smaller corners for an iPad.

## Foldables

The iPhone Duo has two built-in screens: a cover screen (466×678 pt), the model's main screen, and an inner screen (669×951 pt) across both halves, which the system shows turned a quarter, so the open device is landscape with the hinge upright. The pane has a hinge slider for it, from 0° (closed) to 180° (open), with Closed, Half open (130°) and Open buttons as its presets; the slider moves with every fold, whoever made it, and each fold is drawn at a steady pace, about two thirds of a second all the way; the agent folds it with `sim_interact` `action: "fold"` (`state` closed, open, or half_open with an `angle`).

- **Folding**: `sim-input` sets the hinge angle the way the simulator's own hinge control does: a vendor-defined HID event (usage page 0xFF61, usage 0x5B) from its session's `CoreDevice avpCustom` service, carrying a binary-serialized dictionary `{provider: "com.apple.Virtualization.VirtualMachines", type: "range", source: "hinge-slider-control", value: <degrees>}`, from 0 (closed) to 180 (open). It sweeps from the last angle it sent to the target in steps about 15 ms apart (half a second for a fold), on a queue of its own; a newer move takes over from one still under way. The pane sends a dragged slider's moves over its WebSocket, at most every 120 ms, and each moves the hinge over 150 ms, so the hinge does not rest mid-drag.
- **Which screen is in use**: SpringBoard decides. Apple's `xcrun devicectl device info displays` (about a tenth of a second) reports for each screen whether its backlight is on and whether it is marked `active`; the server reads it right after each fold and button press and every 3 s while the helper runs. With one screen lit, that one is in use. While the hinge moves, both screens are lit, and `active` marks the one the system shows its interface on. About a second after the hinge stops, SpringBoard either moves to the other screen (`active` moves, and the screen it left goes dark a second or more later) or stays (the other screen goes dark). With one screen lit the mark can lag behind, as after a wake, so it counts only while both are lit. Measured: a sweep past about 90° that ends at 100° or more moves it to the inner screen, and one that ends at 80° or less to the cover; a slider dragged in small steps often does not move it, and now and then a sweep does not either. A fold expects the inner screen from 100° and the cover up to 80°; between them the server reports the screen SpringBoard settles on. After every fold, a released slider's included, the server waits for SpringBoard to pick: until the screen to expect is in use, or two reads begun after the hinge stopped find only the other screen lit. Moving the hinge again before then would replay SpringBoard's change of screen (its blurred picture). When SpringBoard settles on the other screen, the server folds the hinge all the way (shut for the cover, flat for the inner screen), which SpringBoard follows more reliably, then back to the angle asked for. If even that fails, it puts the device to sleep and wakes it while the hinge is at that end; waking picks the screen by the hinge and leaves the device at the lock screen. Asleep, neither screen is lit and the `active` mark decides; where devicectl does not report it (older Xcode versions), the hinge decides while both or neither are lit (the inner screen from 90°). A newer fold request cancels what an older one still meant to do.
- **Reading the hinge**: CoreMotion's hinge relay service (`CoreMotion_DeviceStateRelay_Crane`) reports the angle as hinge events, which trail a moving hinge by tens of degrees. `sim-input` reads the latest one when it starts and follows them after that. The server keeps the angle it asked for until a few seconds after the move and then takes the readings, so a hinge moved by another tool shows too.
- **Video** streams both screens all along, each through its own `sim-stream`, which picks its screen buffer by size. A dark screen's buffer is black and changes no more, so the second stream costs little outside a fold. Both run all along because a stream started while the hinge moves gets no frames until SpringBoard has settled: measured during a drag, a stream started at 107° sent its first frame 2.3 s later, after the switch, while one started before the drag sent frames from 52° on, as the inner screen lit. Each frame names its screen (bits 1 and 2 of the packet's flags); the pane decodes each stream with its own `VideoDecoder` and draws each screen's newest picture on its face of the model. A pane that does not say it draws both (`screens=both` when it connects) gets the stream of the screen in use only, switching with it.
- **Screenshots and touches** follow the screen in use: `sim-ax` picks its screen buffer by size, and the server tells `sim-input` which screen's touchscreen to use (`screen cover|inner`).
- **Orientation**: the simulated device reports no orientation of its own, and while the hinge moves the app's orientation passes through the other screen's. The pane holds the device by the screen in use: the inner screen the way the system turns it, the cover upright unless the device was turned. When the cover is in use again after the inner screen, the server sets the device orientation to portrait, as a closed phone is held, so the app on the cover turns from the inner screen's landscape.
- **Drawing**: each screen has its own Xcode artwork (DeviceKit chrome and screen shape, which devicectl names per screen). Fully open or closed, the pane draws the flat frame: the inner screen's frame is drawn around its portrait panel and turned with it (its button artwork is drawn as it looks once turned, so `sim-ax --render-chrome` turns it back). Both screens are drawn at one scale, with the open device fitting the pane, so the closed device is one half of it. While the device folds, is half open, or turns from one screen to the other, the pane draws a solid model instead (`src/ui/duo-model.ts`), built with CSS 3D transforms from the same artwork: two slabs joined at the hinge, the inner screen across their fronts, the cover's artwork on the back of the left half, the slabs' sides as metal strips along each half's outline, and a hinge barrel around the hinge, all shaded by a fixed light. Each half is as thick as the spine the cover's artwork draws for the closed device, and the barrel shows only its outside between the halves' backs: half a cylinder along the spine when closed, where it replaces the artwork's own spine, narrowing as the device opens. With the inner screen in use the halves open toward the viewer like a book. With the cover in use, the left half faces the viewer turned over and the right half lies behind it at the hinge angle. While the slider is dragged, the view follows the opening from 45° until, by 105°, the right half faces the viewer and the cover swings away from it like a book's front, so a device being opened from the cover is seen opening, and the turn to the inner screen at 100° is small; once the fold has ended, a cover still in use turns back to face the viewer. A change of screen turns the device over: the right half moves only from where it was to where it ends up, the left half swings about it, and the device stays centered on what it spans. Each face shows its own screen's newest picture, so while a fold lights both screens, both show; a screen switched to before its first picture is dark until that picture, which fades in. The viewer is about 6.6 device heights away, so a half-open device narrows mostly by the angle of its halves. The pane switches screens ahead of the server when a fold button is pressed, when a dragged slider passes 80° or 100°, and when the server reports a hinge past them, and follows the server's report of the screen in use after that. Clicks on the model are traced back through the perspective onto the face of the screen in use, so touches land where they are drawn.
- **Element tree**: on the inner screen SpringBoard's elements come in the inner panel's portrait coordinates and are turned upright as on an iPad (see Element tree), and the tree's root, which keeps the cover screen's or the panel's size, gets the upright screen's size. For about three seconds after a fold, SpringBoard lists the home screen it left next to the new one; the agent's fold waits, up to 5 s, until it drops it.

## Console logs

Logs come from `log stream --style ndjson`. A line counts as an app's when its process runs from the simulator's `data/Containers/Bundle/Application` folder (apps installed on it and their extensions); the pane and the agent tools show only those by default, because an idle simulator logs thousands of lines a minute from iOS itself, including many harmless errors from services the simulator does not have.

While panes are open, the server follows one log stream for the active simulator, filtered in the simulator to installed apps unless a pane has "All processes" turned on. System processes are read only then because of their volume: measured on an iPhone Duo, one fold cycle of about 12 seconds wrote 17,000 lines (about 50 MB of JSON), mostly from `backboardd` and SpringBoard, none from installed apps. The stream keeps running when more panes connect, so the lines it holds stay; the pane's log drawer and the agent tools answer from them, and the agent tools read the log afresh (`log show`) when the stream does not hold what they ask for. Lines go to the panes in batches every 150 ms.

## Installation and updates

Antigravity installs a plugin into a read-only folder and runs it as is, so the repository ships the built plugin: `dist/server/index.js` contains the server and all its dependencies, and `dist/ui/app.html` the pane. The native helpers are compiled from `native/` on the user's Mac the first time a plugin version runs, into the plugin's writable data folder (`${PLUGIN_DATA}/bin`), and reused until their sources change. Until they are built, video, input and the element tree use their fallbacks.

Antigravity starts `scripts/launch.mjs`, a dependency-free launcher that runs the server as a child process and passes MCP messages between the two. It watches `dist/build-info.json`; when the build id changes (an update replaced the plugin folder, or a developer pulled or rebuilt), it lets requests in progress finish, stops the old server (which waits for its AXe processes to exit), starts the new one, replays the host's initialize handshake to it, and notifies the host that tools and resources may have changed. Messages that arrive meanwhile are queued. If the server exits unexpectedly, the launcher starts it again the same way. The host never sees the plugin's process exit.

The pane reconnects to the new server's WebSocket on its own. Each build carries an id; when the server's differs from the pane's, the pane asks the user to reopen its tab to load the new interface.
