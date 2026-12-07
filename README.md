# iOS Simulator for Antigravity

English | [简体中文](./README.zh-CN.md)

An Antigravity plugin that puts a live, interactive iOS Simulator in the side pane and gives the agent tools to drive it. It is an MCP App (SEP-1865), so other hosts that support MCP Apps can show the same pane.

## What you get

- **The simulator in the side pane**: an iPhone or iPad simulator as hardware-encoded video at up to 120 fps, touch and drag with the mouse (including the system gestures from the screen's edges: drag up from the bottom to go home or open the app switcher), two-finger pinches with Option-drag, the hardware buttons, rotation that turns the whole device, and folding a foldable such as the iPhone Duo closed, half open or open.
- **Inspect and annotate**: click any element to see its accessibility details, or draw on a frozen screenshot, and attach either to the chat.
- **Console logs**: logs from the apps you install on the simulator, with iOS's own system logs one toggle away.
- **Agent tools**: `sim_device`, `sim_inspect`, `sim_interact` and `sim_capture` let the agent boot simulators, read the screen's element tree, tap, swipe, pinch, type, rotate, fold, and capture screenshots and logs.
- **Demo mode**: a mock iPhone for trying the pane and the tools without Xcode.

## Requirements

- macOS with Xcode and an iOS Simulator runtime. Tested with Xcode 27 and iOS 27.2 simulators of the iPhone 18 Pro Max, iPhone 17e, iPhone Air, iPhone SE (3rd generation), iPhone Duo, iPad Pro 13-inch (M5) and iPad mini (A20 Pro).
- Node.js 20 or later.
- Antigravity App 2.34 or later for the side pane. The Antigravity IDE and CLI can use the agent tools.
- [AXe](https://github.com/cameroncooke/AXe) is optional: if it is installed, the plugin uses it for input and the element tree where its own helpers cannot run.

## Install

```bash
agy plugin install https://github.com/zherendong/antigravity-ios-simulator
```

Or from a clone (no build step; the repository includes the built plugin):

```bash
git clone https://github.com/zherendong/antigravity-ios-simulator.git
cd antigravity-ios-simulator
npm run install-plugin
```

`npm run install-plugin` links the clone into `~/.gemini/config/plugins/ios-simulator`. Then open the side pane's `+` menu in Antigravity and choose **iOS Simulator**.

## Update

Install again with the same `agy plugin install` command, or run `git pull` in your clone. The running plugin notices the new version within a few seconds and switches to it without disconnecting; if the pane asks you to, reopen its tab to load the new interface.

## Known limitations

- Live video, input, rotation, folding and the element tree use undocumented simulator interfaces. They are tested only with the versions above, and another Xcode release may break them; the plugin then falls back to `simctl` screenshots, and to AXe for input and the element tree if it is installed.
- Text a US keyboard can type is sent as key presses for the US layout, the simulator's default hardware keyboard; if you switch the simulator to another hardware keyboard layout, some letters come out differently. Other text (other scripts, emoji) is inserted as typed.
- A foldable folds to three positions: closed (the cover screen), half open with the hinge at 130° and fully open (both on the inner screen); other hinge angles are not offered.
- Real simulators need macOS; on other systems only demo mode works.

## Documentation

- [How it works](./docs/architecture.md): the parts of the plugin, live video, input, rotation, the element tree, devices and foldables, logs, and updates.
- [Development](./docs/development.md): building, testing, and releasing.

## License

[MIT](./LICENSE). AXe (GPL-3.0) is a separate program that the plugin runs as a subprocess when it is installed. Licenses of the packages bundled into `dist/` are in [`dist/THIRD_PARTY_LICENSES.txt`](./dist/THIRD_PARTY_LICENSES.txt).
