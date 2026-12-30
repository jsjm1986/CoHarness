/**
 * Browser half: register `files` as a right-Sidebar tab type.
 *
 * The public two-stage path, unmodified: the type into `ctx.sidebarRightTabs`,
 * the body into the keyed `sidebar.right.pane.tab` seat and the chip title into
 * the keyed `sidebar.right.pane.tab.title` seat, both under the type's `id`.
 *
 * The file split is this package's layering: what the type IS
 * (`definition.tsx`), what it keeps (`store.ts`), how it lists (`face.ts`), what
 * it draws (`FilesBody.tsx`, `FilesTitle.tsx`), what it says (`locales.ts`),
 * and this module, which only wires them together.
 */
import type { ShortcutCommandId } from '@deepseek-ai/dsh-client-shortcuts/client'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import { downloadWorkspaceFile, uploadWorkspaceFile } from '@deepseek-ai/dsh-client-runtime/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import { FILES_ID, filesDefinition } from './definition.tsx'
import { createList, createWatch, directoryRelative, filesFace } from './face.ts'
import { FilesBody } from './FilesBody.tsx'
import { FilesTitle } from './FilesTitle.tsx'
import { en, zh } from './locales.ts'
import { createFilesStore } from './store.ts'

export type { SidebarFilesKey } from './locales.ts'
export type { DirLevel, FilesState, FilesTabState, LevelState } from './store.ts'
export type { FilesInjected, ListWorkspaceDirectory, WorkspaceFilesListApi } from './face.ts'
export type { FilesBodyProps } from './FilesBody.tsx'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    /** Workspace directory actions after the file tree's reload control. */
    'sidebar.right.tab.files.actions': {
      kind: 'list'
      scope: 'session'
      owner: {
        /** Absolute directory path displayed by the file tree. */
        readonly absolutePath: string
      }
    }
  }
}

/** This package's copy namespace. */
const NS = 'sidebarFiles'

/**
 * Required browser services: the tab registry, the keyed seat, the connection
 * for per-target API access, Sessions for workspace-root and target resolution,
 * the workspace-resources change feed, and copy.
 */
export const inject = ['slots', 'locale', 'sidebarRightTabs', 'sidebarRight', 'connection', 'sessions', 'workspaceResources']

/**
 * Client plugin body: register the type, its dictionaries, its body, and its chip title.
 * @param ctx - client root context carrying the registry, the slots, and the Host API face.
 */
export function apply(ctx: ClientContext): void {
  const t = ctx.locale.bind(NS)
  ctx.inject(['shortcuts'], (ctx) => {
    ctx.effect(() => ctx.shortcuts.register({
      id: 'workspace.files' as ShortcutCommandId, label: () => t('guide.title'), aliases: ['workspace files', 'files'],
      defaults: {
        'desktop:macos': { code: 'KeyP', modifiers: ['primary'] },
        'desktop:windows': { code: 'KeyP', modifiers: ['primary'] },
        'desktop:linux': { code: 'KeyP', modifiers: ['primary'] },
        'web:macos': { code: 'KeyP', modifiers: ['primary', 'alt'] },
        'web:windows': { code: 'KeyP', modifiers: ['primary', 'alt'] },
      },
      // Each tab plugin owns its command's availability, localized refusal, and tab kind.
      /* jscpd:ignore-start */
      regions: ['page', 'editable', 'terminal'], modals: [],
      resolve: ({ target: element }) => {
        const target = ctx.sidebarRight.commandTarget(element)
        if (target === undefined) return { status: 'blocked', reason: t('shortcut.noSession') }
        return { status: 'handled', run: () => { ctx.sidebarRight.openTabFromTarget('files', target) } }
      },
      /* jscpd:ignore-end */
    }), 'ui-sidebar-files: shortcut')
  })
  ctx.effect(() => ctx.sidebarRightTabs.register(filesDefinition(t)), 'ui-sidebar-files: files type')
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'ui-sidebar-files: dictionaries')

  const store = createFilesStore()
  const connection = ctx.get('connection') as ConnectionHandle
  const cwdOf = (sessionId: SessionId): string | undefined => ctx.sessions.list.getSnapshot().byId[sessionId]?.cwd
  const targetOf = (sessionId: SessionId) => ctx.sessions.runtimeTargetFor?.(sessionId) ?? { kind: 'base' as const }
  const transportOf = (sessionId: SessionId) => {
    const target = targetOf(sessionId)
    return target.kind === 'base' ? connection : connection.forTarget?.(target)
  }
  const inject = filesFace(
    createList(sessionId => transportOf(sessionId)?.api.workspaceFiles, (_sessionId, path) => directoryRelative(path, cwdOf(_sessionId))),
    createWatch(ctx.workspaceResources, targetOf, (_sessionId, path) => directoryRelative(path, cwdOf(_sessionId))),
    {
      downloadFile: async (sessionId, path) => {
        const relative = directoryRelative(path, cwdOf(sessionId))
        if (relative === undefined || relative === '') throw new Error(t('download.failed'))
        const outcome = await downloadWorkspaceFile(connection, sessionId, relative, { target: targetOf(sessionId) })
        if (!outcome.ok) throw new Error(outcome.message)
      },
      canDownload: () => ctx.get('deploymentContext')?.getSnapshot().context?.allowDownloads !== false,
      canShare: () => ctx.get('artifactShare')?.available() === true,
      shareFile: (sessionId, path) => {
        const relative = directoryRelative(path, cwdOf(sessionId))
        if (relative) ctx.get('artifactShare')?.open({ kind: 'workspace-file', sessionId, path: relative, runtimeTarget: targetOf(sessionId) })
      },
      saveFileToDocuments: (sessionId, path) => {
        const userDocSave = ctx.get('userDocSave')
        const relative = directoryRelative(path, cwdOf(sessionId))
        if (userDocSave === undefined || relative === undefined || relative === '') return
        userDocSave.open({ kind: 'workspace-file', sessionId, path: relative, runtimeTarget: targetOf(sessionId) })
      },
      uploadFiles: async (sessionId, directoryPath, files, signal) => {
        const relative = directoryRelative(directoryPath, cwdOf(sessionId))
        if (relative === undefined) throw new Error('Workspace directory is unavailable')
        for (const file of files) {
          await uploadWorkspaceFile(connection, sessionId, relative || '.', file, {
            target: targetOf(sessionId),
            signal,
          })
        }
      },
    },
  )
  ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register(
    {
      name: 'sidebar.right.pane.tab', key: FILES_ID, locale: NS, store, inject,
      children: { 'sidebar.right.tab.files.actions': { kind: 'list', scope: 'session' } },
    },
    FilesBody,
  )), 'ui-sidebar-files: files tab body')
  ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register(
    { name: 'sidebar.right.pane.tab.title', key: FILES_ID },
    FilesTitle,
  )), 'ui-sidebar-files: files tab title')
}
