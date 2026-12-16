/** Operator-selected deployment settings for the optional window provider. */
import Schema from '@deepseek-ai/schemastery'
import { InputGapConfig } from './input-gap.ts'
import type { NativeClientConfig } from './native-client.ts'

/** One administrator-approved application. The native identity is checked on every new connection. */
export interface Application {
  /** Model-visible application name. */
  alias: string
  /** Native application selector known to the administrator. */
  selector: string
  /** Expected application authorization identifier from the native helper. */
  identity: string
}

interface Gap {
  /** Required idle interval in milliseconds. */
  quietForMs: number
  /** Maximum time to wait for idle in milliseconds. */
  maxWaitMs: number
  /** Device activity that resets the idle interval. */
  events: 'all' | 'keyboard'
}

/** Enabling a driver and allowing authenticated preview are separate decisions. */
export interface Config extends Omit<NativeClientConfig, 'cwd'> {
  /** Admit the configured provider and publish its window tool. */
  enabled: boolean
  /** Lowercase SHA-256 digest of the installed executable. */
  helperSha256: string
  /** Approved application aliases, native selectors and identities. */
  applications: Application[]
  /** Offer private window preview to the current managed operator. */
  preview: boolean
  /** Minimum interval in milliseconds between preview requests. */
  frameIntervalMs: number
  /** Maximum age of a selected window in milliseconds. Viewing does not renew it. */
  windowTtlMs: number
  /** Maximum decoded PNG size for an interactive preview. */
  maxFrameBytes: number
  /** Maximum accessibility tree traversal depth. */
  maxDepth: number
  /** Maximum number of accessibility elements per observation. */
  maxElements: number
  /** Polling interval in milliseconds for Windows application readiness. */
  pollIntervalMs: number
  /** The isolated profile does not request persistent activity watches. */
  recentActivityWindowMs: 'off'
  /** Idle checks before native foreground operations. */
  inputGap: {
    /** Idle policy for showing a window. */
    show: Gap
    /** Idle policy for foreground activation. */
    activate: Gap
    /** Idle policy for system input. */
    useSystemInput: Gap
  }
}

function duration(ms: number, min = 1) {
  return Schema.number().step(1).min(min).max(2 ** 31 - 1).default(ms)
}

/** Without explicit enablement no registration, OS inspection, subprocess or stream is created. */
export const Config: Schema<Partial<Config>, Config> = Schema.object({
  enabled: Schema.boolean().default(false),
  helperPath: Schema.string().default(''),
  helperSha256: Schema.string().default(''),
  applications: Schema.array(Schema.object({
    alias: Schema.string().required(), selector: Schema.string().required(), identity: Schema.string().required(),
  })).default([]),
  preview: Schema.boolean().default(false),
  frameIntervalMs: duration(750, 250),
  windowTtlMs: duration(30_000),
  maxFrameBytes: Schema.number().step(1).min(1024).max(8 * 1024 * 1024).default(4 * 1024 * 1024),
  maxDepth: Schema.number().step(1).min(1).max(100).default(40),
  maxElements: Schema.number().step(1).min(1).max(10_000).default(2000),
  pollIntervalMs: duration(100),
  timeoutMs: duration(30_000),
  connectTimeoutMs: duration(5000),
  screenshotTimeoutMs: duration(5000),
  axTimeoutMs: duration(3000),
  maxRequestBytes: Schema.number().step(1).min(1024).default(1024 * 1024),
  maxResponseBytes: Schema.number().step(1).min(1024).default(32 * 1024 * 1024),
  textEventIntervalMs: Schema.number().min(0).max(1000).default(0.25),
  maxClickHoldMs: duration(5000, 0),
  graceMs: duration(3000),
  recentActivityWindowMs: Schema.const('off').default('off'),
  inputGap: InputGapConfig,
})
