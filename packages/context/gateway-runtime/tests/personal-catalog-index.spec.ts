/** Exact UTF-8 request sizing and the amount of order information consumed by a personal directory update. @module */
import { expect, it } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { PersonalCatalogIndex } from '../src/personal-catalog-index.ts'

it('sizes multibyte changes and revision growth without reading unrelated Session order', () => {
  const recent = SessionId('recent'), old = SessionId('旧'), newest = SessionId('新')
  const first = { sessionId: recent, updatedAt: 7, blank: false, title: 'Current' }
  const second = { sessionId: old, updatedAt: 5, blank: false, title: '上一条' }
  const workspace = { workspaceId: WorkspaceId('工作区'), path: '/文件', title: '目录', sessionIds: [old, recent],
    createdAt: '2026-11-29T00:00:00.000Z', updatedAt: '2026-11-29T00:00:00.000Z' }
  const initial = { items: [workspace], conversations: [first, second] }
  const order = new Proxy([recent, old], { get() { throw new Error('Unchanged Session order was inspected') } })
  const index = new PersonalCatalogIndex(initial, new Set(), order)
  const size = (revision: number) => Buffer.byteLength(JSON.stringify({ revision, ...index.rows() }))
  index.recordFullBytes(9, size(9))
  const renamed = { ...second, title: '新しい "名称"' }
  expect(index.updateConversations(new Map([[old, renamed]]), order)).toEqual({ put: [renamed] })
  expect(index.fullBytes(10)).toBe(size(10))
  const updatedWorkspace = { ...workspace, title: '新工作区', sessionIds: [old] }
  expect(index.updateWorkspaces([updatedWorkspace])).toEqual({ put: [updatedWorkspace] })
  const later = { ...first, sessionId: newest, title: '🎉' }
  expect(index.updateConversations(new Map([[recent, undefined], [newest, later]]), [newest, old])).toEqual({
    put: [later], drop: [recent], first: [newest],
  })
  expect(index.fullBytes(100)).toBe(size(100))
  expect(index.rows()).toEqual({ items: [updatedWorkspace], conversations: [later, renamed] })
})

it('keeps full body sizing stable for repeated removals and an ordered Workspace inserted during a full observation', () => {
  const id = WorkspaceId('work')
  const base = { workspaceId: id, path: '/work', title: 'Work', sessionIds: [], createdAt: 'now', updatedAt: 'now' }
  const alternative = { ...base, workspaceId: WorkspaceId('alternative') }
  const prior = new PersonalCatalogIndex({ items: [base] }, new Set(), undefined)
  prior.recordFullBytes(8, Buffer.byteLength(JSON.stringify({ revision: 8, ...prior.rows() })))
  const current = new PersonalCatalogIndex({ items: [alternative, base], conversations: [] }, new Set(), [])
  current.inheritBytes(prior, { put: [alternative], drop: ['already absent'], first: [alternative.workspaceId] }, undefined)
  expect(current.fullBytes(9)).toBe(Buffer.byteLength(JSON.stringify({ revision: 9, ...current.rows() })))
  expect(current.replaceWorkspaces([base, alternative])).toEqual({ first: [id] })
})

it('rejects an incomplete replacement order before it can be materialized as a directory', () => {
  const a = SessionId('a'), b = SessionId('b'), c = SessionId('c')
  const row = (sessionId: typeof a) => ({ sessionId, updatedAt: 5, blank: false })
  const first = new PersonalCatalogIndex({ items: [], conversations: [row(a), row(b)] }, new Set(), [a, b])
  expect(first.updateConversations(new Map([[a, undefined], [c, row(c)]]), [c])).toBe(false)
  expect(() => first.rows()).toThrow('order refers to absent Session')
  const second = new PersonalCatalogIndex({ items: [], conversations: [row(a), row(b)] }, new Set(), [a, b])
  expect(second.updateConversations(new Map(), [b, b])).toBe(false)
})
