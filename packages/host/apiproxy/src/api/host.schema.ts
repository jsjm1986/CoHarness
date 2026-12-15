/**
 * host domain zod schemas (names derived from map keys).
 */

import { z } from 'zod'
import type { DirectoryEntry } from './host.ts'
import type { RequestPayload, ResponseValue } from './rpc-map.ts'
import type { Wire } from './rpc.schema.ts'
import type { ClientComputerId, ClientRuntimeId } from './client-session.ts'

const runtimeId = z.uuid().transform(value => value as ClientRuntimeId)
const computerId = z.uuid().transform(value => value as ClientComputerId)

/** host.describe request payload (empty object literal). */
export const hostDescribeRequestSchema = z.object({}) satisfies z.ZodType<Wire<RequestPayload<'host.describe'>>>

/** host.describe response value. */
export const hostDescribeValueSchema = z.object({
  version: z.string(),
  cwd: z.string(),
  provider: z.string().optional(),
  model: z.string().optional(),
  attachedSessions: z.number().int().nonnegative(),
  home: z.string(),
  canOpenPath: z.boolean(),
  fileManager: z.enum(['finder', 'explorer', 'directory']).nullable().optional(),
  executionAuthorityRequired: z.boolean().optional(),
  computerUseUnavailableReason: z.enum(['headless', 'disabled']).optional(),
  runtimeTarget: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('personal'), runtimeId: runtimeId.optional(), nodeId: computerId.optional(), nodeName: z.string().optional() }),
    z.object({ kind: z.literal('project'), projectId: z.number().int().positive(), runtimeId: runtimeId.optional(), nodeId: computerId.optional(), nodeName: z.string().optional() }),
  ]).optional(),
  workspaceFiles: z.object({
    maxBytes: z.number().int().positive(),
    maxLines: z.number().int().positive(),
    maxEntries: z.number().int().positive(),
    maxResources: z.number().int().positive(),
  }).optional(),
}) satisfies z.ZodType<Wire<ResponseValue<'host.describe'>>>

/** host.pickDirectory request payload (empty object literal). */
export const hostPickDirectoryRequestSchema = z.object({}) satisfies z.ZodType<Wire<RequestPayload<'host.pickDirectory'>>>

/** host.pickDirectory response value; null means the user cancelled. */
export const hostPickDirectoryValueSchema = z.object({
  path: z.string().nullable(),
}) satisfies z.ZodType<Wire<ResponseValue<'host.pickDirectory'>>>

/** Directory row shared by listing entries and breadcrumb crumbs. */
export const directoryEntrySchema = z.object({
  name: z.string(),
  path: z.string(),
  hidden: z.boolean(),
}) satisfies z.ZodType<Wire<DirectoryEntry>>

/** Omit `path` to list the project root in project scope or use the browse backend's default elsewhere. */
export const hostListDirectoryRequestSchema = z.object({
  path: z.string().optional(),
}) satisfies z.ZodType<Wire<RequestPayload<'host.listDirectory'>>>

/** host.listDirectory response value. */
export const hostListDirectoryValueSchema = z.object({
  readOnly: z.boolean().optional(),
  path: z.string(),
  home: z.string(),
  crumbs: z.array(directoryEntrySchema),
  entries: z.array(directoryEntrySchema),
  truncated: z.boolean(),
}) satisfies z.ZodType<Wire<ResponseValue<'host.listDirectory'>>>

/** host.createDirectory request payload: name must be one plain path segment. */
export const hostCreateDirectoryRequestSchema = z.object({
  path: z.string(),
  name: z.string(),
}).refine(
  payload => payload.name.trim() !== '' && payload.name !== '.' && payload.name !== '..'
    && !/[/\\]/.test(payload.name),
  { message: 'host.createDirectory requires a single non-blank path segment name' },
) satisfies z.ZodType<Wire<RequestPayload<'host.createDirectory'>>>

/** host.createDirectory response value: the created directory's absolute path. */
export const hostCreateDirectoryValueSchema = z.object({
  path: z.string(),
}) satisfies z.ZodType<Wire<ResponseValue<'host.createDirectory'>>>
/** host.openPath request payload. */
export const hostOpenPathRequestSchema = z.object({
  path: z.string().min(1),
  action: z.enum(['open', 'reveal']).optional(),
  application: z.string().min(1).optional(),
}) satisfies z.ZodType<Wire<RequestPayload<'host.openPath'>>>

/** host.openPath response value. */
export const hostOpenPathValueSchema = z.object({
  opened: z.literal(true),
  copyRecordWarning: z.literal(true).optional(),
}) satisfies z.ZodType<Wire<ResponseValue<'host.openPath'>>>

/** host.fileApplications request payload. */
export const hostFileApplicationsRequestSchema = z.object({
  path: z.string().min(1),
}) satisfies z.ZodType<Wire<RequestPayload<'host.fileApplications'>>>

/** One OS-registered file handler on the wire. */
export const hostFileApplicationSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  default: z.boolean(),
  icon: z.string().regex(/^data:image\/(?:png|svg\+xml);base64,[A-Za-z0-9+/=]+$/).nullable(),
})

/** host.fileApplications response value. */
export const hostFileApplicationsValueSchema = z.object({
  applications: z.array(hostFileApplicationSchema),
}) satisfies z.ZodType<Wire<ResponseValue<'host.fileApplications'>>>
