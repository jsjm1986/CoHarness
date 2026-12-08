/** Startup IPC and loopback-bootstrap faults confined to fixture Gateway or supervisor processes. */
import childProcess from 'node:child_process'
import http from 'node:http'
import { syncBuiltinESMExports } from 'node:module'

const fault = process.env.LOCAL_RUNTIME_FIXTURE_DROP
const isSupervisor = (entry = '') => /[/\\]local-runtime-supervisor\.(?:ts|js)$/u.test(entry)
if (fault === 'malformed-timing' && isSupervisor(process.argv[1])) {
  if (typeof process.send === 'function') {
    const originalSend = process.send
    process.send = function (message, ...args) {
      if (message?.kind === 'ready') {
        if (message.localSupervisorStagesMs === undefined) throw new Error('Expected timing diagnostics in the fixture ACK')
        message = { ...message, localSupervisorStagesMs: { ...message.localSupervisorStagesMs, ready: -1 } }
      }
      return Reflect.apply(originalSend, this, [message, ...args])
    }
  }
  const originalRequest = http.request
  http.request = function (url, ...args) {
    const req = Reflect.apply(originalRequest, this, [url, ...args])
    if (typeof url === 'string' && url.endsWith('/ready')) {
      const originalEnd = req.end
      req.end = function (chunk, ...endArgs) {
        if (typeof chunk === 'string' || Buffer.isBuffer(chunk)) {
          const message = JSON.parse(String(chunk))
          if (message?.kind === 'ready') {
            if (message.localSupervisorStagesMs === undefined) throw new Error('Expected timing diagnostics in the fixture ACK')
            const tampered = JSON.stringify({ ...message, localSupervisorStagesMs: { ...message.localSupervisorStagesMs, ready: -1 } })
            req.setHeader('content-length', Buffer.byteLength(tampered))
            return Reflect.apply(originalEnd, this, [tampered, ...endArgs])
          }
        }
        return Reflect.apply(originalEnd, this, [chunk, ...endArgs])
      }
    }
    return req
  }
  syncBuiltinESMExports()
} else if (fault === 'spec' || fault === 'ack') {
  const originalSpawn = childProcess.spawn
  childProcess.spawn = function (...args) {
    const child = Reflect.apply(originalSpawn, this, args)
    if (!args[1]?.some(isSupervisor)) return child
    if (fault === 'spec') {
      child.send = () => { process.send({ kind: 'spec-held' }); return true }
    } else {
      const originalEmit = child.emit
      child.emit = function (event, ...items) {
        if (event === 'message' && items[0]?.kind === 'ready') { process.send({ kind: 'ack-dropped' }); return true }
        return Reflect.apply(originalEmit, this, [event, ...items])
      }
    }
    return child
  }
  const originalCreateServer = http.createServer
  http.createServer = function (...args) {
    const wrappedArgs = [...args]
    const listenerIndex = typeof wrappedArgs[0] === 'function' ? 0 : typeof wrappedArgs[1] === 'function' ? 1 : -1
    if (listenerIndex >= 0) {
      const originalListener = wrappedArgs[listenerIndex]
      wrappedArgs[listenerIndex] = function (request, response) {
        if (fault === 'spec' && request.url === '/bootstrap') {
          process.send?.({ kind: 'spec-held' })
          return
        }
        if (fault === 'ack' && request.url === '/ready') {
          process.send?.({ kind: 'ack-dropped' })
          return
        }
        return Reflect.apply(originalListener, this, [request, response])
      }
    }
    return Reflect.apply(originalCreateServer, this, wrappedArgs)
  }
  syncBuiltinESMExports()
}
