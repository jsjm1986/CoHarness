/** Node Worker bootstrap for the experimental Inspector. */

import { MessagePort, parentPort, workerData } from 'node:worker_threads'
import type { InspectorWorkerBoot, InspectorWorkerControl } from '../shared/bridge/messages/control.ts'
import { parseInspectorHostControl, parseInspectorWorkerConfig } from '../shared/bridge/control-codec.ts'
import { isPlainObject } from '../shared/json.ts'
import { startInspectorWorker } from './server.ts'
import { StallProfiler } from './inspection/stall-profiler.ts'
import { MAX_STALL_PROFILES } from '../shared/stalls.ts'

function captureOptions(value: unknown): NonNullable<InspectorWorkerBoot<MessagePort>['stall']> {
  if (!isPlainObject(value) || !isPlainObject(value.config) || !(value.port instanceof MessagePort)
    || !(value.heartbeat instanceof SharedArrayBuffer) || value.heartbeat.byteLength !== BigInt64Array.BYTES_PER_ELEMENT) {
    throw new TypeError('inspector: invalid stall transfer')
  }
  const config = value.config
  const read = (key: string) => {
    const n = config[key]
    if (typeof n !== 'number' || !Number.isSafeInteger(n) || n <= 0 || n > 2_147_483_647) {
      throw new TypeError('inspector: invalid stall configuration')
    }
    return n
  }
  const thresholdMs = read('thresholdMs')
  const heartbeatIntervalMs = read('heartbeatIntervalMs')
  const maxCaptureMs = read('maxCaptureMs')
  const maxProfiles = read('maxProfiles')
  if (heartbeatIntervalMs >= thresholdMs || thresholdMs > maxCaptureMs || maxProfiles > MAX_STALL_PROFILES) {
    throw new RangeError('inspector: invalid stall limits')
  }
  return {
    heartbeat: value.heartbeat, port: value.port,
    config: { thresholdMs, heartbeatIntervalMs, maxCaptureMs, maxProfiles,
      samplingIntervalUs: read('samplingIntervalUs'), windowMs: read('windowMs') },
  }
}

if (parentPort === null) throw new Error('experimental inspector: Worker entry loaded on the main thread')
const controlPort = parentPort

const bootData: unknown = workerData
if (!isPlainObject(bootData)
  || !(bootData.hostSourcePort instanceof MessagePort)) {
  throw new Error('experimental inspector: invalid Worker boot data')
}
const boot: InspectorWorkerBoot<MessagePort> = {
  hostSourcePort: bootData.hostSourcePort,
  config: parseInspectorWorkerConfig(bootData.config),
  ...(bootData.stall !== undefined && { stall: captureOptions(bootData.stall) }),
}

let runtime: Awaited<ReturnType<typeof startInspectorWorker>> | undefined
let profiler: StallProfiler | undefined
let stopping: Promise<void> | undefined

const stop = (): Promise<void> => {
  stopping ??= (async () => {
    profiler?.close()
    boot.stall?.port.close()
    await runtime?.close()
    controlPort.postMessage({ type: 'stopped' } satisfies InspectorWorkerControl)
    controlPort.close()
  })()
  return stopping
}

controlPort.on('message', (message: unknown) => {
  try {
    parseInspectorHostControl(message)
    void stop()
  } catch (error) {
    controlPort.postMessage({
      type: 'failure',
      message: error instanceof Error ? error.message : String(error),
    } satisfies InspectorWorkerControl)
  }
})

/** Start the Worker server and report readiness, or report the failure and stop. */
async function main(): Promise<void> {
  try {
    const stall = boot.stall
    if (stall) {
      profiler = await StallProfiler.start(stall.config, stall.heartbeat, () => runtime?.paused() ?? false)
      if (stopping) {
        profiler.close()
        return
      }
      profiler.subscribe(({ id, durationMs, capturedAt, profile }) => {
        if (profile.byteLength <= boot.config.maxJournalBytes) stall.port.postMessage({ id, durationMs, capturedAt, profile })
      })
    }
    runtime = await startInspectorWorker(boot)
    controlPort.postMessage({ type: 'ready', ...runtime.endpoint } satisfies InspectorWorkerControl)
  } catch (error) {
    controlPort.postMessage({
      type: 'failure',
      message: error instanceof Error ? error.message : String(error),
    } satisfies InspectorWorkerControl)
    await stop()
  }
}

void main()
