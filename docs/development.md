# Development

## Setup

```bash
npm install
npm run install-plugin   # links this clone into ~/.gemini/config/plugins/ios-simulator
```

## Commands

```bash
npm run typecheck   # TypeScript check
npm test            # unit, launcher and MCP contract tests (no Xcode needed)
npm run build       # rebuilds dist/ (server bundle, pane, build id, third-party licenses)
```

`dist/` is committed, because Antigravity runs plugins without a build step. Run `npm run build` and commit `dist/` together with source changes; CI fails when the committed `dist/` differs from a fresh build.

## Trying changes in Antigravity

With the clone linked as above, `npm run build` is enough: the running plugin's launcher sees the new build id within about two seconds and swaps in the new server. Reopen the pane's tab when it says the plugin was updated, to load the new interface.

Changes to `scripts/launch.mjs` itself take effect only when Antigravity starts the plugin again.

Set `IOS_SIMULATOR_DISABLE_AXE=1` in the server's environment to run it as if AXe were not installed, for example to check that input and the element tree work through the native helpers alone.

The native helpers (`native/`) are compiled into the plugin's data folder on the first start after their sources change; their build errors are written to the server's stderr.

## Releasing

`agy plugin install https://github.com/zherendong/antigravity-ios-simulator` clones the default branch as it is at that moment, and running it again replaces the installation, so every push to `main` reaches users who install or update from GitHub. Keep `main` releasable.

1. Set the same new version in `package.json` and `plugin.json` (the build fails if they differ). Antigravity uses the `plugin.json` version to detect updates.
2. `npm run build`, then commit `dist/` with the version change.
3. Tag the commit (for example `v0.2.0`) and push.
