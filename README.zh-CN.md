# iOS Simulator for Antigravity

[English](./README.md) | 简体中文

一个 Antigravity 插件：在侧边栏里放一个可实时操作的 iOS 模拟器，并给 agent 一组操作它的工具。它是一个 MCP App（SEP-1865），其他支持 MCP Apps 的宿主也能显示同样的面板。

## 功能

- **侧边栏里的模拟器**：硬件编码的实时画面（最高 120 fps），用鼠标点按和拖动（包括从屏幕边缘开始的系统手势：从底部上滑回到主屏幕或打开后台程序列表），硬件按键，以及带整机转动动画的旋转。
- **检查与批注**：点击任意元素查看它的无障碍信息，或在定格的截图上画标记，都可以附加到对话里。
- **控制台日志**：显示你装在模拟器上的 App 的日志，iOS 系统日志一键切换查看。
- **agent 工具**：`sim_device`、`sim_inspect`、`sim_interact`、`sim_capture`，让 agent 启动模拟器、读取界面元素树、点按、输入、旋转、截图和读日志。
- **演示模式**：没有 Xcode 也能用模拟的 iPhone 体验面板和工具。

## 系统要求

- 装有 Xcode 和 iOS 模拟器运行时的 macOS。已在 Xcode 27、iOS 27.2 模拟器（iPhone 18 Pro Max）上测试。
- Node.js 20 或更高版本。
- 侧边栏面板需要 Antigravity App 2.34 或更高版本；Antigravity IDE 和 CLI 可以使用 agent 工具。
- 可选：[AXe](https://github.com/cameroncooke/AXe)（`brew install cameroncooke/axe/axe`），用于元素检查。触摸、手势、打字、Home/锁屏/Siri 键和旋转都不需要它。

## 安装

```bash
agy plugin install https://github.com/zherendong/antigravity-ios-simulator
```

或者从 clone 安装（不需要编译，仓库里已包含编译好的插件）：

```bash
git clone https://github.com/zherendong/antigravity-ios-simulator.git
cd antigravity-ios-simulator
npm run install-plugin
```

`npm run install-plugin` 会把 clone 链接到 `~/.gemini/config/plugins/ios-simulator`。然后在 Antigravity 侧边栏的 `+` 菜单里选择 **iOS Simulator**。

## 更新

用同一条 `agy plugin install` 命令再安装一次，或者在 clone 里运行 `git pull`。正在运行的插件会在几秒内发现新版本并切换过去，连接不会断开；如果面板提示，重新打开它的标签页即可加载新界面。

## 已知限制

- 实时画面、输入和旋转用到了模拟器未公开的接口，只在上面列出的版本上测试过，换一个 Xcode 版本可能失效；失效时插件会尽量退回 `simctl` 截图和 AXe 输入。
- 美式键盘能打出的文字以美式布局的按键发送，这是模拟器默认的硬件键盘布局；如果把模拟器的硬件键盘布局改成别的，有些字母会不一样。其他文字（其他文字系统、emoji）会原样输入。
- 真实模拟器需要 macOS；在其他系统上只能使用演示模式。

## 文档

- [工作原理](./docs/architecture.md)：插件的组成、实时画面、输入、旋转、日志和更新。
- [开发](./docs/development.md)：编译、测试和发布。

## 许可证

[MIT](./LICENSE)。AXe（GPL-3.0）是一个独立程序，安装后插件以子进程方式调用它。打包进 `dist/` 的第三方软件包的许可证见 [`dist/THIRD_PARTY_LICENSES.txt`](./dist/THIRD_PARTY_LICENSES.txt)。
