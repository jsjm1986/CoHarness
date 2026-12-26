/** Minimal typing for the consumed subset of `@novnc/novnc/lib/rfb.js`. */
declare module '@novnc/novnc/lib/rfb.js' {
  export interface RfbOptions {
    readonly shared?: boolean
    readonly credentials?: Record<string, string>
  }

  export default class RFB extends EventTarget {
    constructor(target: HTMLElement, urlOrChannel: string | object, options?: RfbOptions)
    viewOnly: boolean
    scaleViewport: boolean
    resizeSession: boolean
    focusOnClick: boolean
    clipboardPasteFrom(text: string): void
    disconnect(): void
  }
}
