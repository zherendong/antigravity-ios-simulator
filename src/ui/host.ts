// The pane's connection to its MCP host, and the build it was built from.

import { App } from '@modelcontextprotocol/ext-apps';

declare const __BUILD_ID__: string;

/** The build this pane came from (set by scripts/build.mjs); compared with the server's to spot an update. */
export const PANE_BUILD_ID = typeof __BUILD_ID__ === 'string' ? __BUILD_ID__ : 'dev';

export const app = new App({ name: 'iOS Simulator', version: '0.1.0' }, {});
