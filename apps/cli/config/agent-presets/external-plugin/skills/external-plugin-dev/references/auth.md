# Who is on the other side

A quick tunnel URL is public: anyone holding it reaches the plugin port. Treat every route as anonymous until the plugin proves otherwise. **Ask the user before choosing** — they own the consequence.

## Ask once, with concrete options

> 这个入口给谁用？访问者怎么证明自己有权访问？
> A. 完全匿名：拿到链接就能用（只放无副作用或只读操作）
> B. 一次性码：链接里带一个用一次就失效的 code，适合分享给某个人的临时任务
> C. 固定令牌：URL 或请求头携带 bearer token，可随时在插件里换掉
> D. 其他组织已有机制：用户明确说明后再设计

If the user does not care, default to **C + revoke**, never to A for anything that changes files, starts sessions, or spends model tokens.

## Implementations that fit an external plugin

| Choice | Implementation | Watch out for |
|---|---|---|
| Anonymous | No credential check. | Put only explicitly approved low-risk work there; log every call; rate-limit. |
| One-time code | Random 32-hex value in the URL (`?code=…`), stored in memory with expiry, deleted on first successful use. | URLs enter browser history and referrers; expire quickly. |
| Bearer token | `Authorization: Bearer <token>` or `?token=`, generated at plugin start and held in memory or a private file. | Never publish it in the status file, echo it in responses, or write it to logs. |
| Existing harness session | Not available on a plugin-owned port. The harness principal assertion belongs to the harness web server, which must not be exposed. | Say so instead of inventing a cookie check. |

## Constant-time token comparison

`timingSafeEqual` throws for different lengths, and naive string comparison is length/byte dependent. Use UTF-8 buffers and check length first:

```js
import { timingSafeEqual } from 'node:crypto'

function safeTokenEqual(actual, expected) {
  if (typeof actual !== 'string' || typeof expected !== 'string') return false
  const a = Buffer.from(actual, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  return a.length === b.length && timingSafeEqual(a, b)
}
```

The length comparison itself is not secret-bearing in this threat model; the equality of equal-length bytes is constant-time.

## Rate limiting

Anonymous and token-protected public endpoints both need simple abuse control. A small in-memory fixed-window limiter is enough for the template scale:

- key by remote IP for browser/action routes, or use one global bucket when the action spends model tokens;
- fail with `429` and a short JSON error rather than queueing unbounded work;
- reset windows on plugin reload — that is acceptable because this is abuse protection, not a billing guarantee;
- pair rate limiting with body limits and the persistent FIFO queue in `async-jobs.md`.

## Rules for all choices

Visitor authentication answers only “who may call this endpoint”. It does not authorise model or tool execution in a gateway-managed Runtime: even a valid token arrives at a plugin HTTP handler with no interactive gateway principal. Any action that starts an agent session must additionally follow `session-trigger.md`.

- Authenticate before any side effect and before reading a request body.
- Compare secrets with `safeTokenEqual`; never log or return them.
- Bound input: body ≤ 64 KiB by default; reject unknown content types with `415`, unknown methods with `405` plus `Allow`, oversize bodies with `413`, and bad credentials with `401`.
- Outside text stays untrusted: label it in prompts and never let it select tools, presets, paths, or sessions.
- Expose exactly the actions the user approved — nothing “helpfully” extra.
