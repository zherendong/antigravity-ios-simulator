---
name: ios-simulator
description: Drive, inspect, and debug apps inside the embedded iOS Simulator MCP App panel using compact, point-accurate tools.
---

# iOS Simulator Workflow

Use the `ios-simulator` MCP server's 4 compact tools (`sim_device`, `sim_inspect`, `sim_interact`, `sim_capture`) whenever building, previewing, testing, or debugging an iOS app or mobile web page in the simulator.

## Core Rules

1. **Open / Attach First (`sim_device`)**:
   - Call `sim_device` with `action: "open"` (or `"boot"` / `"launch"`) first.
   - Read `screenPoints` (`width`, `height`, `orientation`) from the response. All tap and swipe coordinates are in **logical device points (`pt`)**, never physical screenshot pixels.
2. **Inspect Text Tree Before Taking Screenshots (`sim_inspect`)**:
   - Prefer `sim_inspect(mode="tree")` or `sim_inspect(mode="marker", marker="...")` to find buttons, text fields, labels, identifiers, and exact `pt` frames.
   - Use `sim_capture(action="screenshot")` when visual layout, styling, colors, or animations need verification.
3. **Interact Precisely (`sim_interact`)**:
   - Prefer tapping by `identifier` or `label` when available, or use the center `(x, y)` of a node's `frame` from `sim_inspect`.
   - Zoom maps, photos and web pages with `action: "pinch"`: `scale` above 1 zooms in, below 1 zooms out, around `(x, y)` (default the screen center); `angle` turns the two fingers for rotation gestures.
   - Fold a foldable such as the iPhone Duo with `action: "fold"` and `state: "closed"` (cover screen), `"open"` (inner screen, shown in landscape), or `"half_open"` with `angle` (1-179, default 130). The reply says which screen is in use; apps may lay out per half while half open. If the simulator does not move to the expected screen, the fold may put the device to sleep and wake it, which leaves the lock screen (swipe up from the bottom edge to unlock). The screen size changes with it, so read the tree again before tapping by coordinates.
   - Before automating a multi-step sequence, check `sim_device(action="recent_user_actions")` if the user may have interacted with the simulator manually.
4. **Stay Build-System Agnostic**:
   - This plugin intentionally does not wrap `xcodebuild`, Metro, or Flutter build commands.
   - Build apps using Xcode's `xcrun mcpbridge`, `xcodebuild`, `npx expo`, or `flutter`, then install/launch the resulting `.app` bundle or URL with `sim_device(action="install" | "launch" | "open_url")`.
5. **Read Logs From the App, Not iOS (`sim_capture`)**:
   - `sim_capture(action="logs")` returns only apps installed on the simulator. Pass `includeSystem: true` only when the problem may be in iOS itself; system processes log thousands of lines a minute, mostly harmless errors.
6. **Read Attached Context Resources**:
   - When the user attaches a context pill from the iOS Simulator side pane (element inspection, annotated screenshot, or recent logs), inspect the attached `sim://...` resource immediately via `read_resource`.
