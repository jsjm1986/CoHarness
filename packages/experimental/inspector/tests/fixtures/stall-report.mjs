/** Exercise the real port transfer, ready handshake and shutdown with one synthetic capture. */
import { parentPort, workerData } from 'node:worker_threads'

const { config, stall, hostSourcePort } = workerData
stall.port.postMessage({
  id: '1', capturedAt: 1, durationMs: stall.config.thresholdMs,
  profile: new TextEncoder().encode(JSON.stringify({ nodes: [], samples: [] })),
})
parentPort.once('message', () => {
  stall.port.close()
  hostSourcePort.close()
  parentPort.postMessage({ type: 'stopped' })
  parentPort.close()
})
parentPort.postMessage({ type: 'ready', host: config.host, port: config.startPort, targetId: config.targetId })
