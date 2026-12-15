/** Replayed upload receipts keep the initial reservation when a document is renamed. */
import { join, resolve } from 'node:path'
import { expect, it } from 'vitest'
import { UserDocId, UserDocIncarnationId, UserDocUploadOwnerId } from '@deepseek-ai/dsh-userdoc'
import { validateUploadTarget } from '../src/upload.ts'

const root = resolve('synthetic-documents')
const id = 'b12eac40-3b3c-4f5a-86c9-809cec46cf3d'
const ownerId = UserDocUploadOwnerId('fixture')
const original = {
  uploadId: id, ownerId, name: 'first.txt', directoryId: '', docId: 'first.txt', targetPath: join(root, 'first.txt'),
  bytes: 12, receivedBytes: 12, chunkBytes: 16, fingerprint: 'text', finalSha256: '0'.repeat(64),
  state: 'complete' as const, expiresAt: 500,
}
const identity = { origin: 'upload' as const, createdBy: ownerId, incarnationId: UserDocIncarnationId(id), revision: 2 }
const ref = {
  name: 'second.txt', path: join(root, 'folder', 'second.txt'), docId: UserDocId('folder/second.txt'),
  modifiedAt: 42, bytes: 12, mediaType: 'text/plain',
}

it('accepts a replay at the current address only for the original managed upload', () => {
  const receipt = { ...original, formatVersion: 3 as const, ref: { ...ref, identity } }
  expect(() => { validateUploadTarget(root, id, receipt) }).not.toThrow()
  expect(receipt.targetPath).toBe(join(root, 'first.txt'))
  expect(receipt.ref.docId).toBe('folder/second.txt')
})

it('retains the original path check for an ordinary receipt and unrelated publication', () => {
  const unchanged = { ...ref, docId: UserDocId(original.docId), name: original.name, path: original.targetPath }
  expect(() => { validateUploadTarget(root, id, { ...original, formatVersion: 2, ref: unchanged }) }).not.toThrow()
  expect(() => { validateUploadTarget(root, id, { ...original, formatVersion: 2, ref }) }).toThrow()
  const other = { ...identity, incarnationId: UserDocIncarnationId('65670882-449c-491f-a7ae-4753bd56d3e3') }
  expect(() => { validateUploadTarget(root, id, { ...original, formatVersion: 3, ref: { ...ref, identity: other } }) }).toThrow()
})
