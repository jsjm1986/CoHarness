/**
 * Platform-singleton module-table. These are the ONLY entities the shell
 * shares into the frozen module table — fetch bundles resolve their externals
 * against exactly this set through the loader's require. Keys come from the
 * platform constant module ({@link ./platform.ts}, the single source
 * of truth with the tsdown client externals); values stay shell-static
 * imports so every bundle sees the same instance.
 */
import * as React from 'react'
import * as ReactJsxRuntime from 'react/jsx-runtime'
import * as ReactDom from 'react-dom'
import * as ReactDomClient from 'react-dom/client'
import * as Cordis from '@deepseek-ai/cordis'
import * as Zod from 'zod'
import * as TanstackReactVirtual from '@tanstack/react-virtual'
import * as UiSlots from '@deepseek-ai/dsh-client-ui-slots'
import * as UiDockkit from '@deepseek-ai/dsh-client-ui-dockkit'
import * as UiPrimitives from '@deepseek-ai/dsh-client-ui-primitives'
import type { PlatformModule } from './platform.ts'

/** A shell supplies one coherent React runtime for the lifetime of a mounted document. */
export interface ReactRuntime {
  readonly react: typeof React
  readonly 'react/jsx-runtime': typeof ReactJsxRuntime
  readonly 'react-dom': typeof ReactDom
  readonly 'react-dom/client': typeof ReactDomClient
}

/**
 * Build the static table handed to the module loader at boot.
 * @param runtime - optional shell-owned React modules resolved as one group.
 * @returns module specifier → exported entity (one entry per platform word).
 */
export function getStaticModules(runtime?: ReactRuntime): Record<string, unknown> {
  // The satisfies pin is the projection contract: a word added to
  // PLATFORM_MODULES without a static import here (or vice versa) fails to
  // compile instead of drifting into a runtime require miss.
  return {
    'react': runtime === undefined ? React : runtime.react,
    'react/jsx-runtime': runtime === undefined ? ReactJsxRuntime : runtime['react/jsx-runtime'],
    'react-dom': runtime === undefined ? ReactDom : runtime['react-dom'],
    'react-dom/client': runtime === undefined ? ReactDomClient : runtime['react-dom/client'],
    '@deepseek-ai/cordis': Cordis,
    'zod': Zod,
    '@tanstack/react-virtual': TanstackReactVirtual,
    '@deepseek-ai/dsh-client-ui-slots': UiSlots,
    '@deepseek-ai/dsh-client-ui-primitives': UiPrimitives,
    '@deepseek-ai/dsh-client-ui-dockkit': UiDockkit,
  } satisfies Record<PlatformModule, unknown>
}
