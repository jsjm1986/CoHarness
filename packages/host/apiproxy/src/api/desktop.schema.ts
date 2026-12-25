/** Strict desktop gesture payloads and current-user response validation. */
import { z } from 'zod'
import { sessionIdSchema } from './sessions.schema.ts'
import type { RequestPayload, ResponseValue } from './rpc-map.ts'
import type { Wire } from './rpc.schema.ts'

/** Confirmation reads cannot carry an actor or a caller-selected node. */
export const desktopStatusRequestSchema = z.object({ sessionId: sessionIdSchema, capturePreview: z.literal(true).optional(),
  afterFrame: z.string().min(1).max(256).optional() }).strict() satisfies z.ZodType<Wire<RequestPayload<'desktop.status'>>>
/** A save binds the target displayed before the human gesture. */
export const desktopConfirmRequestSchema = desktopStatusRequestSchema.omit({ capturePreview: true, afterFrame: true }).extend({
  rootSessionId: sessionIdSchema, nodeId: z.string().min(1).max(256), desktop: z.string().min(1).max(256), confirmed: z.boolean(),
}).strict() satisfies z.ZodType<Wire<RequestPayload<'desktop.confirm'>>>
/** Coordinator grant state for the session's desktop resource. */
export const desktopOccupancySchema = z.object({
  available: z.boolean(), inUse: z.boolean(), heldByThisSession: z.boolean(), queued: z.number().int().nonnegative(),
}).strict() satisfies z.ZodType<Wire<ResponseValue<'desktop.confirm'>['occupancy']>>
/** Live desktop phase of the conversation; other conversations' identities are not exposed. */
const desktopActivitySchema = z.discriminatedUnion('phase', [
  z.object({ phase: z.literal('applying') }).strict(),
  z.object({ phase: z.literal('waiting'), position: z.number().int().positive() }).strict(),
  z.object({ phase: z.literal('held') }).strict(),
])
/** Current-user state; other participants' confirmations are not exposed. */
export const desktopConfirmationSchema = z.object({
  rootSessionId: sessionIdSchema, nodeId: z.string().min(1), desktop: z.string().min(1),
  userId: z.number().int().positive(), eligible: z.boolean(), confirmed: z.boolean(), occupancy: desktopOccupancySchema,
  idleTtlMs: z.number().int().positive(), activity: desktopActivitySchema.optional(),
}).strict() satisfies z.ZodType<Wire<ResponseValue<'desktop.confirm'>>>
/** Null represents a deployment without a managed desktop policy. */
export const desktopStatusValueSchema = z.union([desktopConfirmationSchema.extend({
  preview: z.object({ intervalMs: z.number().int().positive().optional(), frame: z.object({
    id: z.string().min(1).max(256), mediaType: z.enum(['image/png', 'image/webp']), data: z.string().min(1),
    capturedAt: z.number().int().positive(), app: z.string().optional(), title: z.string().optional(),
  }).strict().optional() }).strict().optional(),
}),
z.object({ unavailableReason: z.enum(['headless', 'disabled']) }).strict(),
]).nullable() satisfies z.ZodType<Wire<ResponseValue<'desktop.status'>>>
