/** Browser plugin owning Session export download state and its shared modal. */

import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import {
  downloadTextFile,
  observeUserDocSave,
  type ClientContext,
  type ISessions,
  type SessionId,
} from '@deepseek-ai/dsh-client-runtime/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-commands/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import { SessionLogDownloadController } from './controller.ts'
import type { SessionLogDownloadDialogInjected } from './Dialog.tsx'
import { SessionLogDownloadHeaderAction } from './HeaderAction.tsx'
import { SessionLogDownloadMobileHeaderAction } from './MobileHeaderAction.tsx'
import { SessionLogExportWorkspaceMenuItem } from './WorkspaceMenuItem.tsx'
import { en, NS, zh, type SessionLogDownloadKey } from './locales.ts'
import { formatSessionMarkdown, sessionMarkdownFilename } from './markdown.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    sessionLogDownload: SessionLogDownloadController
  }
}

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    'session-log-download': SessionLogDownloadKey
  }
}

export type { SessionLogDownloadEntry, SessionLogDownloadState } from './controller.ts'
export { formatSessionMarkdown, sessionMarkdownFilename } from './markdown.ts'

export const inject = ['slots', 'locale', 'connection']

/**
 * Provide the download controller and mount its modal into the Session Header.
 * @param ctx - browser context carrying slots and locale services.
 */
export function apply(ctx: ClientContext): void {
  const connection = ctx.get('connection') as ConnectionHandle
  const readSessions = (): ISessions | undefined => ctx.get('sessions') as ISessions | undefined
  const controller = new SessionLogDownloadController(
    undefined,
    undefined,
    url => connection.privateResourceUrl?.(url) ?? url,
    sessionId => readSessions()?.runtimeTargetFor?.(sessionId),
  )
  ctx.provide('sessionLogDownload', controller)
  ctx.effect(() => async () => { await controller.dispose() }, 'session-log-download: browser download lifecycle')
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'session-log-download: browser dictionaries')
  ctx.on('command/executed', (sessionId, commandName, result) => {
    if (commandName === 'export' && result.kind === 'success') void controller.download(sessionId)
  })
  const canSaveToDocuments = observeUserDocSave(ctx)
  const buildMarkdown = (sessionId: SessionId): { readonly fileName: string; readonly text: string } | undefined => {
    const sessions = readSessions()
    const snapshot = sessions?.binding(sessionId)?.session.getSnapshot()
    if (snapshot === undefined) return undefined
    const title = sessions?.list.getSnapshot().byId[sessionId]?.title
    return {
      fileName: sessionMarkdownFilename(sessionId, title),
      text: formatSessionMarkdown(snapshot, title),
    }
  }
  const injectFace = (): SessionLogDownloadDialogInjected => ({
    hooks: { sessionLogDownload: controller.store, canSaveToDocuments },
    request: (sessionId: SessionId) => controller.download(sessionId),
    dismiss: (sessionId: SessionId) => { controller.dismiss(sessionId) },
    downloadMarkdown: (sessionId: SessionId) => {
      const doc = buildMarkdown(sessionId)
      if (doc !== undefined) downloadTextFile(doc.text, doc.fileName, 'text/markdown; charset=utf-8')
    },
    saveMarkdownToDocuments: (sessionId: SessionId) => {
      const doc = buildMarkdown(sessionId)
      if (doc !== undefined) {
        ctx.get('userDocSave')?.open({
          kind: 'text',
          fileName: doc.fileName,
          mediaType: 'text/markdown; charset=utf-8',
          text: doc.text,
        })
      }
    },
    saveZipToDocuments: (sessionId: SessionId) => controller.saveZipToDocuments(
      sessionId,
      (source) => { ctx.get('userDocSave')?.open(source) },
    ),
  })
  ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
    name: 'conversation.session.header.utilities',
    id: 'session-log-download',
    locale: NS,
    inject: injectFace,
  }, SessionLogDownloadHeaderAction))
  ctx.slots.inject('shell.mobile.header.actions', () => ctx.slots.register({
    name: 'shell.mobile.header.actions',
    id: 'session-log-download',
    locale: NS,
    inject: injectFace,
  }, SessionLogDownloadMobileHeaderAction))
  ctx.slots.inject('sidebar.workspaces.session.menu.item', () => ctx.slots.register({
    name: 'sidebar.workspaces.session.menu.item',
    id: 'session-log-export',
    order: 425,
    locale: NS,
    inject: injectFace,
  }, SessionLogExportWorkspaceMenuItem))
}

export type { SessionLogDownloadDialogInjected, SessionLogDownloadDialogProps } from './Dialog.tsx'
