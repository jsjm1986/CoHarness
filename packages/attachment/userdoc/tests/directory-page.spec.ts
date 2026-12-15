/** Directory cursors span matching immediate children in the store's advertised order. */
import { expect, it } from 'vitest'
import { defaultUserDocDirectoryPage, UserDocDirectoryId, UserDocId } from '../src/index.ts'

const root = UserDocDirectoryId('')
const directories = ['Alpha', 'Beta', 'Delta', 'Epsilon', 'Gamma'].map(name =>
  ({ name, path: `/documents/${name}`, directoryId: UserDocDirectoryId(name), modifiedAt: 1 }))
const documents = ['beta.txt', 'data.pdf', 'alpha.txt'].map(name => ({
  name, path: `/documents/${name}`, docId: UserDocId(name), modifiedAt: 1, bytes: 4,
  mediaType: name.endsWith('.txt') ? 'text/plain' : 'application/pdf',
}))
const store = { listDirectory: async () => ({ directoryId: root, directories, documents }) }

it('bounds mixed directory pages and resumes inside either group without repeating a row', async () => {
  const query = { limit: 3, sort: 'name-asc' } as const
  const first = await defaultUserDocDirectoryPage(store, root, query)
  expect(first.directories).toEqual(directories.slice(0, 3))
  expect(first.documents).toEqual([])
  expect(first).toMatchObject({ totalDocuments: 3, totalDirectories: 5 })
  expect(first.nextCursor).toBeDefined()
  const second = await defaultUserDocDirectoryPage(store, root, { ...query, cursor: first.nextCursor! })
  expect(second.directories).toEqual(directories.slice(3))
  expect(second.documents).toEqual([documents[2]])
  expect(second.nextCursor).toBeDefined()
  const last = await defaultUserDocDirectoryPage(store, root, { ...query, cursor: second.nextCursor! })
  expect(last.directories).toEqual([])
  expect(last.documents).toEqual(documents.slice(0, 2))
  expect(last.nextCursor).toBeUndefined()
})

it('filters directory names before slicing while type and sort apply to documents', async () => {
  const page = await defaultUserDocDirectoryPage(store, root, { query: '  a  ', type: 'text', sort: 'name-desc', limit: 6 })
  expect(page.directories.map(entry => entry.name)).toEqual(['Alpha', 'Beta', 'Delta', 'Gamma'])
  expect(page.documents.map(entry => entry.name)).toEqual(['beta.txt', 'alpha.txt'])
  expect(page).toMatchObject({ totalDocuments: 2, totalDirectories: 4 })
  expect(page.nextCursor).toBeUndefined()
})

it('leaves the full page capacity to document-only lookups', async () => {
  const page = await defaultUserDocDirectoryPage(store, root, { documentsOnly: true, limit: 2, sort: 'name-asc' })
  expect(page.directories).toEqual([])
  expect(page.documents).toEqual([documents[2], documents[0]])
  expect(page).toMatchObject({ totalDocuments: 3, totalDirectories: 0, nextCursor: '2' })
})

it('honors cancellation while collecting directory metadata', async () => {
  const controller = new AbortController()
  const reason = new Error('closed listing')
  const listing = { listDirectory: async () => { controller.abort(reason); return store.listDirectory() } }
  await expect(defaultUserDocDirectoryPage(listing, root, {}, controller.signal)).rejects.toBe(reason)
})
