# antigravity-ios-simulator

[English](./README.md) | 简体中文

一个基于开放标准 **MCP App (SEP-1865)** 的 iOS Simulator 交互工作台插件，针对 **Antigravity App (v2.34.0+)** 右侧边栏（`aux_pane`）提供一等体验，并天然兼容其他支持 MCP Apps 的客户端。

> **宿主说明**：交互式侧边栏面板（`aux_pane`）需在 **Antigravity App v2.34.0+** 中渲染；在 Antigravity IDE / CLI 中会直接运行 4 个紧凑型 MCP 工具而不挂载 iframe 面板。

> **框架无关设计**：不绑死任何构建系统，无论使用 Swift/Xcode（`xcrun mcpbridge` / `xcodebuild`）、React Native / Expo、Flutter 还是 Mobile Safari，都能无缝接入。

---

## 核心特性

- **侧边栏一等交互工作台（`aux_pane`）**：直接出现在 Antigravity 右侧边栏 `+` 菜单，Agent 调用工具时自动弹开，自动同步宿主深浅色主题，并在标签页隐藏时自动暂停抓帧省电。
- **5 态环境引导页 + 零 Xcode 演示模式**：自动检测非 macOS、未装 Xcode、`xcode-select` 指向命令行工具、缺少 iOS Runtime 以及可选的 `AXe`；内置 **Demo Mode（模拟 iPhone 16 Pro）**，即使还没装 Xcode 也能完整体验 UI、流式画面、元素点选与批注回传。
- **渐进增强的可插拔驱动层（`SimulatorBackend`）**：
  - **Layer 0（`xcrun simctl` 零依赖基线）**：只要装了 Xcode 即可开箱即用——设备启停、装包/启动/深链、深浅色、状态栏 9:41、定位模拟、实时日志（默认只显示装在模拟器上的 App；iOS 系统进程的日志里大量是模拟器缺少某些服务时的无害报错，面板里勾选一下、agent 传 `includeSystem: true` 即可查看）、截图与实时预览。
  - **Layer 1（可选 `AXe` 交互增强）**：安装 `brew install cameroncooke/axe/axe` 后自动启用。通过按设备常驻的 `axe serve` 进程池避免 Xcode 27 `dtuhidd` 丢点击，提供直接触控/键盘注入、面板里的实时触摸（按住的手指会在模拟器上按下并跟随鼠标移动；快速点按和轻扫则整体重放为一次点击或滑动）与无障碍树读取。通过子进程边界与外部 CLI 解耦，本项目本体保持干净的 **MIT 协议**。
- **原生触摸输入**：一个为 iOS 模拟器编译的小辅助程序（`native/sim-input`，`npm run build` 时用模拟器 SDK 编译）通过 `xcrun simctl spawn` 在模拟器内部运行，把触摸事件和 Home 键直接分发进模拟器的 HID 事件系统，并分别标记为来自模拟器的 CoreDevice 触摸屏和按键服务。每个事件远低于 1 毫秒（AXe 按下手指约 300 ms），按 Home 后半秒内回到主屏幕。这些服务要等模拟器的输入守护进程被 CoreDevice 输入客户端唤醒后才出现；在那之前手势和 Home 仍走 AXe，并由 AXe 把它唤醒。其他硬件按键仍走 AXe。同一个辅助程序还能旋转任意 iPhone 模拟器：通过 BackBoardServices 设置设备方向，并报告设备方向和屏幕上 App 的方向（其他工具转动的也会报告）。面板把整台设备带动画旋转，每按一次向左或向右转 90°，四个方向循环；屏幕缓冲始终保持面板的竖屏布局，直接显示在机身里：支持新方向的 App 会自己转正，不支持的（例如 iPhone 主屏幕）会像真机一样跟着机身侧过来。指针位置、元素检查叠加层和批注都按两层旋转换算，截图按 App 的正向保存。指针移到屏幕上时变成一只伸出食指的手，按下时指尖前方出现弧线，表示点击会作为触摸发出。这依赖模拟器未公开的接口，以及嵌入在辅助程序里的 HID 权限声明。
- **原生 H.264 实时画面**：一个小的原生辅助程序（`native/sim-stream`，`npm run build` 时用本机 `clang` 编译）通过 CoreSimulator 直接读取模拟器的屏幕缓冲，用 VideoToolbox 硬件编码成 H.264；模拟器每画一帧就编码一帧（最高 120 fps，画面静止时不发），经本机 WebSocket 发给面板，由 WebCodecs `VideoDecoder` 解码。在 Xcode 27 的 iPhone 18 Pro Max 模拟器上（1320×2868）实测：编码帧的节奏与模拟器自身出帧一致；Chromium 的 `VideoDecoder` 在 App 启动的密集帧期间保持 60–80 fps；解码出的关键帧与无损截图相比 PSNR 约 47 dB；辅助程序只占一个 CPU 核的几个百分点。面板按实际显示尺寸用高质量缩放绘制每一帧，并保留全尺寸帧用于截图和批注。辅助程序或解码器不可用时退回 `simctl` 截图帧（不用 AXe 自带的推流：AXe 对同一台模拟器同一时间只执行一条命令，推流会挡住触摸输入）；WebSocket 被宿主拦截时退回 MCP `tools/call` 轮询。
- **Agent 原生交互亮点**：
  - **4 个紧凑型模型工具**（`sim_device`、`sim_inspect`、`sim_interact`、`sim_capture`），统一采用设备逻辑点（`pt`）坐标与单空格缩进压缩无障碍树。
  - **DevTools 风格元素点选器**：点击模拟器画面上的任意控件即可高亮边框，并通过 `updateModelContext` 一键将控件信息与截图胶囊挂回对话框。
  - **截图画笔批注器**：定格画面自由涂鸦标出问题位置，一键保存为 `sim://annotations/...` 胶囊发给 Agent。
  - **人机操作互斥租约**：避免人工点击与 Agent 自动化操作互相抢占，并通过 `recent_user_actions` 同步人工操作历史。

---

## 快速开始

### 环境要求

- **Node.js >= 20**
- 真机模拟器需 **macOS + Xcode**（及 iOS Simulator Runtime）；若暂未安装，可直接在界面内开启 **Demo Mode** 体验。
- *（可选，推荐用于解锁直接触控与无障碍树检查）*：
  ```bash
  brew install cameroncooke/axe/axe
  ```

### 本地安装到 Antigravity App (v2.34.0+)

```bash
git clone https://github.com/zherendong/antigravity-ios-simulator.git
cd antigravity-ios-simulator
npm install
npm run build
npm run install-plugin
```

`npm run install-plugin` 会将本仓库软链接到 `~/.gemini/config/plugins/ios-simulator`。

随后点击 **Antigravity App (v2.34.0+)** 右侧边栏的 **`+` 菜单**，选择 **iOS Simulator** 即可打开。

---

## 本地开发与测试

```bash
npm run typecheck   # 严格 TypeScript 类型检查
npm test            # Vitest 单元测试与 MCP 契约集成测试（无需 Xcode）
npm run build       # 打包 dist/server/index.js 与单文件 dist/ui/app.html
```

---

## 开源协议

[MIT](./LICENSE)
