import * as rfbModule from '@novnc/novnc/lib/rfb.js'

const nested = rfbModule.default as { default?: typeof rfbModule.default }

/** The sidebar loads this local ESM entry lazily. noVNC exposes its constructor through one or two CommonJS defaults. */
export const RFB: typeof rfbModule.default = nested.default ?? rfbModule.default
