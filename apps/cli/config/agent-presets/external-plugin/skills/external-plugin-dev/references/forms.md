# Interaction forms

All five run on the plugin's own loopback server. Choose by who is on the other side; do not build more than one unless the user asked for a specific pair.

## 1. JSON API and webhook callback

The default for another system.

- `POST /api/<action>` with `content-type: application/json`, body ≤ 64 KiB, parsed in `try/catch`, validated field by field.
- Answer `202` with `{ id }` when the work continues asynchronously; answer `200` with the result when it is immediate.
- A provider that expects a webhook (GitHub-style) needs its signature verified before anything else. The deployment's own intake does this with HMAC-SHA256 over the raw body: `sha256=<hex>` in a signature header, constant-time compare, dedupe by delivery id, `401` on a bad signature. Copy that shape rather than inventing a scheme.

## 2. Pages, forms and files

For a person in a browser.

- `GET /` returns a small self-contained HTML page (inline CSS/JS, no CDN, no secrets in the markup beyond what the visitor already has).
- A form posts to the same JSON route; render the result server-side or with `fetch`.
- Uploads: read the raw body with a bound (`Content-Length` and chunk count), or accept a plain `POST` with the file bytes plus a filename header. Do **not** implement multipart from scratch if a JSON body with base64 will do, and never write an upload to a path the visitor chose.
- Downloads: stream with `content-type` and `content-disposition`; keep everything inside the workspace or the user's document store (`ctx.get('userDocs')`, `ctx.get('fs')`).
- Escape every visitor-supplied string before it enters HTML. This page is public.
- For work that outlives the request, give each submission a random id and a `/result/<id>` page that polls a small status API; that URL is the visitor's recovery link. Keep what it reads on disk so a closed tab, a reload, or a plugin restart still works — see `async-jobs.md`.

## 3. SSE and WebSocket

For long work whose progress matters. For one visitor waiting on one job, polling a small JSON status endpoint every 1–3 s is often simpler than keeping an SSE subscriber registry: it survives reloads and tunnels, and the same endpoint serves the revisit link. Use SSE when many clients need continuous progress or token streaming; SSE needs no library, survives the tunnel, and browsers reopen it automatically.

```js
res.writeHead(200, {
  'content-type': 'text/event-stream; charset=utf-8',
  'cache-control': 'no-store',
  'connection': 'keep-alive',
  'x-accel-buffering': 'no',
})
res.write(`event: progress\ndata: ${JSON.stringify(frame)}\n\n`)
```

- Send a comment (`: keep-alive\n\n`) every 10–15 seconds so idle connections are not cut.
- End with `event: done\ndata: {}\n\n` and `res.end()`; close the connection when the client disconnects (`req.on('close')`) and drop it from the subscriber set.
- WebSocket needs an RFC 6455 handshake and frame codec — that means a dependency in the bundle and the profile's install path with it. Only add it when a real client demands it; state the dependency to the user.

## 4. MCP endpoint

When the outside consumer is another agent or an MCP host.

- This harness **consumes** MCP (`ctx.get('mcpManager')` registers servers); it ships no "publish my plugin as an MCP server" row. A plugin that publishes MCP implements the protocol itself — JSON-RPC 2.0 over a streamable-HTTP endpoint at minimum (`initialize`, `tools/list`, `tools/call`), plus a transport for the host it targets.
- Keep the tool surface small and explicit, and apply the same authentication question as every other form.
- Verify with a raw JSON-RPC `POST` before telling the user it works; an MCP host's failure messages are not a good first debugging channel.

## 5. QR delivery

A convenience for a link that is already public — nothing more.

- The URL changes each tunnel start, so a QR code must be rendered at delivery time, not cached.
- Rendering needs a QR encoder. Either add a small dependency to the bundle and say so, or render it client-side in the page (a hosted QR library means the visitor's browser contacts a third party — only with the user's agreement). Do not send the URL to an unvetted online QR service.
- With no dependency available, hand over the URL text and a command the user can run; report that QR rendering was left out and why.
