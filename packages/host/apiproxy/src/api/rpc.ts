/**
 * Four-quadrant RPC message model. Channels and messages are decoupled: HTTP,
 * WebSocket, and in-process SSE are physical carriers, while logical messages
 * are channel-independent and form a four-member discriminated union.
 * api/ contract layer: zero Node dependencies, importable from the browser.
 */

import type { z as zCore } from 'zod'
type ZodIssue = zCore.core.$ZodIssue
import type { Branded } from '@deepseek-ai/dsh-brand'
import type { MessageId } from '@deepseek-ai/dsh-llm/brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionActivity } from '@deepseek-ai/dsh-workspace/types'

/**
 * Message correlation id: the initiator mints it on a request; a response
 * echoes the matching request's rpcId and never mints a new one.
 */
export type RpcId = Branded<'rpc-id'>

/**
 * Brands a string as RpcId (same precedent as core `SessionId()`). Minted by the initiator:
 * client-request → client mints; server-request → host mints (answerable frames get a stable
 * logical id, pure pushes mint a fresh one each time).
 * @param id - Raw id string (implementations mint UUIDs; tests may pass fixtures).
 * @returns The same string, branded (compile-time cast, zero runtime cost).
 */
export function RpcId(id: string): RpcId {
  return id as RpcId
}

/** Error code → details type map (a second table isomorphic to RpcMethodMap). New code = one row here + one branch in the error schema. */
export interface RpcErrorDetailsMap {
  'bad-request': { issues: ZodIssue[] }
  'cancelled': {}
  'desktop-unavailable': { reason: 'headless' | 'disabled' }
  'collaboration-forbidden': {
    sessionId?: SessionId
    action: 'read' | 'write' | 'manage' | 'approve'
    reason: 'not-member' | 'conversation-not-found' | 'forbidden' | 'visibility-locked' | 'gateway-unavailable'
  }
  'session-not-found': { sessionId: SessionId }
  'prompt-durability-unavailable': { sessionId: SessionId }
  /**
   * Archiving was refused because the session still has running work;
   * `activity` names the families the providers reported, so a caller can
   * retry with `stopActivity` after telling the user what will stop.
   */
  'session-active': { sessionId: SessionId; activity: readonly SessionActivity[] }
  /** Pinning was refused because the session is archived; unarchive first. */
  'session-archived': { sessionId: SessionId }
  /**
   * Cold resume found the session's write lease held by another live Host
   * process; the caller should surface the contention instead of retrying.
   */
  'session-writer-held': { sessionId: SessionId }
  /** Restored history cannot resume its old inbox, tools or plugin composition. */
  'recovery-read-only': { sessionId: SessionId }
  'model-unavailable': { provider: string; model: string }
  'model-forbidden': { provider: string; model: string }
  'session-conflict': { sessionId: SessionId; requestedCwd: string; existingCwd?: string }
  'ssh-target-conflict': { sessionId: SessionId; requestedSshTarget: number; existingSshTarget?: number }
  /** The caller is not currently qualified for the session's bound SSH execution target. */
  'ssh/forbidden': {}
  'invalid-time-zone': { value: string }
  'workspace-attach-failed': { sessionId: SessionId; workspaceId: string }
  'workspace-not-found': { workspaceId: string }
  'workspace-invalid-path': { path: string }
  'workspace-name-conflict': { name: string }
  'workspace-move-invalid': { workspaceId: string; sessionId: SessionId; beforeSessionId?: SessionId }
  'workspace-file/not-found': { sessionId: SessionId; path: string }
  'workspace-file/outside-workspace': { sessionId: SessionId; path: string }
  'workspace-file/not-directory': { sessionId: SessionId; path: string }
  'workspace-file/not-regular-file': { sessionId: SessionId; path: string }
  'workspace-file/not-text': { sessionId: SessionId; path: string }
  'workspace-file/too-large': { sessionId: SessionId; path: string; limit: number }
  'workspace-file/unsupported-address': { sessionId: SessionId }
  'workspace-file/stale-version': { sessionId: SessionId; path: string }
  'workspace-file/unknown-session': { sessionId: SessionId }
  'directory-unreadable': { path: string }
  'directory-exists': { path: string }
  'directory-create-failed': { path: string }
  'directory-picker-unavailable': { capability: string }
  'agent-preset-read-only': { agentPreset: string; reason: string }
  'agent-preset-locked': { sessionId: SessionId; agentPreset: string }
  'agent-preset-conflict': { sessionId: SessionId; requestedPreset: string; existingPreset?: string }
  'agent-preset-not-found': { agentPreset: string; available: string[] }
  'agent-preset-invalid': { agentPreset: string; reason: string }
  'agent-busy': { reason: string }
  'attachment-error': { reason: string }
  'document-error': { reason: string }
  'queue-item-not-found': { itemId: MessageId }
  'steer-unavailable': { itemId: MessageId }
  /**
   * A settings write was refused (schema validation, unknown namespace,
   * read-only provider, or storage failure); the message is the seam's text.
   */
  'settings-rejected': { ns: string; reason?: 'project' | 'provider' | 'organization' | 'deployment' | 'account' }
  /**
   * A settings write carried an `expectedRevision` the namespace has already
   * moved past: another writer (tab, editor, or an external file edit) landed
   * first. The details carry both revisions so a client can re-read and retry.
   */
  'settings-conflict': { ns: string; expected: number; actual: number }
  /** A credential write was refused (read-only shadowing layer or storage failure); the message is the seam's own text. */
  'credential-rejected': { ref: string }
  /**
   * Interrogating a draft provider endpoint did not produce a model listing:
   * no adapter family serves the namespace, the protocol has no listing this
   * build can read, or the endpoint was unreachable, refused the credential,
   * or answered with something else. The message is the adapter's own text —
   * it is what the form shows before falling back to hand-entry — and the
   * details name the endpoint asked, never the credential offered.
   */
  'model-discovery-failed': { settingsNs: string; baseURL?: string }
  'title-invalid': { sessionId: SessionId }
  'fork-unavailable': { sessionId: SessionId }
  'subagent-parent-unavailable': { parentSessionId: SessionId }
  'subagent-not-found': { parentSessionId: SessionId; childSessionId: SessionId }
  'subagent-catalog-diagnostic': {
    parentSessionId: SessionId
    childSessionId: SessionId
    reason: 'corrupt' | 'unsupported' | 'unavailable'
  }
  'subagent-not-resumable': { childSessionId: SessionId }
  'subagent-unauthorized': { childSessionId: SessionId }
  'subagent-delivery-unavailable': { childSessionId: SessionId }
  /**
   * The session's job list no longer carries a row under that id — unknown to
   * the registry or owned by another session read through the same fence, so
   * the client renders one story.
   */
  'job-not-found': { sessionId?: SessionId; jobId: string }
  'internal': {}
}

/** Closed error-code union (the keys of RpcErrorDetailsMap). */
export type RpcErrorCode = keyof RpcErrorDetailsMap

/**
 * Distributive union expanded from the map: code is the discriminant, so
 * `switch (error.code)` narrows details. details is required (internal uses an explicit {}).
 */
export type RpcError = {
  [C in RpcErrorCode]: { code: C; message: string; details: RpcErrorDetailsMap[C] }
}[RpcErrorCode]

/** Business success/failure result: the result slot of a unary response; methods never throw business errors. */
export type RpcResult<T> = { ok: true; value: T } | { ok: false; error: RpcError }

/**
 * Failure the wire may carry: the closed /api domain union, or any declared
 * Remote code the Typert Gateway forwards through the same channel.
 */
export interface RpcWireFailure {
  readonly code: string
  readonly message: string
  readonly details: object
}

/** Wire-carried result: producers narrow to RpcResult; envelopes accept the open failure space. */
export type RpcWireResult<T> = { ok: true; value: T } | { ok: false; error: RpcWireFailure }

/**
 * Fold a transport exception into the RpcResult error branch (unified error
 * API; 'internal' as the catch-all code). Lives with RpcResult so every
 * carrier consumer folds the same way.
 * @param error - the thrown value from the carrier.
 * @returns the error branch of an RpcResult.
 */
export function transportError<T>(error: unknown): RpcResult<T> {
  return {
    ok: false,
    error: { code: 'internal', message: error instanceof Error ? error.message : String(error), details: {} },
  }
}

/**
 * Signature-layer narrow form, request side (domain-interface view, shared by
 * both directions): rpcId is explicit in the signature, never mixed into the
 * business payload; the type tag and method are filled in by the carrier layer.
 */
export interface RpcRequest<P> {
  rpcId: RpcId
  payload: P
}

/** Signature-layer narrow form, response side: rpcId always echoes the matching request. */
export interface RpcResponse<T> {
  rpcId: RpcId
  result: RpcResult<T>
}

// ---- Wire full forms: four named members of a discriminated union (discriminant = the four `type` literals) ----

/** Call initiated by the client (wire carrier: POST /api/<method> body). */
export interface ClientRequest {
  type: 'client-request'
  rpcId: RpcId
  method: string
  payload: unknown
}

/** Response to a ClientRequest (wire carrier: the HTTP response body of that POST); rpcId echoed. */
export interface ServerResponse {
  type: 'server-response'
  rpcId: RpcId
  result: RpcWireResult<unknown>
}

/**
 * Message initiated by the server (wire carrier: downstream stream frame). Answerable interactions
 * (approval/question requested — stable rpcId, reused on replay) and pure pushes
 * (session/event etc. — rpcId identifies that one push) share this shape; whether a
 * response is expected is determined statically by method (a strict dichotomy, no third kind).
 */
export interface ServerRequest {
  type: 'server-request'
  rpcId: RpcId
  method: string
  payload: unknown
}

const serverRequestJsonMemo = Symbol('serverRequestJson')

/**
 * Serialize one server-initiated frame as its wire `ServerRequest` envelope,
 * memoized per frame object: the stream queue's byte accounting and the
 * carrier that later writes the frame share one serialization instead of
 * stringifying a large tool result twice. Throws like `JSON.stringify` for a
 * payload it cannot serialize.
 * @param frame - narrow request form whose payload carries the method as `type`.
 * @returns the envelope JSON text.
 */
export function serverRequestJson(frame: RpcRequest<{ type: string }>): string {
  const cached = (frame as { [serverRequestJsonMemo]?: string })[serverRequestJsonMemo]
  if (cached !== undefined) return cached
  const envelope: ServerRequest = {
    type: 'server-request',
    rpcId: frame.rpcId,
    method: frame.payload.type,
    payload: frame.payload,
  }
  const json = JSON.stringify(envelope)
  if (Object.isExtensible(frame)) Object.defineProperty(frame, serverRequestJsonMemo, { value: json })
  return json
}

/** Response to a ServerRequest (wire carrier: POST /api/respond body); rpcId echoed, never minted anew. */
export interface ClientResponse {
  type: 'client-response'
  rpcId: RpcId
  result: RpcWireResult<unknown>
}

/** Authoritative wire full-form union; narrow via `switch (message.type)`. */
export type RpcMessage = ClientRequest | ServerResponse | ServerRequest | ClientResponse

/**
 * Carrier receipt (not an RpcMessage — it belongs to the carrier layer, same
 * discipline as "HTTP status describes only the carrier"): the HTTP response
 * body of the POST carrying a client-response. Late/duplicate responses yield not-pending.
 */
export type RpcReceipt = { accepted: true } | { accepted: false; reason: 'not-pending' | 'bad-response' }
