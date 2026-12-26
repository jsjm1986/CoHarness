/** Loopback pages and the real sidebar noVNC client for Linux desktop acceptance. */
import { once } from 'node:events'
import { createServer } from 'node:http'
import { join, resolve } from 'node:path'
import type { GatewayBrowserStreamBroker } from '../../src/browser-profile-broker.ts'

interface ViewerTicket {
  streamTicket: string
  wsPath: string
  vncPassword: string
}

type SidebarWindow = typeof window & {
  Sidebar: {
    RFB: new (target: HTMLElement, url: string, options: { credentials: { password: string } }) =>
      EventTarget & { scaleViewport: boolean }
  }
}

/**
 * Open independent browser contexts on a loopback origin. The public user ID comes
 * from the fixture's account request, just as a logged-in Gateway supplies it.
 * @param root - temporary directory owned by this test.
 * @param executablePath - installed Linux Chrome or Chromium.
 * @param broker - the same ticket issuer used by the account API.
 * @returns utilities for connecting clients and closing the listener and browser.
 */
export async function startXvfbViewers(root: string, executablePath: string, broker: GatewayBrowserStreamBroker) {
  const [{ chromium }, { build }] = await Promise.all([import('../../../apps/web/tests/peer-backup-browser.ts'), import('vite')])
  const entry = resolve(import.meta.dirname, '../../../packages/client/ui-sidebar-browser/src/client/browser/rfb.ts')
  const outDir = join(root, 'viewer')
  await build({
    configFile: false, publicDir: false, logLevel: 'error',
    build: { outDir, lib: { entry, name: 'Sidebar', formats: ['iife'], fileName: () => 'viewer.js' } },
  })
  const identities = new Map<string, number>()
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'text/html')
    if (req.url === '/viewer') return res.end('<!doctype html><body style="height:100vh;margin:0"></body>')
    if (req.url !== '/desk') return res.writeHead(404).end()
    res.end(`<!doctype html><body><script>
      function paint() {
        document.body.style.background = localStorage.getItem('signed-in') ? 'lime' : 'red'
      }
      paint()
      addEventListener('keydown', event => {
        if (event.key === 'k') { localStorage.setItem('signed-in', 'yes'); paint() }
      })
    </script></body>`)
  })
  server.on('upgrade', (req, socket, head) => {
    const ticket = new URL(req.url!, 'http://localhost').searchParams.get('ticket')!
    const publicId = identities.get(ticket)
    if (publicId === undefined) return socket.destroy()
    identities.delete(ticket)
    void broker.acceptVncUpgrade(req, socket, head, ticket, publicId).catch(() => socket.destroy())
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const closeServer = async () => {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
  let browser: Awaited<ReturnType<typeof chromium.launch>>
  try {
    browser = await chromium.launch({ executablePath, chromiumSandbox: true })
  } catch (error) {
    await closeServer()
    throw error
  }
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Loopback listener missing')
  const origin = 'http://127.0.0.1:' + address.port
  return {
    url: origin + '/desk',
    async close() {
      try { await browser.close() } finally { await closeServer() }
    },
    async connect({ streamTicket, wsPath, vncPassword }: ViewerTicket, publicId: number) {
      identities.set(streamTicket, publicId)
      const page = await browser.newPage()
      await page.goto(origin + '/viewer')
      await page.addScriptTag({ path: join(outDir, 'viewer.js') })
      await page.evaluate(({ wsPath, vncPassword }) => {
        const { RFB } = (window as SidebarWindow).Sidebar
        const viewer = new RFB(document.body, 'ws://' + location.host + wsPath, { credentials: { password: vncPassword } })
        viewer.scaleViewport = true
        for (const event of ['connect', 'disconnect', 'securityfailure']) {
          viewer.addEventListener(event, () => { document.body.dataset.state = event })
        }
      }, { wsPath, vncPassword })
      await page.locator('body[data-state="connect"]').waitFor({ timeout: 10_000 })
      return {
        async expectScreen(color: 'red' | 'lime') {
          await page.waitForFunction(expected => {
            const canvas = document.querySelector('canvas')
            const ctx = canvas?.getContext('2d')
            if (!canvas || !ctx || document.body.dataset.state !== 'connect') return false
            const [red, green] = ctx.getImageData(canvas.width / 2, canvas.height / 2, 1, 1).data
            return expected === 'red' ? red! > 180 && green! < 80 : green! > 180 && red! < 80
          }, color, { timeout: 12_000 })
        },
        async signIn() {
          await page.locator('canvas').click()
          await page.keyboard.press('k')
        },
        disconnected: () => page.locator('body[data-state="disconnect"]').waitFor({ timeout: 5_000 }),
      }
    },
  }
}
