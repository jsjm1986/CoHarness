/** Private profiler channel. CPU profiles never enter the WebSocket inspector or the session journal. */
import { MessageChannel, type MessagePort } from 'node:worker_threads'
import type { InspectorSpec } from './controller.ts'
import type { InspectorWorkerBoot } from '../../shared/bridge/messages/control.ts'
import { isPlainObject } from '../../shared/json.ts'
import { inspectorId } from '../../shared/identity.ts'
import type { StallProfileSummary } from '../../shared/stalls.ts'

/** In-process reads of the current Worker's in-memory captures. */
export interface Captures {
  /**
   * Read timing metadata without source paths.
   * @returns detached records in capture order.
   */
  list(): StallProfileSummary[]
  /**
   * Read a copy of one retained profile.
   * @param id - Worker-local decimal capture identifier.
   * @returns V8 profile bytes while retained.
   */
  get(id: string): Uint8Array | undefined
}

/**
 * Start the main-thread heartbeat and retain a bounded set of Worker reports.
 * @param spec - validated Inspector configuration.
 * @returns a private Worker transfer, read interface and idempotent shutdown.
 */
export function captureChannel(spec: InspectorSpec): {
  reader: Captures
  stop: () => void
  worker: NonNullable<InspectorWorkerBoot<MessagePort>['stall']>
} {
  const { port1, port2 } = new MessageChannel()
  const heartbeat = new SharedArrayBuffer(BigInt64Array.BYTES_PER_ELEMENT)
  const slot = new BigInt64Array(heartbeat)
  const pulse = () => { Atomics.store(slot, 0, process.hrtime.bigint()) }
  pulse()
  const timer = setInterval(pulse, spec.stallHeartbeatIntervalMs).unref()
  const rows = new Map<string, { meta: StallProfileSummary; bytes: Uint8Array }>()
  let active = true
  const stop = () => {
    if (!active) return
    active = false
    clearInterval(timer)
    rows.clear()
    port1.close()
    port2.close()
  }
  port1.once('close', stop)
  port1.on('message', (message: unknown) => {
    if (!active || !isPlainObject(message)) return
    const { id, durationMs, capturedAt, profile } = message
    if (typeof id !== 'string' || !/^[1-9]\d{0,15}$/u.test(id)
      || typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs <= 0
      || typeof capturedAt !== 'number' || !Number.isSafeInteger(capturedAt) || capturedAt <= 0
      || !(profile instanceof Uint8Array) || profile.length === 0 || profile.length > spec.maxJournalBytes) return
    rows.set(id, { meta: { id: inspectorId(id, 'capture'), durationMs, capturedAt }, bytes: profile })
    const oldest = rows.keys().next()
    if (rows.size > spec.maxStallProfiles && !oldest.done) rows.delete(oldest.value)
  })
  const reader: Captures = {
    list: () => Array.from(rows.values(), row => ({ ...row.meta })),
    get: id => rows.get(id)?.bytes.slice(),
  }
  return {
    reader, stop,
    worker: {
      heartbeat, port: port2,
      config: {
        thresholdMs: spec.stallThresholdMs, heartbeatIntervalMs: spec.stallHeartbeatIntervalMs,
        samplingIntervalUs: spec.stallSamplingIntervalUs, windowMs: spec.stallWindowMs,
        maxCaptureMs: spec.stallMaxCaptureMs, maxProfiles: spec.maxStallProfiles,
      },
    },
  }
}
