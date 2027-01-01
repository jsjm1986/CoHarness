# Profile 管理

[English](boot.md) | 中文

[boot 包组](../../packages/boot/README.zh.md)负责 launcher 提供的 profile 访问与插件管理器。[插件管理器](../../packages/boot/plugin-manager/README.zh.md)文档说明持久化、重载与包操作行为。

## 管理记录

`PluginEntryId` 标识一个 Loader 条目；调用方从 `listPlugins` 获取，不自行拼接 patch id。

`PluginInfo` 包含模块标识、实际启停状态和 fiber 阶段，以及唯一的 `patchId` 或 `readOnlyReason`。

`BundleInfo` 包含包名、可选的安装版本、组合层选择状态、删除可用性、可选的解析错误，以及——对 profile 自身依赖提供而安装未提供的组合包——`source`：该依赖作为 `pnpm add` 接受的 spec。

`ParsedInstallSpec` 将解析后的包来源分为注册表、本地路径、压缩包或 Git，保留来源所需的名称、版本范围、路径或主机，以供策略检查。`PluginConfigValue` 是递归 JSON 值。`PluginConfigDescription` 将条目的配置（未声明时为 null）与可选的序列化 Schemastery schema 配对。

`InstallBundleOptions.enabled` 默认为 true，false 表示安装但不选择组合包层。`approvedBuilds` 在安装前向指定的待审批包名授予持久脚本权限。

`ChangeResult.changed` 报告磁盘修改，独立于 `application`：`applied`、`restart-required`、`overridden`、`cancelled` 或 `failed`。可选的 `error` 包含可本地化的错误码和外部诊断。`packageResult` 记录 pnpm 退出码、有界输出、截断标志及完整诊断日志路径。`pendingBuilds` 列出整个 profile 尚未决定的包；`approvedBuilds` 记录本次操作授予权限的包名；`bundle` 与 `version` 给出完成的安装新增的包及其清单版本。

`PluginInstallFrame` 是一帧私有的进度、日志或最终结果。`installBundleStream` 要求唯一请求 id，仅携带本次安装的诊断，并在传输关闭时取消所属安装。消费者必须同时确认最终结果及流正常结束；不得重连并重放安装。

`PluginManagementCapability` 区分 `read` 与 `manage`；已安装的部署策略决定两种能力。没有策略时，读取保持可用，管理器的授权模式决定变更权限。`PluginManagementAccess` 报告调用者的 `manage` 授权，界面可据此禁用控件而无需试探写入。

`PluginManagementCatalog` 在权限结果上增加 `managementAvailable`、`bundles`、`plugins`，用于一次经过授权的读取。独立的 Web 目录入口在没有管理器时返回空列表和不可用状态；存在管理器时，各值来自实时读取，不保证属于一个原子 profile 修订。

`ParsedInstallSpec` 保留提交的 `spec`，并区分 registry、path、tarball 和 git 来源。registry 来源包含 `name` 和可选的 `range`；path 来源包含 `path`；tarball 包含可选的 `path` 或 `host`；git 来源包含 `host`。安装授权可以在包操作开始前限制实际的获取来源。

`PluginConfigValue` 是递归 JSON 值。`PluginConfigDescription.config` 包含条目配置，未声明时为 `null`；可选的 `schema` 包含插件的 Schemastery `toJSON` 序列化结果，供配置表单使用。

`PluginDesiredState` 是部署对一个 profile 的期望组成：键集限于 `id`、`name`、`disabled` 的逐字 patch `entries`，加上有序的 `bundles` 选择。`PluginDesiredStateSnapshot` 将已存状态与存储的乐观并发 `revision` 配对（未保存时为 `'0'`），`PluginDesiredStatePublish` 以新 revision 应答 `applied`，或以存储当前快照应答 `conflict`。

部署可在文件锁内接收 `PluginSelectionObservation`。一次操作使用相同的 `PluginSelectionId` 登记写入前的组合、写入后的组合和激活结果。应用管理员新配置时，`replacing` 指明目标修订。若最终登记缺少确认，`ChangeResult.selectionUnconfirmed` 提醒操作者在下次启动前复核。

## Profile 重新组合

<a id="profile-reconciliation"></a>

```ts type-equiv
/** Outcome of {@link Hmr.reconcileProfile}. */
interface ProfileReconciliation {
  /** Diagnostics for Loader entries left inactive. */
  warnings: string[]
  /** Loaded modules whose files changed on disk and whose previous code keeps running until a restart. */
  pending: PendingModule[]
  /**
   * Why every change waits for a restart: `module-comparison` when module caches cannot be inspected or their files
   * compared, even when no URLs are known; `package-moved` when the runtime resolution cannot publish a moved package.
   */
  restartReason?: 'module-comparison' | 'package-moved'
}
```

```ts type-equiv
/** A changed module that loads only after a restart. */
interface PendingModule {
  url: string
  /**
   * `host-module`: the process entry point's static graph imports it. `unmanaged-plugin`: it is imported by a plugin
   * that runs outside a traversable Loader entry. `module-comparison`: loaded modules could not be compared with disk.
   */
  reason: 'host-module' | 'unmanaged-plugin' | 'module-comparison'
}
```

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — the language sides differ only in locale-specific paired document paths. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.zh.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

<a id="ctxconfigeditor--configeditor"></a>

### `ctx.configEditor` — `ConfigEditor`

Persist complete raw configs and apply them through the normal Loader path.

```ts cordis-catalog
/** Addressable profile rows; nested Includes have independent configuration ownership.
 * @returns Active entries with unique profile patch ids.
 */
entries(): Entry[]

/** Read inherited and explicit values of each entry's written layer.
 * @returns Detached layer values alongside their Loader entries.
 */
configuration(): Array<{ entry: Entry; inherited: Record<string, unknown>; override: Record<string, unknown> }>

/** Validate, persist, and reconcile a plugin's next config; ordinary fields keep normal lifecycle rules.
 * @param entry Current Loader entry, also used to detect replacement during the write.
 * @param change Derive a raw config from the current entry and its inherited layer.
 * @returns Fulfillment after Loader reconciliation completes.
 */
async edit( entry: Entry, change: (current: Record<string, unknown>, inherited: Record<string, unknown>) => Record<string, unknown>, ): Promise<void>
```

Source: [`packages/boot/config-editor/src/index.ts`](../../packages/boot/config-editor/src/index.ts)

<a id="ctxheadlessstartup--headlessstartupvalues"></a>

### `ctx.headlessStartup` — `HeadlessStartupValues`

What the runner row reads from HEADLESS_STARTUP_SERVICE.

Source: [`packages/bundle/headless/src/startup.ts`](../../packages/bundle/headless/src/startup.ts)

<a id="ctxhmr--hmr"></a>

### `ctx.hmr` — `Hmr`

Hot reload service with Cordis-compatible module configuration and events.

```ts cordis-catalog
/** Serialize a caller-owned mutation with all automatic reload paths.
 * @param operation Work that must not overlap module or configuration replacement.
 * @returns The operation result after its asynchronous work completes.
 */
runExclusive<T>(operation: () => Promise<T>): Promise<T>

/** Watch a configuration path through the same queue as module replacement.
 * @param filename Absolute path, which may not exist yet.
 * @param refresh Rebuilds configuration from its current files and awaits Loader completion.
 * @returns Disposer closing this registration and waiting for its pending refresh.
 */
async watchConfig(filename: string, refresh: () => Promise<void>): Promise<() => Promise<void>>

/** Read direct module dependency URLs from the active Node loader.
 * @param url Module URL.
 * @returns Linked module URLs, or an empty list for an uncached module.
 */
async getLinked(url: string): Promise<string[]>

/**
 * Recompose the profile from its manifest and patch files, replacing running plugins whose loaded files below the
 * profile directory or its linked package targets changed on disk, and publishing its runtime resolution. Changed
 * modules are evicted and the Loader entries running them stop; app-boot's {@link recomposeProfile} then publishes the
 * resolution, applies the generation, starts the stopped entries with the current files and configuration,
 * imports entries whose import failed again, and judges activation. Afterwards the modules below the mappings the
 * recomposition dropped are evicted, so a removed or deselected package is imported afresh when it returns. Callers run
 * inside {@link runExclusive}.
 * @param requiredIds Entry ids whose inactive state is reported as a failure even when it predates this call.
 * @returns Inactive-entry diagnostics, the changed modules that load after a restart, and a profile-wide restart reason.
 * @throws The patch read, publication, preparation, apply, or activation failure of the recomposition, including a
 * replacement plugin that fails to load or start, whose previous code no longer runs.
 */
async reconcileProfile(requiredIds: readonly string[] = []): Promise<ProfileReconciliation>
```

Source: [`packages/boot/hmr/src/index.ts`](../../packages/boot/hmr/src/index.ts)

<a id="ctxpluginmanagementauthorization--pluginmanagementauthorization"></a>

### `ctx.pluginManagementAuthorization` — `PluginManagementAuthorization`

Deployment-owned authority for current-profile management.

```ts cordis-catalog
/** Recheck the current caller before profile reads or writes.
 * @param capability - the deployment's policy gates both 'read' and 'manage'; an unqualified account sees nothing.
 * @returns After the deployment permits the operation; rejects without permission.
 */
authorize(capability?: PluginManagementCapability): Promise<void>

/**
 * Gate one installable spec before inspection or installation. Present only in
 * deployments that restrict install sources; absent means any spec form is
 * acceptable. The parsed spec, not the raw string, reaches the policy so a
 * URL spelled several ways cannot slip past a host rule.
 * @param spec - the parsed install spec.
 * @returns After the deployment permits the source; rejects with
 * 'plugin-management/install-source' otherwise.
 */
authorizeInstall?(spec: ParsedInstallSpec): Promise<void>

/**
 * Admit an effective registry URL before lookup or installation. Omit for
 * profiles that accept caller-selected registries.
 * @param registry - the normalized URL supplied to pnpm.
 * @param configured - whether the profile's deployment configuration offers this URL.
 * @returns Whether this registry may be contacted.
 */
allowsInstallRegistry?(registry: string, configured: boolean): boolean

/**
 * Read the profile's saved desired state. Present only in deployments with
 * a durable state store; standalone profiles manage files directly.
 * @returns the store's current snapshot.
 */
readDesiredState?(): Promise<PluginDesiredStateSnapshot>

/**
 * Record a managed switch under the profile lock. Standalone profiles omit this hook.
 * @param selection - the managed entries and ordered bundles before or after the operation.
 * @returns once recorded. A rejected begin prevents the edit. A rejected finish adds a review warning.
 */
observeSelection?(selection: PluginSelectionObservation): Promise<void>

/**
 * Publish the profile's observed composition after a committed change.
 * @param state - the managed rows and bundle selection the profile files now hold.
 * @param baseRevision - the store revision the publisher last saw.
 * @returns 'applied' with the new revision, or 'conflict' carrying the store's current state.
 */
publishDesiredState?(state: PluginDesiredState, baseRevision: string): Promise<PluginDesiredStatePublish>

/**
 * Publish the profile's observed inventory for administrative visibility.
 * Present only in deployments that record per-space inventories; runtime-scoped,
 * it never carries a caller's account. Failures surface as warnings, not errors.
 * @param snapshot - the bundle and entry projections observed at report time.
 * @returns after the store accepted the report.
 */
reportInventory?(snapshot: PluginInventoryReport): Promise<void>
```

Source: [`packages/boot/plugin-manager/src/types.ts`](../../packages/boot/plugin-manager/src/types.ts)

<a id="ctxpluginmanager--pluginmanager"></a>

### `ctx.pluginManager` — `PluginManager`

Manage profile files and apply their declared reload lifecycle.

```ts cordis-catalog
/** Check deployment authority independently of tool approval or sandbox mode.
 * @param capability - the deployment's authorization provider gates both
 * 'read' and 'manage'; without a provider, reads stay open unless the
 * profile requires authorization.
 * @returns After the current caller is permitted the operation.
 */
async authorize(capability: PluginManagementCapability = 'manage'): Promise<void>

/**
 * Read the market index policy retained by this profile.
 * @returns the deployment's market index choices, or undefined for an unrestricted profile.
 */
approvedMarketIndexes(): readonly string[] | undefined

/** Report whether the caller may change the profile, for interfaces gating controls on it.
 * @returns `manage` after probing the deployment policy.
 */
@Remote async access(): Promise<PluginManagementAccess>

/** Read exact plugin-version exemptions saved in this profile.
 * @returns Accepted package-name@version keys with the runtime versions they may run on, and any
 * record or file problem the reader rejected, which the caller reports instead of failing.
 */
@Remote async listVersionExemptions(): Promise<{ exemptions: Record<string, string[]>; warnings: string[] }>

/** Grant or revoke one exact plugin/runtime exemption and reevaluate live plugins.
 * @param packageVersion Exact manifest package name followed by @ and its version; never an installation spec or alias.
 * @param runtimeVersion Exact current DSH version for grants; revocation may name a previous runtime.
 * @param enabled Whether to grant rather than revoke the exemption.
 * @param acceptRisk Required true for grants after the user accepts possible crashes and data loss.
 * @returns Saved and runtime outcomes. Startup-only profiles require restart.
 */
@Remote async setVersionExemption(packageVersion: string, runtimeVersion: string, enabled: boolean, acceptRisk?: boolean): Promise<ChangeResult>

/** Read current plugins, including why a row cannot be changed through the profile patch.
 * @param includeMetadata Whether to read each entry's display resources; defaults to true. False returns controls without metadata.
 * @returns Current runtime entries with persistent patch targets.
 */
@Remote async listPlugins(includeMetadata?: boolean): Promise<PluginInfo[]>

/** Read the profile's installed bundles, the bundles this dsh installation supplies, and the selected names that are not bundles.
 * A dependency without a bundle patch is listed, as a `not-bundle` problem, only while it is selected.
 * @returns Package versions, manifest descriptions, the installable spec of profile dependencies, rows, optional
 * display metadata, activation selections, whether the installation offers the bundle, and removal availability.
 */
@Remote async listBundles(): Promise<BundleInfo[]>

/** Read the registries this manager asks: the configured first one, its fallbacks in order, and what pnpm's own configuration names.
 * @returns The registries in pnpm's comparison form; null is the one pnpm's own configuration names, `resolved` as pnpm reads it now.
 */
@Remote async registries(): Promise<PluginRegistries>

/** Read what a spec names before installing it.
 * @param spec One package spec: a registry name, an absolute path, a git address, or a tarball.
 * @param options The registry asked first.
 * @param signal Ends a registry lookup early.
 * @returns The package the spec names, or why it is refused.
 */
@Remote async inspect(spec: string, options?: InspectOptions, signal?: AbortSignal): Promise<PluginSpecInspection>

/** Persist a plugin entry's desired enablement and apply it on live profiles.
 * @param id Loader entry identity returned by listPlugins.
 * @param enabled Whether the plugin should run.
 * @returns Saved and runtime outcomes, including higher-priority overrides.
 */
@Remote async setPluginEnabled(id: PluginEntryId, enabled: boolean): Promise<ChangeResult>

/** Read one plugin row's current config and its schema, when the module declares one.
 * The schema serializes through schemastery `toJSON` for form rendering;
 * modules without a `Config` schema report `schema: undefined`.
 * @param id Loader entry identity returned by listPlugins.
 * @returns The entry's declared config and its JSON-serialized schema.
 */
@Remote async describePluginConfig(id: PluginEntryId): Promise<PluginConfigDescription>

/** Validate and replace the effective plugin config. Only a local host can edit a shared home override.
 * `config: null` clears matching overrides in the selected file so composition defaults apply. The loader
 * rejects a failing schema at reload as well; validating here first reports a
 * readable error instead of a broken reload.
 * @param id Loader entry identity returned by listPlugins.
 * @param config JSON-serializable config object, or `null` to clear the override.
 * @returns Saved and runtime outcomes.
 */
@Remote async setPluginConfig(id: PluginEntryId, config: PluginConfigValue | null): Promise<ChangeResult>

/** Select or remove a bundle layer while retaining installed dependencies.
 * @param name Bundle package name.
 * @param enabled Whether the bundle contributes its patch layer.
 * @returns Persisted and runtime outcomes.
 */
@Remote async setBundleEnabled(name: string, enabled: boolean): Promise<ChangeResult>

/**
 * Install a package using the same pnpm implementation as dsh plugin. GitHub
 * repositories get a connection check bounded by githubConnectionTimeoutMs before pnpm starts;
 * only network failures or timeouts stop installation, while pnpm owns authentication and transport fallback. A run
 * that fails, is cancelled, or adds a package without a bundle patch restores
 * `package.json` and `pnpm-lock.yaml` as they were; downloaded files can stay.
 * @param spec One package spec, including local paths relative to the invocation directory.
 * @param options Whether to activate the installed bundle (defaults to true), the request id a cancellation names,
 * the pending build scripts to allow for this profile before pnpm runs, and the registry asked first.
 * @param signal Cancellation from the calling tool or Remote transport.
 * @returns Package-manager diagnostics, the registries asked, and the observed activation outcome.
 */
@Remote async installBundle(spec: string, options?: InstallBundleOptions, signal?: AbortSignal): Promise<ChangeResult>

/** Install with request-scoped progress; disconnect cancels and waits for cleanup.
 * @param spec - Registry, Git, tarball or absolute path package spec.
 * @param options - Activation, build-script approval and unique request identity.
 * @param signal - Transport lifetime; cancellation does not imply cleanup has finished.
 * @returns Ordered progress, diagnostics and the final installation result.
 */
@Remote({ mode: 'stream' }) async * installBundleStream( spec: string, options: InstallBundleOptions & { requestId: PluginInstallRequestId }, signal: AbortSignal, ): AsyncIterable<PluginInstallFrame>

/** Recover the result of an active installation without cancelling it.
 * @param requestId The id supplied when installation started.
 * @returns The installation's outcome after it settles, or null if no active request has that id.
 * Completed results are not retained; null establishes neither success nor cancellation.
 */
@Remote async waitForInstall(requestId: PluginInstallRequestId): Promise<ChangeResult | null>

/** Stop an installation this manager owns and wait until its files are back.
 * @param requestId The id the installation was started with.
 * @returns `cancelled` once the Git check or pnpm exited and the files are restored, `too-late` once the bundle is being
 * applied, `not-running` for any other id.
 * @throws If the installation failed or its cleanup could not be confirmed.
 */
@Remote async cancelInstall(requestId: PluginInstallRequestId): Promise<PluginInstallCancellation>

/** Unload and remove a profile-owned bundle dependency through dsh plugin's pnpm path.
 * @param name Installed dependency name.
 * @param signal Cancellation from the calling tool or Remote transport.
 * @returns Removal diagnostics and the remaining profile state.
 */
@Remote async removeBundle(name: string, signal?: AbortSignal): Promise<ChangeResult>
```

Source: [`packages/boot/plugin-manager/src/index.ts`](../../packages/boot/plugin-manager/src/index.ts)

<a id="ctxpluginmanagercatalog--pluginmanagercataloggateway"></a>

### `ctx.pluginManagerCatalog` — `PluginManagerCatalogGateway`

Aggregate the existing profile reads without allocating a second management owner or cache.

```ts cordis-catalog
/**
 * Read current profile availability, mutation authority, bundles, and entries.
 * Transport authorization precedes invocation, including the administrator assertion.
 * A missing profile reads no files; a refused read publishes no catalog.
 * @param includeEntryMetadata - whether to read runtime entry display resources; defaults to true. False keeps bundle and row metadata.
 * @param signal - optional request cancellation; when absent, service disposal still cancels publication and drains reads.
 * @returns live catalog values, without an atomic profile-revision guarantee.
 */
@Remote catalog(includeEntryMetadata?: boolean, signal?: AbortSignal): Promise<PluginManagementCatalog>
```

Source: [`packages/boot/plugin-manager/src/catalog.ts`](../../packages/boot/plugin-manager/src/catalog.ts)

<a id="ctxpluginmarket--pluginmarket"></a>

### `ctx.pluginMarket` — `PluginMarket`

Fetches, validates, and caches configured market indexes; annotates entries with the profile's installation facts.

```ts cordis-catalog
/**
 * List the configured index sources without fetching them.
 * @returns every source in order, with the title of its last successful read and, when the last read failed, its error.
 */
@Remote listIndexes(): MarketIndexSummary[]

/**
 * Load the sources the caller may select in the index editor.
 * @returns operator-approved choices, or null when this profile accepts user-supplied market URLs.
 */
@Remote async indexOptions(): Promise<readonly string[] | null>

/**
 * Replace the configured index sources through Settings, without remounting this service.
 * `plugin-market/changed` announces the committed list. A URL already configured is kept as written, so a client can
 * add or remove sources beside one that `listIndexes` reports as unusable.
 * @param urls - index URLs in display order.
 * @throws {RemoteError} `plugin-market/invalid-index-url` for an invalid new URL or a repeated URL;
 * `plugin-market/settings-unavailable` without Settings.
 */
@Remote async setIndexes(urls: string[]): Promise<void>

/**
 * Return one page of the plugins of a configured index that match a query. Concurrent reads of a URL share one
 * fetch; a successful document is reused for `cacheTtlMs` unless `refresh` is set. Matching and ordering read only
 * the document; installation status and compatibility are computed for the returned page on every call.
 * @param url - a configured index URL.
 * @param query - text, filters, order, page, and whether to bypass the cached document.
 * @returns the index header, the page's plugins with each plugin's default version and installation status and each
 *   version's compatibility and install arguments, the number of matches, and the next page's offset.
 * @throws {RemoteError} `plugin-market/invalid-query`, `plugin-market/unknown-index`, `plugin-market/invalid-index-url`,
 *   `plugin-market/fetch-failed`, or `plugin-market/invalid-index`.
 */
@Remote async search(url: string, query: MarketQuery): Promise<MarketSearchResult>

/**
 * Read one plugin of a configured index, using the cached document as `search` does.
 * @param url - a configured index URL.
 * @param name - the plugin's package name.
 * @returns the plugin with its default version, installation status, and annotated versions; undefined when the
 *   index does not list it.
 * @throws {RemoteError} `plugin-market/unknown-index`, `plugin-market/invalid-index-url`, `plugin-market/fetch-failed`,
 *   or `plugin-market/invalid-index`.
 */
async entry(url: string, name: string): Promise<MarketListingEntry | undefined>

/**
 * Read one listing and its index version from the same document.
 * @param url - configured market index.
 * @param name - bundle name to locate.
 * @param fetchedAt - previous page's document timestamp, reused while cached.
 * @returns Actual timestamp and listing, including the timestamp when the bundle is absent.
 */
async entryAt(url: string, name: string, fetchedAt?: number): Promise<{ fetchedAt: number entry: MarketListingEntry | undefined }>
```

Source: [`packages/boot/plugin-market/src/index.ts`](../../packages/boot/plugin-market/src/index.ts)

<a id="ctxpluginregistryprobe--pluginregistryprobe"></a>

### `ctx.pluginRegistryProbe` — `PluginRegistryProbe`

Compares public registry responses on the Host; the Client owns the initial selection.

```ts cordis-catalog
/**
 * Race npm and npmmirror HTTPS ping responses through the Host's fetch proxy.
 * Concurrent readers share a probe; a winner cancels and awaits the other request.
 * @returns the first registry with a successful response, or null when disabled or neither responds successfully; results are cached.
 * @throws rejects when the service has been unloaded.
 */
@Remote async fastest(): Promise<string | null>
```

Source: [`packages/client/ui-plugin-manager/src/index.ts`](../../packages/client/ui-plugin-manager/src/index.ts)

<a id="ctxprofilecontext--profilecontext"></a>

### `ctx.profileContext` — `ProfileContext`

Current profile facts; scheduling and mutation belong to their callers.

Source: [`packages/boot/app-boot/src/profile-context.ts`](../../packages/boot/app-boot/src/profile-context.ts)

<a id="app-boot-events"></a>

### `app-boot/*` events

<a id="app-bootconfig-reload--emit"></a>

#### `app-boot/config-reload` — emit

Profile patches were reconciled into the running Loader tree and all entry updates settled. Optional entries may have started waiting for services during this reload. The event carries no diff. Listeners re-read Loader entries.

```ts cordis-catalog
/**
 * Profile patches were reconciled into the running Loader tree and all entry updates settled.
 * Optional entries may have started waiting for services during this reload.
 * The event carries no diff. Listeners re-read Loader entries.
 * @mode emit
 */
'app-boot/config-reload'(): void
```

Source: [`packages/boot/app-boot/src/index.ts`](../../packages/boot/app-boot/src/index.ts)

<a id="hmr-events"></a>

### `hmr/*` events

<a id="hmrauthorize-reload--parallel"></a>

#### `hmr/authorize-reload` — parallel

Check prospective configuration or module replacement before the live tree changes.

```ts cordis-catalog
/** Check prospective configuration or module replacement before the live tree changes.
 * @mode parallel
 * @param source - the kind of reload the supervisor is about to apply.
 */
'hmr/authorize-reload'(source: 'profile' | 'configuration' | 'modules'): void | Promise<void>
```

Source: [`packages/boot/hmr/src/index.ts`](../../packages/boot/hmr/src/index.ts)

<a id="hmrchange--emit"></a>

#### `hmr/change` — emit

A watched file has no module or configuration handler.

```ts cordis-catalog
/** A watched file has no module or configuration handler.
 * @mode emit
 * @param url Canonical file URL.
 */
'hmr/change'(url: string): void
```

Source: [`packages/boot/hmr/src/index.ts`](../../packages/boot/hmr/src/index.ts)

<a id="hmrreload--emit"></a>

#### `hmr/reload` — emit

Module replacements have finished loading.

```ts cordis-catalog
/** Module replacements have finished loading.
 * @mode emit
 * @param reloads Replaced plugins and their module locations.
 */
'hmr/reload'(reloads: Map<Plugin, Reload>): void
```

Source: [`packages/boot/hmr/src/index.ts`](../../packages/boot/hmr/src/index.ts)

<a id="plugin-manager-events"></a>

### `plugin-manager/*` events

<a id="plugin-managerchanged--emit"></a>

#### `plugin-manager/changed` — emit

The profile's plugins, bundles, or composition changed: a manager operation completed. A patch generation applied outside the manager, by HMR's watcher after a CLI or hand edit, announces nothing here.

```ts cordis-catalog
/**
 * The profile's plugins, bundles, or composition changed: a manager
 * operation completed. A patch generation applied outside the manager,
 * by HMR's watcher after a CLI or hand edit, announces nothing here.
 * @mode emit
 * @param change - what changed.
 */
'plugin-manager/changed'(change: PluginChange): void
```

Source: [`packages/boot/plugin-manager/src/types.ts`](../../packages/boot/plugin-manager/src/types.ts)

<a id="plugin-managerinstall-log--emit"></a>

#### `plugin-manager/install-log` — emit

One chunk of a pnpm run's output, streamed as the run produces it.

```ts cordis-catalog
/**
 * One chunk of a pnpm run's output, streamed as the run produces it.
 * @mode emit
 * @param chunk - the chunk and the run it belongs to.
 */
'plugin-manager/install-log'(chunk: PluginInstallLogChunk): void
```

Source: [`packages/boot/plugin-manager/src/types.ts`](../../packages/boot/plugin-manager/src/types.ts)

<a id="plugin-managerinstall-state--emit"></a>

#### `plugin-manager/install-state` — emit

An installation moved between its Host phases. `installing` is announced once when the run is queued, without an attempt, and once per registry the installation asks, with the attempt's registry and position; `cancelling` and `applying` once.

```ts cordis-catalog
/**
 * An installation moved between its Host phases. `installing` is announced once when the run is queued,
 * without an attempt, and once per registry the installation asks, with the attempt's registry and
 * position; `cancelling` and `applying` once.
 * @mode emit
 * @param progress - the installation's request id and phase, with the attempt while installing.
 */
'plugin-manager/install-state'(progress: PluginInstallProgress): void
```

Source: [`packages/boot/plugin-manager/src/types.ts`](../../packages/boot/plugin-manager/src/types.ts)

<a id="plugin-market-events"></a>

### `plugin-market/*` events

<a id="plugin-marketchanged--emit"></a>

#### `plugin-market/changed` — emit

The configured index sources changed.

```ts cordis-catalog
/**
 * The configured index sources changed.
 * @mode emit
 */
'plugin-market/changed'(): void
```

Source: [`packages/boot/plugin-market/src/types.ts`](../../packages/boot/plugin-market/src/types.ts)
<!-- END GENERATED cordis-surface -->
