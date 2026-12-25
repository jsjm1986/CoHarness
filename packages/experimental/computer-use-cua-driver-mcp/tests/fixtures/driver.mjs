/** External stdio fixture; it never reads or controls the host desktop. */
import { appendFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const root = process.argv[2]
const mode = process.argv[3]
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWNgZGIGAAAOAAeCcsnOAAAAAElFTkSuQmCC'
const record = (event, data = {}) => appendFileSync(join(root, 'driver.ndjson'), JSON.stringify({ event, pid: process.pid, ...data }) + '\n')
record('start')
process.once('exit', () => record('exit'))
const lines = createInterface({ input: process.stdin })
lines.once('close', () => process.exit(0))
lines.on('line', (line) => {
  const request = JSON.parse(line)
  if (request.id === undefined) {
    if (request.method === 'notifications/cancelled') record('cancelled', request.params)
    return
  }
  let result
  switch (request.method) {
    case 'server/discover':
      record('discover')
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32601, message: 'Method not found' } }) + '\n')
      return
    case 'initialize':
      record('initialize')
      if (mode === 'fail') process.exit(1)
      result = { protocolVersion: request.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'cua-driver-fixture', version: '1.0.0' } }
      break
    case 'tools/list':
      result = { tools: [
        { name: 'screenshot', description: 'Capture the selected display.', inputSchema: { type: 'object', properties: { display: { type: 'integer', minimum: 0 } }, required: ['display'], additionalProperties: false } },
        { name: 'get_window_state', description: 'Capture one window.', inputSchema: { type: 'object', properties: { window_id: { type: 'integer' } } } },
        { name: 'get_desktop_state', description: 'Capture the full display.', inputSchema: { type: 'object', properties: {} } },
        { name: 'disconnect', description: 'Disconnect the fixture.', inputSchema: { type: 'object', properties: {} } },
      ] }
      break
    case 'tools/call':
      record('call', { name: request.params.name, arguments: request.params.arguments })
      if (mode === 'pending') return
      result = request.params.name === 'screenshot'
        ? { content: [{ type: 'text', text: `Display ${request.params.arguments.display}` }, { type: 'image', mimeType: 'image/png', data: png }], structuredContent: { display: request.params.arguments.display } }
        : request.params.name === 'get_window_state'
          ? request.params.arguments.window_id === 4
            ? { content: [{ type: 'text', text: 'Window tree' }] }
            : request.params.arguments.screenshot_out_file !== undefined
              ? (() => {
                // Match the installed driver: a file capture suppresses the inline image and
                // reports the canonical written path in structuredContent instead.
                const { screenshot_out_file: target, window_id: window } = request.params.arguments
                writeFileSync(target, Buffer.from(png, 'base64'))
                const written = realpathSync(target)
                // Window 5 has a file time ahead of the host clock; window 6 is gone before the response.
                if (window === 5) utimesSync(written, new Date(Date.now() + 60_000), new Date(Date.now() + 60_000))
                if (window === 6) rmSync(written)
                return { content: [{ type: 'text', text: 'Window tree' }],
                  structuredContent: { app_name: 'Viewer', window_title: 'Report', screenshot_file_path: written, screenshot_frame_valid: true } }
              })()
              : { content: [{ type: 'text', text: 'Window tree' }, { type: 'image', mimeType: 'image/png', data: request.params.arguments.window_id === 2 ? 'AAAA' : png }],
                ...request.params.arguments.window_id === 3 ? {} : { structuredContent: { app_name: 'Viewer', window_title: 'Report' } } }
          : request.params.name === 'get_desktop_state'
            ? { content: [{ type: 'image', mimeType: 'image/png', data: png }] }
            : { content: [{ type: 'text', text: 'Disconnected.' }] }
      break
    default:
      throw new Error(`Unexpected fixture method ${request.method}`)
  }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\n', () => {
    if (request.method === 'tools/call' && request.params.name === 'disconnect') process.exit(0)
  })
})
