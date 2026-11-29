/// <reference lib="es2024.promise" />

// Gateway integration tests import Runtime source that uses the Node 22 Promise APIs.
// The merge targets keep workspace protocol augmentations visible during Gateway checking.
import type {} from '@deepseek-ai/dsh-typert-protocol'

export {}

declare module '@deepseek-ai/cordis' {
  export interface Events {}
}

declare module '@deepseek-ai/dsh-typert-protocol' {
  export interface RemoteErrorDetailsMap {}
}
