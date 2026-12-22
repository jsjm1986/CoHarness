/**
 * Mock CoHarness gateway for local end-to-end shell verification.
 * Serves the instance identity endpoint plus a test page that exercises the
 * shell's guards: same-origin _blank, external _blank, downloads, cookies.
 * Usage: node scripts/mock-gateway.mjs [port]   (default 0 = OS-assigned, prints origin)
 */
import { createServer } from 'node:http'

const port = Number(process.argv[2] ?? 0)

const PAGE = `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>Mock CoHarness</title></head>
<body>
  <h1>Mock CoHarness 网关</h1>
  <p id="cookie-state"></p>
  <p><a href="/inner-page" target="_blank" rel="noopener noreferrer" id="open-inner">同源新窗口打开 inner-page</a></p>
  <p><a href="https://example.com/" target="_blank" rel="noopener noreferrer">外链 example.com（应转系统浏览器）</a></p>
  <p><a href="/download-test.bin" download>下载测试文件</a></p>
  <script>
    document.getElementById('cookie-state').textContent = 'cookie: ' + document.cookie
  </script>
</body>
</html>
`

const server = createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://x')
  if (url.pathname === '/.well-known/coharness') {
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
    res.end(JSON.stringify({ product: 'coharness', version: '0.0.0-mock', release: 'mock', instanceName: '本地测试' }))
    return
  }
  if (url.pathname === '/' || url.pathname === '/inner-page') {
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'set-cookie': 'mock_session=abc123; Path=/; HttpOnly; SameSite=Lax',
    })
    res.end(PAGE)
    return
  }
  if (url.pathname === '/download-test.bin') {
    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-disposition': 'attachment; filename="coharness-test-download.bin"',
    })
    res.end(Buffer.alloc(2048, 7))
    return
  }
  res.writeHead(404)
  res.end()
})

server.listen(port, '127.0.0.1', () => {
  const address = server.address()
  console.log(`mock gateway listening: http://127.0.0.1:${address.port}`)
})
