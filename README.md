# antigravity-ios-simulator

English | [简体中文](./README.zh-CN.md)

An open-standard **MCP App (SEP-1865)** iOS Simulator workbench packaged as a first-class **Antigravity App (v2.34.0+)** plugin (`aux_pane`) — and portable to other MCP Apps-capable clients.

> **Host note**: Interactive side-pane (`aux_pane`) views render in **Antigravity App v2.34.0+**; Antigravity IDE and CLI run the 4 compact MCP tools directly without mounting the iframe.

> **Framework-agnostic by design**: Works with Swift/Xcode (`xcrun mcpbridge` / `xcodebuild`), React Native / Expo, Flutter, Capacitor, or Mobile Safari — without locking you into a build system.

---

## Features

- **Side-Pane Interactive Workbench (`aux_pane`)**: Appears in the Antigravity `+` menu, auto-opens on agent tool calls, syncs automatically with host light/dark themes, and pauses frame streaming automatically when hidden to save battery.
- **5-State Setup Wizard + Zero-Xcode Demo Mode**: Automatically detects `non_macos`, missing Xcode, unselected `xcode-select`, missing iOS Simulator runtime, and optional `AXe` availability. Includes a built-in **Demo Mode** (interactive mock iPhone 16 Pro) so anyone can test the full UI and agent loop even without Xcode installed.
- **Pluggable Progressive-Enhancement Driver (`SimulatorBackend`)**:
  - **Layer 0 (`xcrun simctl`)**: Zero extra dependencies once Xcode is installed — device lifecycle, install/launch/deep links, dark/light mode, status bar override, GPS simulation, live console logs (by default only from apps installed on the simulator; iOS system processes, which log many harmless errors about services the simulator lacks, are one toggle away in the pane and `includeSystem: true` for the agent), screenshots, and live preview.
  - **Layer 1 (`AXe`, optional)**: Auto-detected when `brew install cameroncooke/axe/axe` is installed. Uses a persistent per-device `axe serve` session pool (keeping Xcode 27 `dtuhidd` warm with low latency), direct tap/swipe/keyboard injection, live touch from the pane (a held finger goes down on the simulator and follows the pointer; quick taps and flicks are replayed as one tap or swipe), and accessibility tree inspection. Kept cleanly separated over a subprocess boundary so this project stays **100% MIT**.
- **Native Touch Input**: A small helper built for the iOS Simulator (`native/sim-input`, compiled with the simulator SDK during `npm run build`) runs inside the simulator via `xcrun simctl spawn` and dispatches touches and Home button presses into its HID event system, attributed to the simulator's CoreDevice touchscreen and button services. Each event takes well under a millisecond (AXe's finger-down takes about 300 ms), and a Home press reaches the home screen within half a second. Those services appear once the simulator's input daemon has been woken by a CoreDevice input client; until then gestures and Home go through AXe, which wakes it. The other hardware buttons still go through AXe. The same helper rotates any simulated iPhone by setting the device orientation through BackBoardServices, and reports both the device orientation and the orientation of the app on screen, including rotations made by other tools. The pane turns the whole device with an animation, a quarter turn left or right per press through all four orientations, and shows the framebuffer, which keeps the panel's portrait layout, inside it: an app that supports the new orientation turns itself upright, and one that does not, such as the iPhone home screen, appears sideways as on a real phone. Pointer positions, the inspect overlay and annotations are mapped through both rotations, and screenshots are saved upright for the app. Over the screen the pointer is a pointing hand, and tap arcs appear in front of its fingertip while it presses, so it is clear that clicks act as touches. This relies on undocumented simulator interfaces and HID entitlements embedded in the helper.
- **Native H.264 Live View**: A small native helper (`native/sim-stream`, built with the local `clang` during `npm run build`) reads the simulator's screen buffer through CoreSimulator and encodes it with the VideoToolbox hardware encoder. Each frame the simulator draws is encoded as it arrives (up to 120 fps, nothing while the screen is still) and sent over the loopback WebSocket, and the pane decodes them with WebCodecs `VideoDecoder`. Measured on an iPhone 18 Pro Max simulator (Xcode 27) at 1320×2868: encoded frames follow the simulator's own frame timing, a Chromium `VideoDecoder` kept up with app-launch bursts at 60–80 fps, decoded keyframes are about 47 dB PSNR from a lossless screenshot, and the helper uses a few percent of one CPU core. The pane draws each frame at its on-screen size with high-quality scaling and keeps the full-size frame for screenshots and annotations. If the helper or the decoder is unavailable, the pane falls back to `simctl` screenshot frames (AXe's own stream is not used, because AXe runs one command at a time per simulator and it would block touch input), and to MCP `tools/call` polling when the WebSocket is blocked.
- **Agent-Native Ergonomics**:
  - **4 Compact Model Tools** (`sim_device`, `sim_inspect`, `sim_interact`, `sim_capture`) with device logical point (`pt`) coordinate discipline and a compact indented accessibility tree format.
  - **DevTools Element Inspector**: Click any element on the simulator screen to highlight its frame and attach its accessibility metadata + screenshot pill directly into chat via `updateModelContext`.
  - **Screenshot Annotator**: Freeze and draw markup directly onto the screen, then attach the annotated PNG (`sim://annotations/...`) as a context pill.
  - **Human-Agent Interaction Lease**: Prevents manual clicks from fighting automated agent steps and exposes `recent_user_actions` to the agent.

---

## Quick Start

### Prerequisites

- **Node.js >= 20**
- **macOS + Xcode** (with an iOS Simulator runtime) for real simulators — or use **Demo Mode** on any OS without Xcode.
- *(Optional, recommended for full touch & UI inspection)*:
  ```bash
  brew install cameroncooke/axe/axe
  ```

### Install Locally in Antigravity App (v2.34.0+)

```bash
git clone https://github.com/zherendong/antigravity-ios-simulator.git
cd antigravity-ios-simulator
npm install
npm run build
npm run install-plugin
```

`npm run install-plugin` symlinks this repository to `~/.gemini/config/plugins/ios-simulator`.

Open **Antigravity App (v2.34.0+)** right-hand side pane **`+` menu** and select **iOS Simulator**.

---

## Development & Testing

```bash
npm run typecheck   # Strict TypeScript check
npm test            # Vitest unit & MCP contract tests (no Xcode required)
npm run build       # Bundles dist/server/index.js and single-file dist/ui/app.html
```

---

## Architecture Overview

```text
Antigravity / MCP Apps Host
  ├── Agent Chat  <── stdio MCP (4 compact tools + sim:// resources) ──┐
  └── aux_pane UI <── postMessage + ws://127.0.0.1:<port> ─────────────┤
                                                                       ▼
                                                        Single-Process MCP Server
                                                          ├── SimulatorWsHub (0-sub pause, H.264 or image frames)
                                                          ├── sim-stream helper (screen buffer → VideoToolbox H.264)
                                                          ├── InteractionCoordinator (lease)
                                                          └── SimulatorBackend
                                                               ├── SimctlBackend (Layer 0)
                                                               ├── AxeBackend (Layer 1, persistent `axe serve`)
                                                               └── MockBackend (Demo / CI)
```

---

## Roadmap

- [x] **Milestone 1**: Repo scaffold, pluggable `SimulatorBackend`, `simctl` baseline, 5-state Setup Wizard, interactive `MockBackend` Demo Mode, 4-tool MCP contract, DevTools Element Inspector, Screenshot Annotator, Live Logs drawer, and unit/contract tests.
- [ ] **Milestone 2**: Live macOS / Xcode 27 E2E tuning with `axe serve` and real iOS apps.
- [x] **Milestone 3**: Native live view: CoreSimulator screen buffer + `VideoToolbox` H.264 → WebCodecs `VideoDecoder`.

---

## License

[MIT](./LICENSE)
