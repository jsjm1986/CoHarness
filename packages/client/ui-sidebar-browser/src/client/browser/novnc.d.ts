/** Minimal typing for the consumed subset of `@novnc/novnc/lib/rfb.js`. */
declare module '@novnc/novnc/lib/rfb.js' {
  export interface RfbOptions {
    readonly shared?: boolean
    readonly credentials?: Record<string, string>
    readonly wsProtocols?: readonly string[]
  }

  export default class RFB extends EventTarget {
    constructor(target: HTMLElement, urlOrChannel: string | object, options?: RfbOptions)
    viewOnly: boolean
    scaleViewport: boolean
    clipViewport: boolean
    dragViewport: boolean
    resizeSession: boolean
    focusOnClick: boolean
    qualityLevel: number
    compressionLevel: number
    clipboardPasteFrom(text: string): void
    disconnect(): void
  }
}
