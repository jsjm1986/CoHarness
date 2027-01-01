/**
 * Generate the per-subsystem Cordis service/event reference regions from the
 * Typert catalog projection. Every harness `ctx.<key>` service and event scope
 * maps to exactly one `docs/subsystems/` page through the curated tables below;
 * the generator injects each page's Cordis API reference between its GENERATED markers —
 * into both language sides of the pair, localizing paired document paths for
 * the Chinese side while retaining every other byte — and re-records a pair's
 * `.i18n.yaml` only when nothing outside the region changed. The
 * projection enforces event modes, JSDoc parameter/return completeness, and
 * signature type-link coverage; the inherited (vendor) tier renders to
 * `docs/cordis-api/inherited.md`. `--check` verifies every generated artifact.
 *
 * Generated regions embed `file:line` source pointers, so inserting lines ABOVE a
 * recorded symbol makes the committed output stale even though nothing about the
 * symbol changed. Regenerate after editing any file this projection records — the
 * failure otherwise surfaces as the "reproduces every committed catalog artifact
 * byte for byte" test failing, which reads like a snapshot regression rather than
 * a missing regeneration.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import {
  projectCordisCatalog,
  renderInheritedPage,
  renderPageRegion,
  REGION_BEGIN,
  REGION_END,
} from '@deepseek-ai/dsh-typert-generator'
import type { CordisCatalogPolicy } from '@deepseek-ai/dsh-typert-generator'
import { renderCordisCoreApiPages } from './cordis-core-api.ts'
import { contextKeyMap, contextMergeFiles, eventNameList } from './cordis-walk.ts'
import {
  parseTranslationPairingManifest,
  translationPairSourcePredicate,
} from './translation-pairing.ts'
import { rewriteTranslationLinkLocales } from './translation-links.ts'

const root = resolve(import.meta.dirname, '..')
const SUBSYSTEMS_DIR = 'docs/subsystems'
const OUT_INHERITED = 'docs/cordis-api/inherited.md'
const OUT_RUNTIME_API = 'packages/extensions/cordis-host-runner/src/api-catalog.ts'

export { REGION_BEGIN, REGION_END }

/**
 * The owning subsystems page for every harness `ctx.<key>` service the
 * projection discovers. Fail-closed both ways: a discovered key absent here
 * and an entry whose key the projection no longer discovers are both hard
 * errors, so the partition can never silently drift from the service API.
 */
export const SERVICE_PAGE: Record<string, string> = {
  textToSpeech: 'read-aloud.md',
  readAloud: 'read-aloud.md',
  sessionAutoResume: 'session.md',
  connection: 'collaboration.md',
  resourceBudget: 'resource-budget.md',
  translator: 'translation.md',
  cotTranslation: 'translation.md',
  terminalController: 'workspace.md',
  userTerminalAuthorization: 'collaboration.md',
  userTerminalAdministration: 'collaboration.md',
  pluginManager: 'boot.md',
  pluginManagerCatalog: 'boot.md',
  pluginMarket: 'boot.md',
  pluginRegistryProbe: 'boot.md',
  profileContext: 'boot.md',
  hmr: 'boot.md',
  mcpResources: 'mcp.md',
  mcpManager: 'mcp.md',
  agentLoop: 'core.md',
  agentExecutionAdmission: 'core.md',
  agentDefaultModel: 'core.md',
  agentPresets: 'core.md',
  agents: 'core.md',
  apiProxy: 'typert.md',
  hostSessionLifecycle: 'typert.md',
  approval: 'approval.md',
  attachments: 'attachment.md',
  authorization: 'credentials.md',
  browserUse: 'browser-use.md',
  browserProfiles: 'browser-use.md',
  computerUse: 'computer-use.md',
  computerUseEnvironment: 'computer-use.md',
  computerUseAuthorization: 'computer-use.md',
  userDocs: 'attachment.md',
  fileUploads: 'attachment.md',
  shell: 'shell.md',
  shellEnv: 'shell.md',
  clientModules: 'client-modules.md',
  claudeCodeMods: 'claude-code-mods.md',
  ptcRuntime: 'ptc-runtime.md',
  commands: 'commands.md',
  compaction: 'compaction.md',
  compactionThreshold: 'compaction.md',
  imageGeneration: 'image-generation.md',
  collaboration: 'collaboration.md',
  cordisInspect: 'extensions.md',
  cordisInspectStreams: 'extensions.md',
  inspector: 'extensions.md',
  credentials: 'credentials.md',
  directoryPicker: 'workspace.md',
  dynamicCordisRunner: 'extensions.md',
  fileReferences: 'session-reference.md',
  fs: 'filesystem.md',
  gatewayRuntime: 'collaboration.md',
  executionAuthority: 'collaboration.md',
  goals: 'goal.md',
  webServer: 'web-server.md',
  webApp: 'web-server.md',
  llm: 'llm-streaming.md',
  piAiProviders: 'llm-streaming.md',
  deepseekLlmApiExtensions: 'llm-streaming.md',
  lsp: 'lsp.md',
  memory: 'memory.md',
  modelAccess: 'llm-streaming.md',
  modelProviderConfig: 'llm-streaming.md',
  permissionPresets: 'permission-presets.md',
  permissionPresetAuthorization: 'permission-presets.md',
  planMode: 'plan.md',
  forge: 'forge.md',
  forgeCommands: 'forge.md',
  forgePanel: 'forge.md',
  forgeSession: 'forge.md',
  remoteAccess: 'typert.md',
  configEditor: 'boot.md',
  headlessStartup: 'boot.md',
  pluginManagementAuthorization: 'boot.md',
  terminals: 'terminal.md',
  sandbox: 'sandbox.md',
  sandboxPolicy: 'sandbox.md',
  sessionPersistence: 'persistence.md',
  sessionQuery: 'session-query.md',
  sessionReferenceResolver: 'session-reference.md',
  sessionProjectionCache: 'session-projection.md',
  sessionProjections: 'session-projection.md',
  workingDirectory: 'working-directory.md',
  schedule: 'schedule.md',
  sessionController: 'session.md',
  speechController: 'voice-input.md',
  speechToText: 'voice-input.md',
  sessionData: 'session.md',
  sessions: 'session.md',
  threadMessages: 'session.md',
  settings: 'settings.md',
  sessionTitle: 'session-title.md',
  skills: 'skills.md',
  spillStore: 'spill.md',
  storage: 'storage.md',
  storageDomain: 'storage.md',
  subagents: 'subagent.md',
  subagentModelSelection: 'subagent.md',
  subprocess: 'subprocess.md',
  systemPrompt: 'system-prompt.md',
  jobs: 'jobs.md',
  sessionTelemetry: 'session-telemetry.md',
  agentTeams: 'agent-team.md',
  tokenMeter: 'token-meter.md',
  toolResultPruner: 'compaction.md',
  tools: 'tools.md',
  typert: 'typert.md',
  typertHostRequestPolicy: 'typert.md',
  typertGateway: 'typert.md',
  userQuestions: 'user-questions.md',
  projectQuestionsGateway: 'user-questions.md',
  web: 'web.md',
  workflowEngine: 'workflow.md',
  workspaceChanges: 'deliverables.md',
  ssh: 'ssh.md',
  officeKit: 'office-kit.md',
  webhookRuntime: 'webhook.md',
  workspaceRegistry: 'workspace.md',
  remoteDesktop: 'remote-desktop.md',
  remoteDesktopController: 'remote-desktop.md',
  worktrees: 'worktrees.md',
}

/**
 * Context keys declared in `interface Context` merges that the rendering
 * projection cannot see, each with the reason and its documentation owner.
 * The scan that enforces this list reads EVERY `declare module '@deepseek-ai/cordis'`
 * Context merge under `packages/x/x/src/**` — any depth, not only root
 * `index.ts` files with a same-named service class — so a new service can
 * never silently join this blind spot: it either enters {@link SERVICE_PAGE}
 * or names itself here. Client-face keys (the projection analyzes the host
 * face only) name the package README that owns their surface.
 *
 * Private registration state names its owning package. An OPTIONAL key
 * (`key?: X`) is a value the launcher or boot code
 * installs before the tree mounts, which the analyzer skips by rule because no
 * plugin provides it and `inject` cannot reach it. A client-face key belongs to
 * the browser Context, which this host-face program never sees; the browser
 * surface has its own generated catalog (`scripts/gen-client-catalog.ts`, served
 * to a model as `cordis_runtime_inspect what:"client"`).
 */
export const SERVICE_WALK_EXEMPTIONS: Record<string, string> = {
  timeline: 'experimental session data service internal to the bundle — packages/experimental/timeline/README.md owns its behavior',
  remoteSessionPolicies: 'composition-local registration storage owned by host/apiproxy remote-session-routing',
  requestInteractionScope: 'Host-local request storage documented under pending interactions in host/apiproxy/README.md',
  clientConnectionLaunchAuthority: 'private Host-root launch authorization documented in packages/client/connection/README.md',
  openInAppCatalog: 'optional platform probe fixture owned by host/open-in-app',
  gatewayLaunchPreload: 'optional one-shot launcher handoff documented in packages/context/gateway-runtime/README.md',
  switchWebRuntime: 'document-owned browser navigation callback documented in packages/client/web/README.md',
  recoveryPolicy: 'not a service: optional immutable recovery permission installed before plugin composition — packages/boot/app-boot/README.md owns the boot contract',
  dshPath: 'not a service: boot-provided root accessor function (typeof dshPath | undefined) for Loader !!js config expressions — packages/boot/app-boot/README.md owns the boot contract',
  invocation: 'not a service: per-call accessor (RemoteInvocation | undefined) the Gateway derives for each Remote call — packages/api/gateway/README.md owns the contract',
  fileUpload: 'client-side browser upload service — packages/client/file-upload/README.md owns the API',
  deepseekAccount: 'optional DeepSeek account lane, unprovided in this distribution — packages/web/web-deepseek-api/README.md owns the optional seam',
  webTerminals: 'client-side terminal view models — packages/api/terminal-controller/README.md owns the API',
  sidebarRight: 'client-face navigation service — packages/client/ui-sidebar-right/README.md owns the API',
  sidebarRightTabs: 'client-face tab registry — packages/client/ui-sidebar-right/README.md owns the API',
  shortcuts: 'client-face keyboard shortcut service — packages/client/shortcuts/README.md owns the API',
  executionAuthorityRequired: 'managed-deployment marker is owned by packages/context/execution-authority/README.md',
  webFetchTrustedProxyOrigins: 'managed Web egress policy is owned by packages/web/web/README.md',
  agentShutdownSignal: 'not a service: process-owned Agent shutdown admission signal, documented in apps/cli/reference/README.md',
  agentPreStepTiming: 'Managed pre-step timing callback documented in packages/core/agent/README.md#step-admission',
  presetMountInventory: 'Runtime-owned standing mount set — packages/preset/agent-preset-registry/README.md owns mount lifecycle',
  resourceBudgetRequired: 'managed-deployment marker is owned by packages/context/gateway-runtime/README.md#resource-admission',
  gatewayWorkspaceCatalogRevision: 'not a service: root-owned Workspace publication sequence — packages/context/gateway-runtime/README.md owns publication ordering',
  runtimeStartupMarks: 'not a service: launcher startup milestones — packages/context/gateway-runtime/README.md owns boot timing',
  modelAccessRequired: 'managed-deployment marker is owned by packages/llm/model-access/README.md',
  appExit: 'not a service: launcher-provided bounded process-exit callback — packages/boot/cmdline/README.md owns the launcher contract',
  appReady: 'not a service: launcher-provided successful-startup signal — packages/boot/cmdline/README.md owns the launcher contract',
  pluginPackages: 'profile-boot-owned package resolver service used by optional consumers — packages/boot/app-boot/README.md owns this internal API',
  cmdlineArgs: 'not a service: launcher-provided immutable app argument accessor — packages/boot/cmdline/README.md owns the launcher contract',
  configuredAgentIdentities: 'not a service: launcher-provided boot-context value (ConfiguredAgentIdentities | undefined) — packages/core/agent-loop/README.md owns this launcher contract',
  launcherSessionQueryPath: 'not a service: launcher-provided boot-context value (string | undefined) — packages/session-query/session-query-sqlite/README.md owns this launcher contract',
  dshHomePath: 'not a service: boot-provided root accessor function (typeof dshHomePath | undefined) for Loader !!js config expressions — packages/boot/app-boot/README.md owns the boot contract',
  launchEnvironment: 'not a service: launcher-provided root accessor value (LaunchEnvironmentSnapshot | undefined) — packages/util/launch-environment/README.md owns this launcher contract',
  uiRenderer: 'client-side interface-typed browser service — packages/client/ui-renderer/README.md owns the API',
  uiWorkspace: 'client-side Workspace navigation adapter — packages/client/ui-workspace/README.md owns the API',
  settingsSchema: 'client-side schema introspection service — packages/client/ui-settings/README.md owns the API',
  settingsScope: 'client-side settings-namespace transport service — packages/client/ui-settings/README.md owns the API',
  deploymentContext: 'entry-owned deployment policy observable — packages/client/runtime/README.md owns the API',
  startupDraft: 'authenticated Web entry input bridge — packages/client/runtime/README.md owns the startup contract',
  gatewayEntryRequests: 'client-side per-document request sharing and cancellation — packages/client/runtime/README.md owns the API',
  conversationIntents: 'client-side input and preparation for a captured Runtime — packages/client/runtime/README.md owns the API',
  runtimeEnvironments: 'client-side Runtime management directory observable — packages/client/runtime/README.md owns the API',
  projectUiPolicy: 'client-side project UI policy snapshot service — packages/client/runtime/README.md owns the API',
  chatFileMentions: 'client-side slot-contract accessor (ChatFileMentions) — packages/client/ui-conversation/README.md owns the API',
  userQuestionPanels: 'client-side slot-contract accessor (UserQuestionPanels) — packages/client/ui-tool/README.md owns the API',
  commandUi: 'client-side interface-typed browser service — packages/client/ui-commands/README.md owns the API',
  sessionPanelActivities: 'client-side Session activity projection documented in packages/client/ui-conversation/README.md',
  conversationViewport: 'client-side interface-typed browser viewport service — packages/client/ui-conversation/README.md owns the API',
  conversation: 'client-side interface-typed browser service — packages/client/ui-conversation/README.md owns the API',
  conversationEvents: 'client-side interface-typed registry — packages/client/runtime/README.md owns the API',
  conversationViews: 'client-side interface-typed registry — packages/client/runtime/README.md owns the API',
  layout: 'client-side interface-typed browser service — packages/client/ui-layout/README.md owns the API',
  locale: 'client-side interface-typed browser service — packages/client/locale/README.md owns the API',
  modelDirectories: 'client-side interface-typed browser service — packages/client/ui-model-selection/README.md owns the API',
  modules: 'client-side interface-typed browser service — packages/client/modules/README.md owns the API',
  remote: 'client-side interface-typed gateway accessor (ClientRemote) — packages/api/gateway/README.md owns the API',
  artifactShare: 'client-side file sharing dialog provided by ui-documents and documented in packages/client/runtime/README.md',
  sessionLogDownload: 'client-side browser download controller — packages/session-query/session-log-export/README.md owns the API',
  inputTriggers: 'client-side interface-typed browser service — packages/client/ui-input-trigger/README.md owns the API',
  timer: 'client-side dynamic-package timer service — packages/extensions/cordis-client-runner/README.md owns the API',
  slots: 'client-side interface-typed browser service — packages/client/runtime/README.md owns the API',
  theme: 'client-side interface-typed browser service — packages/client/ui-theme/README.md owns the API',
  workspaces: 'client-side interface-typed browser service — packages/client/runtime/README.md owns the API',
  workspaceResources: 'client-side metadata-only resource registry — packages/client/runtime/README.md owns the API',
  permissionCatalog: 'client-side per-runtime catalog directory — packages/client/runtime/README.md owns the API',
  verificationAuthorization: 'optional managed project service (VerificationAuthorization) — packages/ssh/ssh/README.md owns independent validation grants',
  sshAuthorization: 'interface-typed optional managed-deployment service (SshAuthorization) — packages/ssh/ssh/README.md owns the API',
  pluginNavigation: 'client-face Plugins-page navigation service — packages/client/ui-plugin-manager/README.md owns the API',
  remoteDesktops: 'client-face remote-desktop accessor (ClientRemoteDesktops) — packages/api/remote-desktop-controller/README.md owns the API',
  userDocSave: 'client-face Save to My Documents service — packages/client/ui-documents/README.md owns the API',
}

/**
 * The owning subsystems page for every harness event scope (the segment
 * before the first `/`) the projection renders. Fail-closed exactly like
 * {@link SERVICE_PAGE}. Client-face events (`slash/*`, `theme/change`, …) are
 * invisible to the host-face projection and therefore never reach this map;
 * {@link EVENT_WALK_EXEMPTIONS} names each one with its documentation owner.
 */
export const EVENT_SCOPE_PAGE: Record<string, string> = {
  'timeline': 'session.md',
  web: 'client-modules.md',
  connection: 'collaboration.md',
  mcp: 'mcp.md',
  'mcp-manager': 'mcp.md',
  'app-boot': 'boot.md',
  'agent': 'core.md',
  'agent-loop': 'core.md',
  'runtime': 'core.md',
  'agent-preset': 'core.md',
  'approval': 'approval.md',
  'authorization': 'credentials.md',
  'commands': 'commands.md',
  'compaction': 'compaction.md',
  'computer-use': 'computer-use.md',
  'hmr': 'boot.md',
  'plugin-manager': 'boot.md',
  'plugin-market': 'boot.md',
  '@deepseek-ai': 'extensions.md',
  'cordis': 'extensions.md',
  'credentials': 'credentials.md',
  'domain': 'storage.md',
  'forge': 'forge.md',
  'fs': 'filesystem.md',
  'goal': 'goal.md',
  'llm': 'llm-streaming.md',
  'llm-pi-ai': 'llm-streaming.md',
  'memory': 'memory.md',
  'model-provider-config': 'llm-streaming.md',
  'permission-presets': 'permission-presets.md',
  'schedule': 'schedule.md',
  'ptc-runtime': 'ptc-runtime.md',
  'session': 'session.md',
  'settings': 'settings.md',
  'skills': 'skills.md',
  'subagent': 'subagent.md',
  'system-prompt': 'system-prompt.md',
  'session-telemetry': 'session-telemetry.md',
  'tools': 'tools.md',
  'typert-gateway': 'collaboration.md',
  'user-questions': 'user-questions.md',
  'project-questions': 'user-questions.md',
  'working-directory': 'working-directory.md',
  'workflow': 'workflow.md',
  'webserver': 'web-server.md',
  'workspace': 'workspace.md',
  'workspace-files': 'collaboration.md',
  'remote-desktop': 'remote-desktop.md',
  'worktree': 'worktrees.md',
}

/**
 * Event names declared in `interface Events` merges that the rendering
 * projection cannot see, each with the reason and its documentation owner.
 * The mirror of {@link SERVICE_WALK_EXEMPTIONS} for events: an independent
 * scan reads EVERY `declare module '@deepseek-ai/cordis'` Events merge under
 * `packages/x/x/src/**`, so a declared event either renders onto a subsystems
 * page (via {@link EVENT_SCOPE_PAGE}) or names itself here — never vanishes
 * silently. Keys are full event names rather than scopes, so a scope-level
 * exemption cannot mask another declaration in that scope.
 */
export const EVENT_WALK_EXEMPTIONS: Record<string, string> = {
  'web/browser-open': 'client-face addressed Web navigation request — packages/client/ui-sidebar-browser/README.md owns the API',
  'command/executed': 'client-face local command acknowledgment — packages/client/ui-commands/README.md owns the API',
  'workspace/take-session': 'client-side Session move documented in packages/client/ui-workspace/README.md',
  'workspace/open-session-aside': 'client-side sidebar chat documented in packages/client/ui-subagent/README.md',
  'conversation/reference-session': 'client-side draft references documented in packages/client/ui-reference/README.md',
  'workspace/resource-open': 'client-face file preview request — packages/client/ui-workbench/README.md owns the API',
  'connection/reset': 'client-face transport signal — packages/client/runtime/README.md owns the API',
  'connection/will-reset': 'client-face pre-publication transport signal — packages/client/runtime/README.md owns the API',
  'locale/change': 'client-face locale switch signal — packages/client/locale/README.md owns the API',
  'slash/input-begin-command': 'client-face slash-input protocol — packages/client/ui-input-trigger/README.md owns the API',
  'slash/input-consume-token': 'client-face slash-input protocol — packages/client/ui-input-trigger/README.md owns the API',
  'slash/input-insert-reference': 'client-face slash-input protocol — packages/client/ui-input-trigger/README.md owns the API',
  'slash/input-insert-text': 'client-face slash-input protocol — packages/client/ui-input-trigger/README.md owns the API',
  'slots/changed': 'client-face slot invalidation signal — packages/client/runtime/README.md owns the API',
  'sessions/prepare-create': 'client-face root-session creation waterfall — packages/client/runtime/README.md owns the API',
  'sessions/confirm-blank-reuse': 'client-face blank-session compatibility waterfall — packages/client/runtime/README.md owns the API',
  'conversation/document-admission': 'client-face captured document attachment eligibility — packages/client/ui-conversation/README.md owns the API',
  'conversation/draft-initialize': 'client-face composer draft initialization — packages/client/ui-conversation/README.md owns the API',
  'conversation/prepare-input': 'client-face saved draft admission — packages/client/runtime/README.md owns the API',
  'conversation/append-input': 'client-face unsent input adoption — packages/client/runtime/README.md owns the API',
  'workspaces/start-prepared': 'client-face new conversation navigation — packages/client/runtime/README.md owns the API',
  'theme/change': 'client-face theme switch signal — packages/client/ui-theme/README.md owns the API',
}

/**
 * One primary subsystems page per project type used by a generated
 * signature. This stays curated because union names intentionally do not
 * reuse the type-equivalence manifest's map-symbol entries and some symbols
 * appear on more than one page.
 */
export const LINK_MAP: Readonly<Record<string, string>> = {
  SynthesisProvider: 'read-aloud.md',
  SynthesisRequest: 'read-aloud.md',
  SynthesisSelectionPatch: 'read-aloud.md',
  SynthesisSnapshot: 'read-aloud.md',
  SynthesisSpec: 'read-aloud.md',
  AudioFrame: 'read-aloud.md',
  ReadAloudStatus: 'read-aloud.md',
  ReadingPlan: 'read-aloud.md',
  ReadingTarget: 'read-aloud.md',
  SampleRequest: 'read-aloud.md',
  SegmentRequest: 'read-aloud.md',
  VoiceSelection: 'read-aloud.md',
  ToolHostId: 'tools.md',
  ToolHostTarget: 'tools.md',
  DesktopActivity: 'computer-use.md',
  DesktopPreview: 'computer-use.md',
  WindowPreview: 'computer-use.md',
  ThreadMessageRequest: 'session.md',
  ThreadMessageResult: 'session.md',
  ChatRoute: 'subagent.md',
  ResourceKind: 'resource-budget.md',
  ResourceLease: 'resource-budget.md',
  ResourceRequest: 'resource-budget.md',
  SharedResourceLease: 'resource-budget.md',
  SharedResourceRequest: 'resource-budget.md',
  ReviewPosition: 'deliverables.md',
  WorkspaceReviewId: 'deliverables.md',
  WorkspaceChangesSummary: 'deliverables.md',
  SshConnection: 'ssh.md',
  OfficeKitRequest: 'office-kit.md',
  OfficeKitResult: 'office-kit.md',
  OfficeKitGeneration: 'office-kit.md',
  OfficeImagesRequest: 'office-kit.md',
  OfficeImagesResult: 'office-kit.md',
  OfficeConversionRequest: 'office-kit.md',
  OfficeRecalculationRequest: 'office-kit.md',
  OfficeFileResult: 'office-kit.md',
  SshStreamEndpoint: 'ssh.md',
  SshLoopbackForward: 'ssh.md',
  RemoteDesktopTarget: 'remote-desktop.md',
  RemoteDesktopLevel: 'remote-desktop.md',
  RemoteDesktopGrantScope: 'remote-desktop.md',
  RemoteDesktopGrant: 'remote-desktop.md',
  RemoteDesktopAttachRequest: 'remote-desktop.md',
  RemoteDesktopSpec: 'remote-desktop.md',
  RemoteDesktopStream: 'remote-desktop.md',
  RemoteDesktopSession: 'remote-desktop.md',
  RemoteDesktopActor: 'remote-desktop.md',
  RemoteDesktopErrorCode: 'remote-desktop.md',
  RemoteDesktopTargetStatus: 'remote-desktop.md',
  RemoteDesktopGrantFilter: 'remote-desktop.md',
  RemoteDesktopGrantInput: 'remote-desktop.md',
  RemoteDesktopAuditEvent: 'remote-desktop.md',
  RemoteDesktopGrantId: 'remote-desktop.md',
  RemoteDesktopSessionId: 'remote-desktop.md',
  RemoteDesktopToken: 'remote-desktop.md',
  WorkspaceFileDiff: 'deliverables.md',
  Agent: 'core.md',
  AgentCancelCause: 'core.md',
  AgentExecutionRestriction: 'core.md',
  AgentFactory: 'core.md',
  AgentHandle: 'core.md',
  ModelSelection: 'core.md',
  AgentOptions: 'core.md',
  AgentStatus: 'core.md',
  AssistantStreamFrame: 'core.md',
  CollaborationAccess: 'collaboration.md',
  ExecutionInheritance: 'collaboration.md',
  ExecutionQuestionId: 'collaboration.md',
  ExecutionScopeId: 'collaboration.md',
  ExecutionCapability: 'collaboration.md',
  ExecutionState: 'collaboration.md',
  CollaborationAction: 'collaboration.md',
  CollaborationAuthority: 'collaboration.md',
  CollaborationErrorCode: 'collaboration.md',
  CollaborationInteractionKind: 'collaboration.md',
  CollaborationParticipant: 'collaboration.md',
  CollaborationSessionCreation: 'collaboration.md',
  CollaborationVisibility: 'collaboration.md',
  ConnectionRequestBoundary: 'collaboration.md',
  ContentBlock: 'llm-streaming.md',
  CreateAgentFromDataOptions: 'core.md',
  CreateAgentOptions: 'core.md',
  GenerateOptions: 'llm-streaming.md',
  ModelAttemptTiming: 'llm-streaming.md',
  InboxItem: 'core.md',
  InboxPlacement: 'core.md',
  InspectorJsonValue: 'extensions.md',
  MessageId: 'llm-streaming.md',
  PiAiRequestHeaderContext: 'llm-streaming.md',
  PendingRemoteEventInfo: 'typert.md',
  RemoteEventHostInfo: 'typert.md',
  RemoteEventReadyFrame: 'typert.md',
  RemoteEventEmitFrame: 'typert.md',
  RemoteEventInvocationFrame: 'typert.md',
  RemoteEventCancellationFrame: 'typert.md',
  RemoteEventDownlinkFrame: 'typert.md',
  TypertRemoteEventSource: 'typert.md',
  ResumeAgentOptions: 'core.md',
  SettleReason: 'core.md',
  AdapterRegistrationHandle: 'llm-streaming.md',
  DirectoryRegistrationHandle: 'llm-streaming.md',
  LlmCallConfig: 'llm-streaming.md',
  LlmModelContext: 'llm-streaming.md',
  LlmModelReasoningInfo: 'llm-streaming.md',
  LlmResolvedModelInfo: 'llm-streaming.md',
  LlmFailure: 'llm-streaming.md',
  LlmModelInfo: 'llm-streaming.md',
  LlmModelKind: 'llm-streaming.md',
  ImageModelCatalog: 'image-generation.md',
  GenerateImageRequest: 'image-generation.md',
  GenerateImageResult: 'image-generation.md',
  LlmProviderInfo: 'llm-streaming.md',
  LlmConfigurableProvider: 'llm-streaming.md',
  LlmModelDiscoveryRequest: 'llm-streaming.md',
  LlmDiscoveredModel: 'llm-streaming.md',
  ManagedModelProfile: 'llm-streaming.md',
  ManagedModelProviderProfile: 'llm-streaming.md',
  ManagedModelProviderProtocol: 'llm-streaming.md',
  ModelAccessTarget: 'llm-streaming.md',
  ModelAccessDecision: 'llm-streaming.md',
  ModelProviderConfigSnapshot: 'llm-streaming.md',
  ResolvedRetryPolicy: 'llm-streaming.md',
  Message: 'llm-streaming.md',
  MessageSource: 'llm-streaming.md',
  UserMessage: 'session.md',
  ForgeWriteChannel: 'forge.md',
  ForgeWriteFrame: 'forge.md',
  ForgeWriteTarget: 'forge.md',
  FeedbackCategory: 'session.md',
  FeedbackRecord: 'session.md',
  MessageFeedbackItem: 'session.md',
  MessageFeedbackRating: 'session.md',
  MessageFeedbackVersion: 'session.md',
  ProjectionEventChangeListener: 'session-projection.md',
  PreStepDecision: 'core.md',
  PreStepContext: 'core.md',
  RequestErrorAction: 'core.md',
  RequestFailureContext: 'core.md',
  PreparedReferencedMessage: 'session-reference.md',
  FileReferenceCandidate: 'session-reference.md',
  SessionReferenceCandidate: 'session-reference.md',
  SessionReferenceMentionCandidate: 'session-reference.md',
  SessionReferenceInput: 'session-reference.md',
  ReadonlySessionData: 'session.md',
  RestoredSessionOptions: 'session.md',
  SessionData: 'session.md',
  SessionStateDefinition: 'session.md',
  SessionEvent: 'session.md',
  SessionId: 'core.md',
  SessionLogOffset: 'session.md',
  SessionSeq: 'session.md',
  SessionSeqCursor: 'session.md',
  OptionalSessionSeq: 'session.md',
  SessionStartSource: 'core.md',
  ToolCallId: 'core.md',
  SessionLogSnapshot: 'session-query.md',
  SessionSurfaceSnapshot: 'session-query.md',
  ApprovalOutcome: 'approval.md',
  ApprovalPolicy: 'approval.md',
  ApprovalRequest: 'approval.md',
  ApprovalRequestEvent: 'approval.md',
  ApprovalService: 'approval.md',
  AdmittedPromptContentPart: 'attachment.md',
  AttachmentAdmissionPart: 'attachment.md',
  AttachmentError: 'attachment.md',
  EncodedFileAttachment: 'attachment.md',
  EncodedImageAttachment: 'attachment.md',
  FileAttachmentRef: 'attachment.md',
  SaveFileAttachment: 'attachment.md',
  SaveFileStreamAttachment: 'attachment.md',
  ImageAttachmentAccess: 'llm-streaming.md',
  ImageAttachmentRef: 'attachment.md',
  ImageRequestPolicy: 'attachment.md',
  ImageRequestTarget: 'attachment.md',
  ProjectedDimensions: 'attachment.md',
  PromptContentPart: 'attachment.md',
  RequestImageAttachment: 'attachment.md',
  SaveImageAttachment: 'attachment.md',
  StoredImageAttachment: 'attachment.md',
  EncodedFileUploadRequest: 'attachment.md',
  FileUploadReceiptId: 'attachment.md',
  FileUploadValue: 'attachment.md',
  PromptFileBinding: 'attachment.md',
  ResolveUserDocTarget: 'attachment.md',
  BeginUserDocUpload: 'attachment.md',
  UserDocDirectoryId: 'attachment.md',
  UserDocDirectoryListing: 'attachment.md',
  UserDocDirectoryPage: 'attachment.md',
  UserDocDirectoryRef: 'attachment.md',
  UserDocId: 'attachment.md',
  UserDocListQuery: 'attachment.md',
  UserDocPage: 'attachment.md',
  UserDocPageQuery: 'attachment.md',
  UserDocReadRange: 'attachment.md',
  UserDocTrashPage: 'attachment.md',
  UserDocTrashRef: 'attachment.md',
  UserDocUploadCapabilities: 'attachment.md',
  UserDocUploadChunk: 'attachment.md',
  UserDocUploadId: 'attachment.md',
  UserDocUploadOwnerId: 'attachment.md',
  UserDocUploadSession: 'attachment.md',
  UserDocUploadState: 'attachment.md',
  StoredUserDoc: 'attachment.md',
  UserDocRef: 'attachment.md',
  UserDocSelection: 'attachment.md',
  UserDocTrashSelection: 'attachment.md',
  UserDocTarget: 'attachment.md',
  ShellExecRequest: 'shell.md',
  ShellExecSpec: 'shell.md',
  ShellExecution: 'shell.md',
  ShellProcess: 'shell.md',
  ShellRunResult: 'shell.md',
  DshEnvironment: 'subprocess.md',
  SubprocessHandle: 'subprocess.md',
  SubprocessOutcome: 'subprocess.md',
  SubprocessOutputRead: 'subprocess.md',
  SubprocessOutputReader: 'subprocess.md',
  SubprocessSpawnSpec: 'subprocess.md',
  SubprocessTerminalEnvironment: 'subprocess.md',
  SubprocessTerminalHandle: 'subprocess.md',
  SubprocessTerminalSpawnSpec: 'subprocess.md',
  PtcRuntime: 'ptc-runtime.md',
  PtcRunRequest: 'ptc-runtime.md',
  PtcRunSpec: 'ptc-runtime.md',
  PtcRunSandbox: 'ptc-runtime.md',
  PtcRunResult: 'ptc-runtime.md',
  CompactionResult: 'compaction.md',
  CompactionTrigger: 'compaction.md',
  CompactionFacts: 'compaction.md',
  CompactionBudget: 'compaction.md',
  CompactionThresholdApplies: 'compaction.md',
  PruneResult: 'compaction.md',
  FileReadOutcome: 'filesystem.md',
  FsDirEntry: 'filesystem.md',
  FsDeleteOutcome: 'filesystem.md',
  FsMoveOutcome: 'filesystem.md',
  FsMoveSourceFailure: 'filesystem.md',
  PatchHunk: 'filesystem.md',
  FsEditOutcome: 'filesystem.md',
  FsEditRequest: 'filesystem.md',
  FsInfo: 'filesystem.md',
  FsObservation: 'filesystem.md',
  FsPathInfo: 'filesystem.md',
  FsPathInspection: 'filesystem.md',
  FsObservationActor: 'filesystem.md',
  FsTarget: 'filesystem.md',
  FsVersion: 'filesystem.md',
  FsWriteIntent: 'filesystem.md',
  FsWriteBytesOutcome: 'filesystem.md',
  FsWriteOutcome: 'filesystem.md',
  CreateGoalRequest: 'goal.md',
  EditGoalRequest: 'goal.md',
  GoalBlockReason: 'goal.md',
  GoalActivationChanged: 'goal.md',
  GoalChanged: 'goal.md',
  GoalRef: 'goal.md',
  GoalView: 'goal.md',
  GatewayPrincipalClaims: 'collaboration.md',
  GatewayPrincipalScope: 'collaboration.md',
  GatewayRequestPrincipal: 'collaboration.md',
  GatewayRuntimeCredential: 'collaboration.md',
  GatewayRuntimeIdentity: 'collaboration.md',
  GatewayRuntimeRequestInit: 'collaboration.md',
  PreloadedResourceRegistration: 'collaboration.md',
  GatewaySessionCreationAuthorization: 'collaboration.md',
  TypertGatewayAuthorizationRequest: 'collaboration.md',
  ScheduleCatalogEntry: 'schedule.md',
  ScheduleDeliveryReceipt: 'schedule.md',
  ScheduleDeliveryRecord: 'schedule.md',
  ScheduleDeliveryHistoryRequest: 'schedule.md',
  ScheduleDeliveryHistoryResult: 'schedule.md',
  ScheduleCreateRequest: 'schedule.md',
  ScheduleListRequest: 'schedule.md',
  ScheduleDeleteRequest: 'schedule.md',
  ScheduleDeleteResult: 'schedule.md',
  ScheduleTimingChange: 'schedule.md',
  ScheduleUpdateRequest: 'schedule.md',
  ScheduleUpdateResult: 'schedule.md',
  MemoryScope: 'memory.md',
  MemoryScopeKind: 'memory.md',
  MemoryKind: 'memory.md',
  MemoryKey: 'memory.md',
  MemoryRevision: 'memory.md',
  MemoryAttribution: 'memory.md',
  MemoryEntry: 'memory.md',
  MemoryEntrySummary: 'memory.md',
  MemorySearchHit: 'memory.md',
  MemoryWriter: 'memory.md',
  MemorySaveRequest: 'memory.md',
  MemoryDeleteRequest: 'memory.md',
  MemoryWriteResult: 'memory.md',
  MemoryRefusalCode: 'memory.md',
  MemoryInvalidReason: 'memory.md',
  MemoryScopeView: 'memory.md',
  MemoryScopeCatalog: 'memory.md',
  MemoryScopeRequest: 'memory.md',
  MemoryReadRequest: 'memory.md',
  MemorySwitches: 'memory.md',
  MemoryCursor: 'memory.md',
  ScheduleRecord: 'schedule.md',
  DailyInput: 'schedule.md',
  DailyScheduleRecord: 'schedule.md',
  RecurringScheduleRecord: 'schedule.md',
  LegacyScheduleRecord: 'schedule.md',
  ApiRemoteAgentResult: 'session.md',
  CloudTranscriptionRequest: 'voice-input.md',
  SpeechDownloadFailure: 'voice-input.md',
  SpeechPreparationState: 'voice-input.md',
  SpeechPreparationOptions: 'voice-input.md',
  SpeechPreparationStep: 'voice-input.md',
  SpeechPreparationStepKind: 'voice-input.md',
  SpeechProviderView: 'voice-input.md',
  SpeechSetupEstimate: 'voice-input.md',
  SpeechSelection: 'voice-input.md',
  SpeechSelectionPatch: 'voice-input.md',
  SpeechSnapshot: 'voice-input.md',
  SpeechPreparation: 'voice-input.md',
  SpeechProvider: 'voice-input.md',
  SpeechProviderId: 'voice-input.md',
  SpeechProviderInfo: 'voice-input.md',
  SpeechInput: 'voice-input.md',
  SpeechRequest: 'voice-input.md',
  TranslationProvider: 'translation.md',
  TranslationRequest: 'translation.md',
  TranslationSpec: 'translation.md',
  CotTranslationPreferences: 'translation.md',
  CotTranslationSnapshot: 'translation.md',
  TranslationError: 'translation.md',
  TranslationErrorCode: 'translation.md',
  SpeechSpec: 'voice-input.md',
  Transcript: 'voice-input.md',
  SpeechCatalog: 'voice-input.md',
  TranscriptionRequest: 'voice-input.md',
  CreateGoalResult: 'goal.md',
  CommandDefinition: 'commands.md',
  CommandDescriptor: 'commands.md',
  CommandFileReceiptResolver: 'commands.md',
  CommandId: 'commands.md',
  CommandResult: 'commands.md',
  CommandSubmitAttachment: 'commands.md',
  CommandSurface: 'commands.md',
  LspProvider: 'lsp.md',
  LspQueryRequest: 'lsp.md',
  LspQueryResult: 'lsp.md',
  LlmAdapter: 'llm-streaming.md',
  PreparedLlmCall: 'llm-streaming.md',
  LlmOperationDefinition: 'llm-streaming.md',
  LlmOperationMap: 'llm-streaming.md',
  LlmOperationParameters: 'llm-streaming.md',
  LlmOperationRequest: 'llm-streaming.md',
  LlmOperationResult: 'llm-streaming.md',
  LlmOperationInput: 'llm-streaming.md',
  LlmOperationObserver: 'llm-streaming.md',
  LlmOperationFactories: 'llm-streaming.md',
  PreparedAdapterOperation: 'llm-streaming.md',
  PreparedLlmOperation: 'llm-streaming.md',
  ModelSearchRoute: 'web.md',
  PreparedModelSearch: 'web.md',
  ModelSearchImplementation: 'web.md',
  ModelSearchUsageFields: 'web.md',
  LlmRuntime: 'llm-streaming.md',
  PiAiProviderProfile: 'llm-streaming.md',
  PiAiProviderRegistration: 'llm-streaming.md',
  StreamChunk: 'llm-streaming.md',
  SkillProviderControl: 'skills.md',
  CreateSessionOptions: 'persistence.md',
  PrepareSessionOptions: 'persistence.md',
  SessionHeader: 'persistence.md',
  SessionInspection: 'persistence.md',
  SessionEventSuffix: 'persistence.md',
  SessionLocation: 'persistence.md',
  SessionPreparation: 'persistence.md',
  SessionPersistenceSnapshot: 'persistence.md',
  SessionPersistenceRevision: 'persistence.md',
  BrowserUseProviderName: 'browser-use.md',
  ComputerUseProviderName: 'computer-use.md',
  ComputerUseUnavailableReason: 'computer-use.md',
  SessionAccessType: 'persistence.md',
  SessionHandleType: 'persistence.md',
  SessionPersistenceCreateOptions: 'persistence.md',
  SessionPersistenceOpenOptions: 'persistence.md',
  SessionPersistenceStatOptions: 'persistence.md',
  SessionPersistenceListOptions: 'persistence.md',
  SessionStorageMetadata: 'persistence.md',
  SessionPersistencePage: 'persistence.md',
  SessionPersistencePageRequest: 'persistence.md',
  SessionHistoryIndex: 'persistence.md',
  SessionHistoryIndexItem: 'persistence.md',
  SessionContentMetadata: 'persistence.md',
  ReservedProjectDraft: 'persistence.md',
  SessionDraftModelSelection: 'persistence.md',
  SessionDraftReservation: 'persistence.md',
  SessionDraftReservationRequest: 'persistence.md',
  SessionRawArtifact: 'persistence.md',
  ConfinedArgv: 'sandbox.md',
  SandboxExecutionPolicy: 'sandbox.md',
  SandboxMode: 'sandbox.md',
  SandboxPolicy: 'sandbox.md',
  TerminalBackend: 'terminal.md',
  TerminalCreatorId: 'collaboration.md',
  TerminalReadRequest: 'terminal.md',
  TerminalReadResult: 'terminal.md',
  TerminalSendOperation: 'terminal.md',
  TerminalSendRequest: 'terminal.md',
  TerminalSessionControl: 'terminal.md',
  TerminalSessionId: 'terminal.md',
  TerminalSessionSnapshot: 'terminal.md',
  TerminalSignal: 'terminal.md',
  TerminalSignalResult: 'terminal.md',
  TerminalSpawnRequest: 'terminal.md',
  TerminalSpawnResult: 'terminal.md',
  SandboxPolicyRequest: 'sandbox.md',
  ScopeKey: 'scope.md',
  Scoped: 'scope.md',
  EpochHeader: 'session.md',
  Session: 'session.md',
  SessionAppendAdmission: 'session.md',
  SessionEventMap: 'session.md',
  SessionMessageProjection: 'session.md',
  TurnEndReason: 'session.md',
  TurnTrigger: 'session.md',
  SessionEventReadRequest: 'session-query.md',
  SessionEventRecord: 'session-query.md',
  SessionEventResultFilter: 'session-query.md',
  SessionEventSearchDocument: 'session-query.md',
  SessionEventSearchHit: 'session-query.md',
  SessionEventSearchPage: 'session-query.md',
  SessionEventSearchRequest: 'session-query.md',
  SessionEventTrace: 'session-query.md',
  SessionEventTraceObservation: 'session-query.md',
  SessionEventTraceRequest: 'session-query.md',
  SessionEventWindow: 'session-query.md',
  SessionLineageTrace: 'session-query.md',
  SessionObservation: 'session-query.md',
  SessionObservationOptions: 'session-query.md',
  SessionRecord: 'session-query.md',
  SessionResultFilter: 'session-query.md',
  SessionSearchExecContext: 'session-query.md',
  SessionSearchHit: 'session-query.md',
  SessionSearchPage: 'session-query.md',
  SessionSearchRequest: 'session-query.md',
  SessionTitleObservation: 'session-query.md',
  SessionTitleObservationResult: 'session-query.md',
  SessionTitleProvider: 'session-title.md',
  SessionTitleSnapshot: 'session-title.md',
  SkillCatalogSnapshot: 'skills.md',
  SkillDefinition: 'skills.md',
  SkillLookupOptions: 'skills.md',
  SkillProvider: 'skills.md',
  SkillProviderObservation: 'skills.md',
  SkillRegistration: 'skills.md',
  SkillViewOptions: 'skills.md',
  SkillSummary: 'skills.md',
  SaveTextSpill: 'spill.md',
  SpillRef: 'spill.md',
  ContinuableCreateRequest: 'subagent.md',
  ContinuableStart: 'subagent.md',
  ContinuableStartSpec: 'subagent.md',
  AgentMessageSource: 'subagent.md',
  SubagentCatalog: 'subagent.md',
  SubagentDescendantListEntry: 'subagent.md',
  SubagentSendMessageOptions: 'subagent.md',
  SubagentInterruptAuthority: 'subagent.md',
  SubagentInterruptReceipt: 'subagent.md',
  SubagentListEntry: 'subagent.md',
  SubagentMemberNames: 'subagent.md',
  SubagentPromptContentPart: 'subagent.md',
  SubagentPromptReceipt: 'subagent.md',
  SubagentPromptRequest: 'subagent.md',
  SubagentProvider: 'subagent.md',
  SubagentRun: 'subagent.md',
  SubagentRuntime: 'subagent.md',
  SubagentStartRequest: 'subagent.md',
  AssembleContext: 'system-prompt.md',
  PromptContext: 'system-prompt.md',
  PromptSection: 'system-prompt.md',
  SystemPrompt: 'system-prompt.md',
  PromptSectionOrderName: 'system-prompt.md',
  PromptContextOrderName: 'system-prompt.md',
  ToolProviderResult: 'system-prompt.md',
  JobDoneListener: 'jobs.md',
  JobId: 'jobs.md',
  JobRead: 'jobs.md',
  JobSnapshot: 'jobs.md',
  JobStart: 'jobs.md',
  JobsChangedListener: 'jobs.md',
  JobView: 'jobs.md',
  JobChunk: 'jobs.md',
  JobSpec: 'jobs.md',
  JobHandle: 'jobs.md',
  JobHooks: 'jobs.md',
  JobOutcome: 'jobs.md',
  JobOutputSource: 'jobs.md',
  JobSourceRead: 'jobs.md',
  JobOutputRead: 'jobs.md',
  JobAppendOptions: 'jobs.md',
  JobChannel: 'jobs.md',
  JobEvent: 'jobs.md',
  JobEventFilter: 'jobs.md',
  JobEventListener: 'jobs.md',
  JobEvents: 'jobs.md',
  JobSettleCause: 'jobs.md',
  CreateTeamTaskRequest: 'agent-team.md',
  CreateWorktreeRequest: 'worktrees.md',
  CreatedWorktree: 'worktrees.md',
  SendTeamMessageRequest: 'agent-team.md',
  SendTeamMessageResult: 'agent-team.md',
  SpawnTeammateRequest: 'agent-team.md',
  SpawnTeammateResult: 'agent-team.md',
  TeamId: 'agent-team.md',
  TeamMemberView: 'agent-team.md',
  TeamMembership: 'agent-team.md',
  TeamTaskMutationResult: 'agent-team.md',
  TeamView: 'agent-team.md',
  TeamTaskId: 'agent-team.md',
  TeamTaskView: 'agent-team.md',
  TeamProjection: 'agent-team.md',
  TeamMemberProjection: 'agent-team.md',
  TeamWaitResult: 'agent-team.md',
  UpdateTeamTaskRequest: 'agent-team.md',
  ModDefinition: 'claude-code-mods.md',
  SurfacePressResult: 'claude-code-mods.md',
  SurfaceSnapshot: 'claude-code-mods.md',
  TokenMeasurement: 'token-meter.md',
  PtcDispatchLog: 'tools.md',
  PtcStopProgramDispatch: 'tools.md',
  PostToolDecision: 'tools.md',
  PreToolDecision: 'tools.md',
  ToolDefinition: 'tools.md',
  RecordingApproval: 'voice-input.md',
  VoiceGrant: 'voice-input.md',
  SampleApproval: 'read-aloud.md',
  ReadingApproval: 'read-aloud.md',
  SynthesisProviderId: 'read-aloud.md',
  ToolExecution: 'tools.md',
  ToolDispatchExecution: 'tools.md',
  ToolExecutionInput: 'tools.md',
  ToolExecutionMode: 'tools.md',
  ToolExecutionResult: 'tools.md',
  ToolExecutionToken: 'tools.md',
  ToolGuard: 'tools.md',
  ToolGuardDenial: 'tools.md',
  ToolPresentationMode: 'tools.md',
  ToolPresentationModeInput: 'tools.md',
  ToolRegistry: 'tools.md',
  ToolSource: 'tools.md',
  ToolCallParent: 'tools.md',
  ToolRuntime: 'tools.md',
  ToolsService: 'tools.md',
  ToolExecutor: 'tools.md',
  ToolModelInput: 'tools.md',
  ToolPromptSection: 'tools.md',
  ToolBatchInput: 'tools.md',
  ToolBatchResult: 'tools.md',
  ToolActivationContext: 'tools.md',
  ToolRegistrationOptions: 'tools.md',
  ResolvedToolSet: 'tools.md',
  ToolRestriction: 'tools.md',
  ToolSchema: 'tools.md',
  SettingsNamespace: 'settings.md',
  SettingsNamespaceInput: 'settings.md',
  SettingsRegisterOptions: 'settings.md',
  SettingsSectionHooks: 'settings.md',
  SettingsScope: 'settings.md',
  SettingsDescriptor: 'settings.md',
  SettingsDescribeValue: 'settings.md',
  SettingsPathOp: 'settings.md',
  SettingsDescribeOptions: 'settings.md',
  SettingsUpdateSource: 'settings.md',
  AuthorizationEntry: 'credentials.md',
  AuthorizationFlow: 'credentials.md',
  AuthorizationInteraction: 'credentials.md',
  AuthorizationMethod: 'credentials.md',
  AuthorizationNotice: 'credentials.md',
  AuthorizationOutcome: 'credentials.md',
  AccountView: 'credentials.md',
  AccountDetails: 'credentials.md',
  AccountClientMetadata: 'credentials.md',
  AccountBonusBatch: 'credentials.md',
  AccountBonusOrderId: 'credentials.md',
  AccountUserId: 'credentials.md',
  PlatformSession: 'credentials.md',
  SignInAttemptId: 'credentials.md',
  AuthorizationPrompt: 'credentials.md',
  AuthorizationRequest: 'credentials.md',
  AuthorizationSession: 'credentials.md',
  AuthorizationSettlement: 'credentials.md',
  AuthorizationStatus: 'credentials.md',
  CredentialRef: 'credentials.md',
  CredentialKey: 'credentials.md',
  CredentialInfo: 'credentials.md',
  ModelCredentialUse: 'credentials.md',
  CredentialRecord: 'credentials.md',
  CredentialRecordEntry: 'credentials.md',
  CredentialRecordInfo: 'credentials.md',
  ReadOnlyCredentialLayer: 'credentials.md',
  ResolvedCredential: 'credentials.md',
  AskUserQuestionAnswer: 'user-questions.md',
  AskUserQuestionItem: 'user-questions.md',
  ProjectDecisionId: 'user-questions.md',
  ProjectQuestionWork: 'user-questions.md',
  ProjectQuestionChoices: 'user-questions.md',
  AskUserQuestionRequest: 'user-questions.md',
  AskUserQuestionRequestEvent: 'user-questions.md',
  TimedUserQuestionResult: 'user-questions.md',
  UserQuestionProvider: 'user-questions.md',
  WebFetchProvider: 'web.md',
  WebFetchRequest: 'web.md',
  WebFetchResult: 'web.md',
  WebSearchProvider: 'web.md',
  WebSearchRequest: 'web.md',
  WebSearchResult: 'web.md',
  WorkflowRun: 'workflow.md',
  PermissionCatalog: 'permission-presets.md',
  PresetOption: 'permission-presets.md',
  PresetSpec: 'permission-presets.md',
  WebRoute: 'web-server.md',
  WebRequestGuard: 'web-server.md',
  IndexInjection: 'web-server.md',
  StorageBackend: 'storage.md',
  StorageForms: 'storage.md',
  Domain: 'storage.md',
  DomainSpec: 'storage.md',
  DomainChanged: 'storage.md',
  DomainFacility: 'storage.md',
  VerifiedWebhookDelivery: 'webhook.md',
  WebhookRule: 'webhook.md',
  WebhookRuleId: 'webhook.md',
  Workspace: 'workspace.md',
  ArchiveSessionOptions: 'workspace.md',
  SessionActivity: 'workspace.md',
  SessionActivityRequest: 'workspace.md',
  WorkspaceArchiveSessionRequest: 'workspace.md',
  WorkspaceArchiveValue: 'workspace.md',
  WorkspaceCreateRequest: 'workspace.md',
  WorkspaceCreateValue: 'workspace.md',
  WorkspaceDeleteRequest: 'workspace.md',
  WorkspaceDeleteValue: 'workspace.md',
  WorkspaceFollowFrame: 'workspace.md',
  WorkspaceId: 'workspace.md',
  WorkspaceArchiveSnapshot: 'workspace.md',
  WorkspaceCatalogChange: 'workspace.md',
  ArchivedSessionEntry: 'workspace.md',
  WebBootGraph: 'client-modules.md',
  ClientArtifactBaseline: 'client-modules.md',
  SessionTelemetryRecord: 'session-telemetry.md',
  WorkflowRunInfo: 'workflow.md',
  WorkflowStartRequest: 'workflow.md',
  ProjectionDefinition: 'session-projection.md',
  SessionProjectionStateMap: 'session-projection.md',
  SessionProjectionMap: 'session-projection.md',
  ProjectionChangeListener: 'session-projection.md',
  ProjectionRegistrationChangeListener: 'session-projection.md',
  ProjectionSnapshot: 'session-projection.md',
  ProjectionCheckpoint: 'session-projection.md',
  DirectoryPickerCapability: 'workspace.md',
  TypertContribution: 'typert.md',
  TypertFace: 'typert.md',
  TypertPackageFilter: 'typert.md',
  TypertPackageRecord: 'typert.md',
  TypertSchemaFilter: 'typert.md',
  TypertSchemaRecord: 'typert.md',
  Reload: 'boot.md',
  ProfileReconciliation: 'boot.md',
  PluginChange: 'boot.md',
  PluginInstallLogChunk: 'boot.md',
  PluginInstallProgress: 'boot.md',
  PluginInstallFrame: 'boot.md',
  PluginInfo: 'boot.md',
  ParsedInstallSpec: 'boot.md',
  PluginConfigDescription: 'boot.md',
  PluginConfigValue: 'boot.md',
  BundleInfo: 'boot.md',
  PluginSpecInspection: 'boot.md',
  PluginRegistries: 'boot.md',
  InspectOptions: 'boot.md',
  ChangeResult: 'boot.md',
  PluginEntryId: 'boot.md',
  InstallBundleOptions: 'boot.md',
  PluginInstallCancellation: 'boot.md',
  PluginInstallRequestId: 'boot.md',
  MarketIndexSummary: 'boot.md',
  MarketListingEntry: 'boot.md',
  MarketQuery: 'boot.md',
  MarketSearchResult: 'boot.md',
  MarketSort: 'boot.md',
  PluginManagementAccess: 'boot.md',
  PluginManagementCatalog: 'boot.md',
  PluginManagementCapability: 'boot.md',
  PluginDesiredState: 'boot.md',
  PluginSelectionObservation: 'boot.md',
  PluginDesiredStateSnapshot: 'boot.md',
  PluginDesiredStatePublish: 'boot.md',
}

/** TypeScript lib and pinned framework types with no repository-owned data page. */
export const FOUNDATION_TYPE_NAMES: ReadonlySet<string> = new Set([
  'Disposable',
  'Plugin',
  'AbortSignal',
  'AsyncIterable',
  'Array',
  'Context',
  'Error',
  'Map',
  'ReadonlyMap',
  'ReadonlySet',
  'Exclude',
  'Extract',
  'NonNullable',
  'Omit',
  'Partial',
  'ReturnType',
  'Pick',
  'Promise',
  'Awaited',
  'ReadableStream',
  'Record',
  'Request',
  'Response',
  'Headers',
  'Readonly',
  'Uint8Array',
  'AsyncGenerator',
])

/** Project types deliberately documented outside the subsystems catalog. */
export const TYPE_LINK_EXEMPTIONS: Readonly<Record<string, string>> = {
  SessionAutoResumeView: 'recovery card frames are owned by packages/experimental/session-auto-resume/src/types.ts',
  SessionAutoResumeDecision: 'recovery card decisions are owned by packages/experimental/session-auto-resume/src/types.ts',
  TimelineInstallation: 'event-local installation record is owned by packages/experimental/timeline/src/delegation.ts',
  IncomingMessage: 'Node HTTP request forwarding is owned by packages/host/webserver/README.md',
  TerminalShell: 'Browser terminal shell profiles are owned by packages/api/terminal-controller/README.md',
  TerminalEnvironment: 'Browser terminal environment fields are owned by packages/api/terminal-controller/README.md',
  WebTerminalInfo: 'Browser terminal metadata is owned by packages/api/terminal-controller/README.md',
  TerminalCreateRequest: 'Browser terminal allocation fields are owned by packages/api/terminal-controller/README.md',
  TerminalAttachmentId: 'Browser terminal input ownership is owned by packages/api/terminal-controller/README.md',
  TerminalFrame: 'Browser terminal stream frames are owned by packages/api/terminal-controller/README.md',
  TerminalRetentionFrame: 'Browser terminal window holds are owned by packages/api/terminal-controller/README.md',
  WebTerminalId: 'Browser terminal identity is owned by packages/api/terminal-controller/README.md',
  TerminalAdminInfo: 'Managed terminal ownership and metadata are owned by packages/api/terminal-controller/README.md',
  TerminalOwnerId: 'Managed terminal ownership and metadata are owned by packages/api/terminal-controller/README.md',
  TerminalAuthority: 'Managed terminal ownership and metadata are owned by packages/api/terminal-controller/README.md',
  ProductEvent: 'Desktop event fields are owned by packages/client/product-analytics/README.md and src/events.ts',
  ConnectionFetchHandler: 'shared Fetch dispatch is owned by packages/client/connection/src/rpc.ts',
  ConnectionRequestRejection: 'transport rejection status is owned by packages/client/connection/src/rpc.ts',
  ConnectionTrustRequest: 'transport authentication input is owned by packages/client/connection/src/rpc.ts',
  PeerAdmission: 'Peer admission outcome is owned by packages/client/connection/src/rpc.ts',
  PeerScope: 'Peer scope contract is owned by packages/typert/protocol/src/types.ts',
  ConnectionIndexRequest: 'frontend authentication request is owned by packages/client/connection/src/rpc.ts',
  ConnectionAuthenticationRequest: 'deployment authentication carrier facts are documented in packages/client/connection/README.md#api-browser-trust-fence',
  ConnectionIndexResponse: 'frontend authentication response is owned by packages/client/connection/src/rpc.ts',
  Profile: 'resolved profile layers are owned by packages/boot/app-boot/README.md',
  PluginInventoryReport: 'observed bundle and entry inventory is documented in packages/boot/plugin-manager/README.md',
  PatchOptions: 'Include patch entries are owned by vendor/include (vendored upstream)',
  McpResourceProvider: 'scoped resource provider is owned by packages/mcp/mcp-resources/README.md',
  'z.ZodType': 'Zod response validation API is owned by https://zod.dev/packages/zod',
  McpManagedServerStatus: 'managed server status union is owned by packages/mcp/mcp-manager/src/types.ts',
  McpManagedServerView: 'managed server list row is owned by packages/mcp/mcp-manager/src/types.ts',
  McpServerRegistration: 'plugin-registered server entry is owned by packages/mcp/mcp-manager/src/index.ts',
  McpProbeOptions: 'probe input contract is owned by packages/mcp/mcp-client/README.md',
  McpProbeResult: 'probe result contract is owned by packages/mcp/mcp-client/README.md',
  WorktreeCleanup: 'process-local checkout cleanup record is owned by packages/experimental/worktree/src/types.ts',
  Socket: 'Node.js byte stream API is owned by https://nodejs.org/api/net.html#class-netsocket',
  Duplex: 'Node.js duplex stream API is owned by https://nodejs.org/api/stream.html#class-streamduplex',
  RemoteDesktopLevelView: 'BFF wire view is owned by packages/api/remote-desktop-controller/src/types.ts',
  RemoteDesktopTargetView: 'BFF wire view is owned by packages/api/remote-desktop-controller/src/types.ts',
  RemoteDesktopGrantScopeView: 'BFF wire view is owned by packages/api/remote-desktop-controller/src/types.ts',
  RemoteDesktopGrantView: 'BFF wire view is owned by packages/api/remote-desktop-controller/src/types.ts',
  RemoteDesktopAttachView: 'BFF wire view is owned by packages/api/remote-desktop-controller/src/types.ts',
  RemoteDesktopSpecView: 'BFF wire view is owned by packages/api/remote-desktop-controller/src/types.ts',
  RemoteDesktopStatusView: 'BFF wire view is owned by packages/api/remote-desktop-controller/src/types.ts',
  RemoteDesktopGrantInputView: 'BFF wire view is owned by packages/api/remote-desktop-controller/src/types.ts',
  RemoteDesktopAuditEventView: 'BFF wire view is owned by packages/api/remote-desktop-controller/src/types.ts',
  PersonalSessionCatalogReader: 'same-process directory reader is documented in packages/host/apiproxy/README.md',
  SessionHandle: 'persistence handle contract is owned by packages/session/session-persistence/README.md',
  SessionHandleMode: 'persistence handle mode is owned by packages/session/session-persistence/README.md',
  PersistenceSessionHandle: 'private persistence handle implementation is owned by packages/session/session-persistence/src/index.ts',
  ContractSessionHandle: 'contract-backed write handle is owned by packages/session/session-persistence/src/index.ts',
  LegacySessionHandle: 'legacy write handle contract is owned by packages/session/session-persistence/README.md',
  z: 'schemastery schema constructor is owned by vendor/schemastery (vendored upstream)',
  BeginCommandRequest: 'event-local request contract is owned by packages/client/ui-input-trigger/src/types.ts',
  InsertReferenceRequest: 'event-local request contract is owned by packages/client/ui-input-trigger/src/types.ts',
  ConsumeTokenRequest: 'event-local request contract is owned by packages/client/ui-input-trigger/src/types.ts',
  InsertTextRequest: 'event-local request contract is owned by packages/client/ui-input-trigger/src/types.ts',
  AgentHandle: 'agent ownership handle is owned by packages/core/agent/README.md',
  StandingRealmHook: 'realm mount hook is owned by packages/preset/agent-preset-registry/src/index.ts',
  AgentPreset: 'discovered preset record is owned by packages/preset/agent-preset-registry/README.md',
  AgentPresetComposition: 'preset composition inventory is owned by packages/preset/agent-preset-registry/README.md',
  AgentPresetCompositionRow: 'preset composition inventory row is owned by packages/preset/agent-preset-registry/README.md',
  CompositionRowEnablement: 'preset composition enablement is owned by packages/preset/agent-preset-registry/README.md',
  PresetMetadata: 'preset display text is owned by packages/preset/agent-preset-registry/README.md',
  PresetDefinition: 'declarative configuration is owned by packages/preset/agent-preset/README.md',
  AgentPresetInspection: 'retained revision modules and isolation diagnostics are owned by packages/preset/agent-preset-registry/README.md',
  BashEnvContributor: 'service-local extension type is owned by packages/shell/tool-bash/src/index.ts',
  BashEnvVariableInfo: 'service-local metadata type is owned by packages/shell/tool-bash/src/index.ts',
  AuthorizedBrowserProfile: 'managed browser profile seam type is owned by packages/browser-use/browser-profile/src/types.ts',
  BrowserOperation: 'managed browser profile operation fields are owned by packages/browser-use/browser-profile/src/types.ts',
  BrowserProfileAcquireResult: 'managed browser profile seam type is owned by packages/browser-use/browser-profile/src/types.ts',
  BrowserProfileId: 'managed browser profile brand is owned by packages/browser-use/browser-profile/src/brand.ts',
  BrowserProfileLease: 'managed browser profile seam type is owned by packages/browser-use/browser-profile/src/types.ts',
  BrowserProfileReleaseResult: 'managed browser profile seam type is owned by packages/browser-use/browser-profile/src/types.ts',
  CompactionAgentContext: 'compaction service input is owned by packages/compaction/compaction/src/index.ts',
  ManualCompactAgentContext: 'manual compaction service input is owned by packages/compaction/compaction/src/index.ts',
  ClientResponse: 'wire response message is owned by packages/host/apiproxy/src/api/rpc.ts',
  ApprovalRequestId: 'dynamic Plugin approval identity is owned by packages/extensions/cordis-host-runner/src/types.ts',
  CordisErrorDetails: 'Cordis runtime error payload is owned by packages/extensions/cordis-host-runner/src/types.ts',
  CordisInspectPlatform: 'Cordis inspect platform identity is owned by packages/extensions/cordis-host-runner/src/types.ts',
  CordisInspectConnectionId: 'Cordis inspect stream identity is owned by packages/extensions/cordis-host-runner/src/types.ts',
  CordisInspectConnectionReady: 'Cordis inspect stream announcement is owned by packages/extensions/cordis-host-runner/src/types.ts',
  CordisInspectDelivery: 'Cordis inspect directed delivery is owned by packages/extensions/cordis-host-runner/src/types.ts',
  CordisInspectProviderManifest: 'Cordis inspect provider manifest is owned by packages/extensions/cordis-host-runner/src/types.ts',
  CordisInspectProviderView: 'Cordis inspect provider view is owned by packages/extensions/cordis-host-runner/src/types.ts',
  CordisInspectQueryRequest: 'Cordis inspect transport payload is owned by packages/extensions/cordis-host-runner/src/types.ts',
  CordisInspectQueryResolution: 'Cordis inspect query result is owned by packages/extensions/cordis-host-runner/src/types.ts',
  CordisInspectQueryResolved: 'Cordis inspect transport payload is owned by packages/extensions/cordis-host-runner/src/types.ts',
  CordisInspectRequestId: 'Cordis inspect request identity is owned by packages/extensions/cordis-host-runner/src/types.ts',
  CordisInspectResolveAck: 'Cordis inspect resolution acknowledgement is owned by packages/extensions/cordis-host-runner/src/types.ts',
  CordisDynamicPackageId: 'dynamic Package identity is owned by packages/extensions/cordis-host-runner/src/types.ts',
  CordisDynamicPluginId: 'dynamic Plugin identity is owned by packages/extensions/cordis-host-runner/src/types.ts',
  CordisDynamicPluginRunId: 'dynamic Plugin run identity is owned by packages/extensions/cordis-host-runner/src/types.ts',
  CordisDynamicRunMode: 'dynamic Plugin activation mode is owned by packages/extensions/cordis-host-runner/src/types.ts',
  DynamicCordisClientSource: 'dynamic-package payload contract is owned by packages/extensions/cordis-host-runner/src/types.ts',
  DynamicCordisDefineReceipt: 'dynamic-package payload contract is owned by packages/extensions/cordis-host-runner/src/types.ts',
  DynamicCordisDefineRequest: 'dynamic-package payload contract is owned by packages/extensions/cordis-host-runner/src/types.ts',
  DynamicCordisHostHalfResult: 'dynamic-package payload contract is owned by packages/extensions/cordis-host-runner/src/types.ts',
  DynamicCordisInventoryRow: 'dynamic-package payload contract is owned by packages/extensions/cordis-host-runner/src/types.ts',
  DynamicCordisInvokeResult: 'dynamic-package payload contract is owned by packages/extensions/cordis-host-runner/src/types.ts',
  DynamicCordisPackageInspection: 'dynamic Package source inspection is owned by packages/extensions/cordis-host-runner/src/registry.ts',
  DynamicCordisPluginInspection: 'dynamic Plugin inspection is owned by packages/extensions/cordis-host-runner/src/registry.ts',
  DynamicCordisRequestResolved: 'dynamic-package payload contract is owned by packages/extensions/cordis-host-runner/src/types.ts',
  DynamicCordisRetracted: 'dynamic-package payload contract is owned by packages/extensions/cordis-host-runner/src/types.ts',
  DynamicCordisRunRequest: 'dynamic-package payload contract is owned by packages/extensions/cordis-host-runner/src/types.ts',
  DynamicCordisPackage: 'dynamic-package payload contract is owned by packages/extensions/cordis-host-runner/src/types.ts',
  DynamicCordisReference: 'dynamic Plugin reference is owned by packages/extensions/cordis-host-runner/src/registry.ts',
  DynamicCordisRenderFailure: 'dynamic-package payload contract is owned by packages/extensions/cordis-host-runner/src/types.ts',
  DynamicCordisResolveAck: 'dynamic-package payload contract is owned by packages/extensions/cordis-host-runner/src/types.ts',
  DynamicCordisRunResolution: 'dynamic-package payload contract is owned by packages/extensions/cordis-host-runner/src/types.ts',
  DynamicCordisRunResponse: 'dynamic-package payload contract is owned by packages/extensions/cordis-host-runner/src/types.ts',
  DynamicCordisSnapshotRow: 'dynamic-package payload contract is owned by packages/extensions/cordis-host-runner/src/types.ts',
  DynamicCordisStopResponse: 'dynamic Plugin stop result is owned by packages/extensions/cordis-host-runner/src/types.ts',
  DynamicCordisUndefineReceipt: 'dynamic-package payload contract is owned by packages/extensions/cordis-host-runner/src/types.ts',
  HostCordisInspectProviderRegistration: 'Host inspect provider registration is owned by packages/extensions/cordis-host-runner/src/inspect-registry.ts',
  DomainImpl: 'domain implementation contract is owned by packages/storage/storage-domain/README.md',
  CommandExecution: 'executor return contract is owned by packages/interaction/commands/src/index.ts',
  'z.core.JSONSchema.BaseSchema': 'zod projection output is owned by the zod v4 API',
  'z.core.ToJSONSchemaParams': 'zod projection parameters are owned by the zod v4 API',
  TypertDisposer: 'Typert lifecycle contract is owned by packages/typert/protocol/README.md',
  InvokeRemoteRequest: 'gateway invocation contract is owned by packages/api/gateway/README.md',
  LocaleDict: 'service-local dictionary fields are owned by packages/client/i18n/src/index.ts',
  ThemeTokens: 'service-local token dictionary is owned by packages/client/ui-theme/src/index.ts',
  Translate: 'service-local bound translator is owned by packages/client/i18n/src/index.ts',
  WebUpgradeRoute:
    'upgrade route registration contract is owned by packages/host/webserver/src/index.ts',
  JsonValue: 'JSON value union is owned by packages/core/session/src/json.ts',
  KnobState: 'projection unit state fields are owned by packages/interaction/permission-presets/README.md',
  PermissionSelect: 'permissions projection payload is owned by packages/interaction/permission-presets/src/types.ts',
  PromptAssembly: 'assembly result is owned by packages/core/system-prompt/README.md',
  PromptPresentation: 'presentation inputs are owned by packages/core/system-prompt/README.md',
  RequestRunId: 'dynamic-package payload contract is owned by packages/extensions/cordis-host-runner/src/types.ts',
  RpcReceipt: 'carrier-layer receipt is owned by packages/host/apiproxy/src/api/rpc.ts',
  SessionForkSource: 'service-local fork input is owned by packages/core/session/src/index.ts',
  SubagentRunEndInfo: 'event payload contract is owned by packages/subagent/subagent/src/types.ts',
  SubagentRunInfo: 'event payload contract is owned by packages/subagent/subagent/src/types.ts',
  DeepSeekLlmApiExtensionMap: 'request-extension registry vocabulary is owned by packages/llm/deepseek-llm-api-extensions/README.md',
  DeepSeekLlmApiExtensionProvider: 'request-extension provider contract is owned by packages/llm/deepseek-llm-api-extensions/README.md',
  DeepSeekLlmApiExtensionRequest: 'request-extension input contract is owned by packages/llm/deepseek-llm-api-extensions/README.md',
  PreparedDeepSeekLlmApiExtensions: 'prepared request-extension transaction is owned by packages/llm/deepseek-llm-api-extensions/README.md',
  SubagentModelSelectionSettings: 'subagent model-selection settings are owned by packages/subagent/tool-subagent/README.md',
  AgentPresetRoster: 'path-free preset roster is owned by packages/preset/agent-preset-registry/README.md',
  AgentPresetDocument: 'preset composition view is owned by packages/preset/agent-preset-registry/README.md',
  WorkflowAgentEndInfo: 'event-local snapshot is owned by packages/workflow/workflow/src/index.ts',
  WorkflowAgentInfo: 'event-local snapshot is owned by packages/workflow/workflow/src/index.ts',
  WorkflowResultInfo: 'event-local snapshot is owned by packages/workflow/workflow/src/index.ts',
  Principal: 'Remote caller identity vocabulary is owned by packages/typert/protocol/src/types.ts',
  PrincipalMap: 'merge-extensible principal registry is owned by packages/typert/protocol/src/types.ts',
  RemoteAccessResource: 'method-level resource identity is owned by packages/typert/protocol/src/remote-access.ts',
  RemoteAccessDecision: 'access decision contract is owned by packages/api/remote-access/src/types.ts',
  RemoteAccessRequest: 'access question contract is owned by packages/api/remote-access/src/types.ts',
  RemoteAccessPolicy: 'non-owner policy contract is owned by packages/api/remote-access/src/types.ts',
  RemoteAccessFrame: 'access snapshot stream frame is owned by packages/api/remote-access/src/types.ts',
  RemoteAccessBaseline: 'opening access snapshot frame is owned by packages/api/remote-access/src/index.ts',
  BranchUpdateMethod: 'change-request provider update vocabulary is owned by packages/experimental/forge/src/types.ts',
  BranchUpdateRequest: 'change-request provider update input is owned by packages/experimental/forge/src/types.ts',
  ChangeRequestListener: 'change-request listener contract is owned by packages/experimental/forge/src/types.ts',
  ChangeRequestRef: 'provider-local change-request identity is owned by packages/experimental/forge/src/types.ts',
  ChangeRequestReviewer: 'change-request reviewer record is owned by packages/experimental/forge/src/types.ts',
  ChangeRequestSnapshot: 'change-request state snapshot is owned by packages/experimental/forge/src/types.ts',
  ChangeRequestUpdate: 'change-request update patch is owned by packages/experimental/forge/src/types.ts',
  AutoMergeRequest: 'public review API type documented in packages/experimental/forge/src/types.ts',
  AutomationCandidate: 'public schedule API type documented in packages/schedule/schedule/src/source-types.ts',
  ChangeRequestActivity: 'public review API type documented in packages/experimental/forge/src/types.ts',
  ChangeRequestBriefListener: 'public review API type documented in packages/experimental/forge/src/types.ts',
  ChangeRequestDescription: 'public review API type documented in packages/experimental/forge/src/types.ts',
  ChangeRequestKnownState: 'public review API type documented in packages/experimental/forge/src/types.ts',
  ChangeRequestStateChange: 'public review API type documented in packages/experimental/forge/src/types.ts',
  ChangeRequestWatchOptions: 'public review API type documented in packages/experimental/forge/src/types.ts',
  EnterWorktreeRequest: 'public worktree API type documented in packages/experimental/worktree/src/types.ts',
  EnteredWorktree: 'public worktree API type documented in packages/experimental/worktree/src/types.ts',
  ForgeChangeCommits: 'public review API type documented in packages/experimental/client-ui-forge/src/types.ts',
  ForgeCommandRule: 'public review API type documented in packages/experimental/forge/src/types.ts',
  ForgeDescription: 'public review API type documented in packages/experimental/forge/src/types.ts',
  ForgeExtensionState: 'public review API type documented in packages/experimental/client-ui-forge/src/types.ts',
  ForgeLens: 'public review API type documented in packages/experimental/client-ui-forge/src/types.ts',
  ForgeLensFrame: 'public review API type documented in packages/experimental/client-ui-forge/src/types.ts',
  ForgeLensRequest: 'public review API type documented in packages/experimental/client-ui-forge/src/types.ts',
  ForgeLocalWrite: 'public review API type documented in packages/experimental/client-ui-forge/src/types.ts',
  ForgeLocalWriteResult: 'public review API type documented in packages/experimental/client-ui-forge/src/types.ts',
  ForgeProviderHostsFrame: 'public review API type documented in packages/experimental/client-ui-forge/src/types.ts',
  ForgeRegistrationHandle: 'public review API type documented in packages/experimental/forge/src/types.ts',
  ForgeReviewChangeRequest: 'public review API type documented in packages/experimental/client-ui-forge/src/types.ts',
  ForgeReviewCountFrame: 'public review API type documented in packages/experimental/client-ui-forge/src/types.ts',
  ForgeReviewFrame: 'public review API type documented in packages/experimental/client-ui-forge/src/types.ts',
  ForgeReviewQuery: 'public review API type documented in packages/experimental/client-ui-forge/src/types.ts',
  ForgeViewerFilter: 'public review API type documented in packages/experimental/forge/src/types.ts',
  ForgeViewerList: 'public review API type documented in packages/experimental/forge/src/types.ts',
  ForgeViewerQuery: 'public review API type documented in packages/experimental/forge/src/types.ts',
  ForgeViewerSource: 'public review API type documented in packages/experimental/forge/src/types.ts',
  ForgeWorktreeBases: 'public review API type documented in packages/experimental/client-ui-forge/src/types.ts',
  ForgeWriteConfirmation: 'public review API type documented in packages/experimental/forge/src/types.ts',
  ForgeWriteId: 'public review API type documented in packages/experimental/client-ui-forge/src/types.ts',
  ForgeWritePrompt: 'public review API type documented in packages/experimental/client-ui-forge/src/types.ts',
  ForgeWriteRequest: 'public review API type documented in packages/experimental/forge/src/types.ts',
  ScheduleIdType: 'ScheduleId from packages/schedule/schedule/src/types.ts identifies the destination schedule',
  AgentTerminalId: 'Agent terminal identifier documented in packages/api/terminal-controller/src/types.ts',
  AgentTerminalInfo: 'Agent terminal control and ownership documented in packages/api/terminal-controller/src/types.ts',
  TerminalUserId: 'operator identifier owned by packages/terminal/terminal/src/types.ts',
  ForgeActionFailure: 'provider action failure record is owned by packages/experimental/forge/src/types.ts',
  ForgeCommitList: 'provider commit list page is owned by packages/experimental/forge/src/types.ts',
  ForgeFailure: 'provider failure union is owned by packages/experimental/forge/src/types.ts',
  ForgeProvider: 'change-request provider seam contract is owned by packages/experimental/forge/src/types.ts',
  ForgeReviewChange: 'review update payload is owned by packages/experimental/forge/src/types.ts',
  ForgeReadiness: 'change-request readiness record is owned by packages/experimental/forge/src/types.ts',
  ForgeRepository: 'provider repository identity is owned by packages/experimental/forge/src/types.ts',
  ForgeRerunRequest: 'check-rerun input is owned by packages/experimental/forge/src/types.ts',
  ForgeReviewData: 'provider review payload is owned by packages/experimental/forge/src/types.ts',
  ForgeReviewRequest: 'provider review submission input is owned by packages/experimental/forge/src/types.ts',
  ForgeReviewResult: 'provider review submission outcome is owned by packages/experimental/forge/src/types.ts',
  ForgeReviewWrite: 'provider review write payload is owned by packages/experimental/forge/src/types.ts',
  ForgeReviewWriteResult: 'provider review write outcome is owned by packages/experimental/forge/src/types.ts',
  ForgeReviewerCandidate: 'reviewer candidate record is owned by packages/experimental/forge/src/types.ts',
  ForgeReviewersRequest: 'reviewer-candidate query input is owned by packages/experimental/forge/src/types.ts',
  ForgeViewedFiles: 'viewed-file set payload is owned by packages/experimental/forge/src/types.ts',
  ForgeViewedRequest: 'viewed-file write input is owned by packages/experimental/forge/src/types.ts',
  MergeMethod: 'change-request merge vocabulary is owned by packages/experimental/forge/src/types.ts',
  MergeRequest: 'change-request merge input is owned by packages/experimental/forge/src/types.ts',
  SessionChangeRequest: 'Session-bound change-request row is owned by packages/experimental/forge-session/src/types.ts',
  SessionChangeRequestsListener: 'Session change-request listener contract is owned by packages/experimental/forge-session/src/types.ts',
  CreateWorktreePhase: 'checkout creation step vocabulary is owned by packages/experimental/worktree/src/types.ts',
  RestoreWorktreeRequest: 'checkout restore input is owned by packages/experimental/worktree/src/types.ts',
  RestoredWorktree: 'checkout restore outcome is owned by packages/experimental/worktree/src/types.ts',
  ForgeBaseBranches: 'base-branch read payload is owned by packages/experimental/client-ui-forge/src/types.ts',
  ForgeChangeRequestDiff: 'panel change-request diff payload is owned by packages/experimental/client-ui-forge/src/types.ts',
  ForgeChangeRequestStatesFrame: 'panel state stream frame is owned by packages/experimental/client-ui-forge/src/types.ts',
  ForgeCommitRange: 'panel commit-range input is owned by packages/experimental/client-ui-forge/src/types.ts',
  ForgeLocalCommits: 'panel local commit list payload is owned by packages/experimental/client-ui-forge/src/types.ts',
  ForgeLocalDiff: 'panel local diff payload is owned by packages/experimental/client-ui-forge/src/types.ts',
  ForgeLocalScope: 'panel local diff scope vocabulary is owned by packages/experimental/client-ui-forge/src/types.ts',
  ForgePanelState: 'panel state payload is owned by packages/experimental/client-ui-forge/src/types.ts',
  Entry: 'Loader entry record is owned by vendor/loader (vendored upstream)',
}

/** Repository data policy consumed by the Cordis catalog projector. */
export const CORDIS_CATALOG_POLICY: CordisCatalogPolicy = {
  linkedTypePages: LINK_MAP,
  foundationTypeNames: FOUNDATION_TYPE_NAMES,
  typeLinkExemptions: TYPE_LINK_EXEMPTIONS,
  runtimeServiceExclusions: new Set(['cordisInspect', 'cordisInspectStreams', 'dynamicCordisRunner']),
  runtimeServices: [{
    key: 'timer',
    type: 'TimerService',
    abstract: false,
    doc: 'Disposable timer helpers mixed into Cordis contexts.',
    source: 'vendor/timer/src/index.ts:12',
    methods: [
      {
        signature: 'timeout(callback: () => void, delay: number): () => void',
        jsDoc: '/** Run a callback once and return its disposer. */',
      },
      {
        signature: 'timeout(delay: number): Promise<void>',
        jsDoc: '/** Resolve after a delay; disposal rejects the pending promise. */',
      },
      {
        signature: 'interval(callback: () => void, delay: number): () => void',
        jsDoc: '/** Run a callback repeatedly and return its disposer. */',
      },
      {
        signature: 'interval<R = any>(delay: number): AsyncIterableIterator<void, R, void>',
        jsDoc: '/** Return an async iterator of timer ticks. */',
      },
      {
        signature: 'throttle<F extends (...args: any[]) => void>(callback: F, delay: number, noTrailing?: boolean): F & { dispose: () => void }',
        jsDoc: '/** Return a throttled function whose timer is disposed with the current fiber. */',
      },
      {
        signature: 'debounce<F extends (...args: any[]) => void>(callback: F, delay: number): F & { dispose: () => void }',
        jsDoc: '/** Return a debounced function whose timer is disposed with the current fiber. */',
      },
    ],
  }],
  inheritedEvents: [
    { name: 'internal/plugin', summary: 'A plugin fiber was created.', source: 'vendor/cordis/src/events.ts:328' },
    { name: 'internal/status', summary: 'A fiber changed lifecycle state.', source: 'vendor/cordis/src/events.ts:330' },
    { name: 'internal/service', summary: 'Interception hook for a service binding (no core producer).', source: 'vendor/cordis/src/events.ts:332' },
    { name: 'internal/update', summary: 'Waterfall: a fiber config update is being applied.', source: 'vendor/cordis/src/events.ts:334' },
    { name: 'internal/get', summary: 'Waterfall: a service is being read from the store.', source: 'vendor/cordis/src/events.ts:336' },
    { name: 'internal/set', summary: 'Waterfall: a service is being written to the store.', source: 'vendor/cordis/src/events.ts:338' },
    { name: 'internal/listener', summary: 'A listener was registered.', source: 'vendor/cordis/src/events.ts:340' },
    { name: 'internal/dispatch', summary: 'An event is being dispatched to listeners.', source: 'vendor/cordis/src/events.ts:342' },
    { name: 'hmr/change', summary: 'A watched source file changed on disk.', source: 'vendor/hmr/src/index.ts:20' },
    { name: 'hmr/reload', summary: 'Plugins are being reloaded after a change.', source: 'vendor/hmr/src/index.ts:21' },
    { name: 'exit', summary: 'The process is exiting on a signal.', source: 'vendor/loader/src/index.ts:23' },
    { name: 'loader/config-update', summary: 'The loader config tree changed.', source: 'vendor/loader/src/index.ts:24' },
    { name: 'loader/entry-init', summary: 'A config entry is being initialized.', source: 'vendor/loader/src/index.ts:25' },
    { name: 'loader/partial-dispose', summary: 'An entry is being partially disposed on reload.', source: 'vendor/loader/src/index.ts:26' },
    { name: 'loader/patch-context', summary: 'A context is being patched during a reload.', source: 'vendor/loader/src/index.ts:27' },
  ],
  inheritedServices: [
    { name: 'ctx.on / ctx.once', summary: 'Register an event listener (disposable).', source: 'vendor/cordis/src/events.ts:34' },
    { name: 'ctx.emit / ctx.parallel / ctx.serial / ctx.bail / ctx.waterfall', summary: 'Dispatch an event (sync / awaited / first-bail / short-circuit chain).', source: 'vendor/cordis/src/events.ts:34' },
    { name: 'ctx.plugin / ctx.inject', summary: 'Load a plugin / declare required services.', source: 'vendor/cordis/src/registry.ts:164' },
    { name: 'ctx.effect', summary: 'Register a disposable side effect tied to the fiber.', source: 'vendor/cordis/src/fiber.ts:9' },
    { name: 'ctx.get / ctx.set / ctx.provide / ctx.accessor / ctx.mixin', summary: 'Low-level service-store access and binding.', source: 'vendor/cordis/src/reflect.ts:7' },
    { name: 'ctx.extend / ctx.isolate / ctx.intercept', summary: 'Derive a child context (scoped services / isolation / interception).', source: 'vendor/cordis/src/context.ts:42' },
    { name: 'ctx.root / ctx.scope / ctx.fiber / ctx.registry / ctx.reflect / ctx.events / ctx.logger', summary: 'Ambient handles onto the running context graph.', source: 'vendor/cordis/src/context.ts:16' },
    { name: 'ctx.timer (+ interval / timeout / throttle / debounce)', summary: 'Disposable timer helpers. The `timer` key is provided at runtime; the four supported helpers are mixed onto ctx directly (declared via Pick).', source: 'vendor/timer/src/index.ts:4' },
    { name: 'ctx.loader', summary: 'The config Loader that booted the app (present under the loader).', source: 'vendor/loader/src/index.ts:30' },
    { name: 'ctx.hmr', summary: 'The hot-module-reload watcher (present under the hmr plugin).', source: 'vendor/hmr/src/index.ts:15' },
  ],
}


/**
 * Splice a page's generated Cordis API region into its Markdown content.
 * The page must contain exactly one `cordis-surface` marker region (the markers are
 * part of the hand-owned page skeleton once, then owned by the generator);
 * zero or several is a partition error the caller reports with the page path.
 * The match is on THIS generator's exact markers, not the generic region
 * grammar, so a page carrying only some other generator's region fails loud
 * instead of having that region overwritten.
 * @param content - the page's current full Markdown text.
 * @param region - the freshly rendered marker-delimited region.
 * @returns the page text with the region replaced.
 */
export function spliceRegion(content: string, region: string): string {
  const lines = content.split('\n')
  const begins = lines.flatMap((line, index) => (line === REGION_BEGIN ? [index] : []))
  const ends = lines.flatMap((line, index) => (line === REGION_END ? [index] : []))
  if (begins.length !== 1 || ends.length !== 1) {
    throw new Error(`expected exactly 1 cordis-surface region, found ${begins.length} BEGIN/${ends.length} END; add the BEGIN/END cordis-surface markers once`)
  }
  const begin = begins[0] ?? -1
  const end = ends[0] ?? -1
  if (end < begin) throw new Error('cordis-surface END marker precedes its BEGIN')
  return [...lines.slice(0, begin), ...region.split('\n'), ...lines.slice(end + 1)].join('\n')
}

/** The declared-vs-rendered inputs {@link walkPartitionProblems} judges. */
export interface WalkPartitionInput {
  /** Service key → source pointer, as the rendering projection produced them. */
  readonly renderedKeys: ReadonlyMap<string, string>
  /** Event scopes the rendering projection produced. */
  readonly renderedScopes: ReadonlySet<string>
  /** Event names the rendering projection produced. */
  readonly renderedEventNames: ReadonlySet<string>
  /** Context key → first declaring file, from the independent AST scan. */
  readonly declaredKeys: ReadonlyMap<string, string>
  /** Event name → first declaring file, from the independent AST scan. */
  readonly declaredEvents: ReadonlyMap<string, string>
}

/** The curated partition maps {@link walkPartitionProblems} enforces. */
export interface WalkPartitionMaps {
  readonly servicePage: Readonly<Record<string, string>>
  readonly serviceWalkExemptions: Readonly<Record<string, string>>
  readonly eventScopePage: Readonly<Record<string, string>>
  readonly eventWalkExemptions: Readonly<Record<string, string>>
}

/** Project paired Markdown destinations in one generated region to the page's locale. */
export function localizePageRegion(region: string, pageRel: string, scanRoot: string = root): string {
  if (!pageRel.endsWith('.zh.md')) return region
  const manifest = parseTranslationPairingManifest(
    readFileSync(resolve(scanRoot, 'scripts/translation-pairing.manifest.json'), 'utf8'),
  )
  return rewriteTranslationLinkLocales(region, {
    repoRoot: scanRoot,
    sourcePath: pageRel,
    isTranslationPairSource: translationPairSourcePredicate(manifest),
  }).content
}

/**
 * Judge the rendered API and the independent AST scan against the curated
 * partition maps, fail-closed in both directions for services AND events: a
 * rendered key/scope must be mapped to a page, a mapped key/scope must still
 * render, and — the backstop — a DECLARED key/event the projection cannot see
 * must carry a named walk exemption (a rendered one must not). A third
 * direction guards the scan itself: everything rendered must also be declared
 * to the scan, so a scan blind spot cannot decay silently. Pure so the
 * acceptance paths are provable without running the projection.
 * @param input - rendered API plus the declared-key/event scans.
 * @param maps - the curated page maps and walk exemptions.
 * @returns one message per violation, empty when the partition holds.
 */
export function walkPartitionProblems(input: WalkPartitionInput, maps: WalkPartitionMaps): string[] {
  const problems: string[] = []
  for (const [key, source] of input.renderedKeys) {
    if (!Object.hasOwn(maps.servicePage, key)) problems.push(`service ctx.${key} (${source}) has no SERVICE_PAGE entry; every service maps to exactly one subsystems page.`)
  }
  for (const scope of [...input.renderedScopes].sort()) {
    if (!Object.hasOwn(maps.eventScopePage, scope)) problems.push(`event scope '${scope}/*' has no EVENT_SCOPE_PAGE entry; every event scope maps to exactly one subsystems page.`)
  }
  for (const key of Object.keys(maps.servicePage)) {
    if (!input.renderedKeys.has(key)) problems.push(`SERVICE_PAGE maps 'ctx.${key}' but the projection discovers no such service; remove the stale entry.`)
  }
  for (const scope of Object.keys(maps.eventScopePage)) {
    if (!input.renderedScopes.has(scope)) problems.push(`EVENT_SCOPE_PAGE maps '${scope}/*' but the projection discovers no such scope; remove the stale entry.`)
  }
  // The rendering projection only sees a Context key it can resolve to a
  // documented service class. The independent scan reads EVERY Context merge
  // so a key the projection cannot render must either be rendered (mapped) or
  // carry a named SERVICE_WALK_EXEMPTIONS reason — never vanish silently.
  for (const [key, rel] of input.declaredKeys) {
    const rendered = input.renderedKeys.has(key)
    const exempt = Object.hasOwn(maps.serviceWalkExemptions, key)
    if (!rendered && !exempt) {
      problems.push(`ctx.${key} (${rel}) is declared in a Context merge but invisible to the rendering projection; map it in SERVICE_PAGE (after making it renderable) or name it in SERVICE_WALK_EXEMPTIONS with its documentation owner.`)
    }
    if (rendered && exempt) problems.push(`ctx.${key} is rendered by the projection but still listed in SERVICE_WALK_EXEMPTIONS; remove the stale exemption.`)
  }
  for (const key of Object.keys(maps.serviceWalkExemptions)) {
    if (!input.declaredKeys.has(key)) problems.push(`SERVICE_WALK_EXEMPTIONS names 'ctx.${key}' but no Context merge declares it; remove the stale exemption.`)
  }
  // The event mirror of the service backstop: the projection walks only files
  // reachable from host-face package exports, so a client-face or unreachable
  // Events merge would otherwise vanish without a trace.
  for (const [name, rel] of input.declaredEvents) {
    const rendered = input.renderedEventNames.has(name)
    const exempt = Object.hasOwn(maps.eventWalkExemptions, name)
    if (!rendered && !exempt) {
      problems.push(`event '${name}' (${rel}) is declared in an Events merge but invisible to the rendering projection; make it renderable (mapped via EVENT_SCOPE_PAGE) or name it in EVENT_WALK_EXEMPTIONS with its documentation owner.`)
    }
    if (rendered && exempt) problems.push(`event '${name}' is rendered by the projection but still listed in EVENT_WALK_EXEMPTIONS; remove the stale exemption.`)
  }
  for (const name of Object.keys(maps.eventWalkExemptions)) {
    if (!input.declaredEvents.has(name)) problems.push(`EVENT_WALK_EXEMPTIONS names '${name}' but no Events merge declares it; remove the stale exemption.`)
  }
  // Self-check the scan itself: everything the projection renders is declared
  // in a Context/Events merge the scan must also reach, so a rendered key or
  // event the scan cannot see means the SCAN regressed (glob, prefilter, or
  // block walk) — a partial blind spot that exemption staleness alone would
  // never appear.
  for (const key of input.renderedKeys.keys()) {
    if (!input.declaredKeys.has(key)) problems.push(`ctx.${key} is rendered by the projection but the independent scan finds no Context merge declaring it; the scan has a blind spot (glob, prefilter, or module-block walk) — fix the scan, not the maps.`)
  }
  for (const name of input.renderedEventNames) {
    if (!input.declaredEvents.has(name)) problems.push(`event '${name}' is rendered by the projection but the independent scan finds no Events merge declaring it; the scan has a blind spot (glob, prefilter, or module-block walk) — fix the scan, not the maps.`)
  }
  return problems
}

/**
 * Compute every generated artifact: the inherited-tier page, the model-facing
 * runtime API module, plus, per mapped subsystems page, the pair's two updated
 * documents with the injected region. Fail-loud partition checks live here: an
 * unmapped service/event scope, a mapping whose page file does not exist, a
 * curated entry whose key/scope the projection no longer discovers, a declared
 * Context key or Events member the projection cannot see without a named walk
 * exemption, and a mapped page missing its markers are all aggregated errors.
 * @returns `[repo-relative path, exact content]` for every generated artifact.
 */
export function computeOutputs(): [string, string][] {
  const { projector, model } = projectCordisCatalog(root, CORDIS_CATALOG_POLICY)
  const services = [...model.services]
  const events = [...model.events]

  const declaredKeys = new Map<string, string>()
  const declaredEvents = new Map<string, string>()
  for (const { rel, sf, body } of contextMergeFiles(root, ['packages/*/*/src/**/*.ts', 'packages/*/*/src/**/*.tsx'])) {
    for (const key of contextKeyMap(body, sf).keys()) {
      if (!declaredKeys.has(key)) declaredKeys.set(key, rel)
    }
    for (const name of eventNameList(body, sf)) {
      if (!declaredEvents.has(name)) declaredEvents.set(name, rel)
    }
  }
  const problems = walkPartitionProblems({
    renderedKeys: new Map(services.map(s => [s.key, s.source])),
    renderedScopes: new Set(events.map(e => e.scope)),
    renderedEventNames: new Set(events.map(e => e.name)),
    declaredKeys,
    declaredEvents,
  }, {
    servicePage: SERVICE_PAGE,
    serviceWalkExemptions: SERVICE_WALK_EXEMPTIONS,
    eventScopePage: EVENT_SCOPE_PAGE,
    eventWalkExemptions: EVENT_WALK_EXEMPTIONS,
  })
  if (problems.length > 0) throw new Error(`gen-cordis-catalog: ${problems.length} partition violation(s):\n${problems.map(p => `  ${p}`).join('\n')}`)

  const pages = [...new Set([...Object.values(SERVICE_PAGE), ...Object.values(EVENT_SCOPE_PAGE)])].sort()
  const outputs: [string, string][] = [
    [OUT_INHERITED, renderInheritedPage(CORDIS_CATALOG_POLICY)],
    [OUT_RUNTIME_API, projector.renderRuntimeApi(model)],
  ]
  for (const page of pages) {
    const region = renderPageRegion(
      page,
      services.filter(s => SERVICE_PAGE[s.key] === page),
      events.filter(e => EVENT_SCOPE_PAGE[e.scope] === page),
      CORDIS_CATALOG_POLICY,
    )
    for (const side of [page, page.replace(/\.md$/, '.zh.md')]) {
      const rel = `${SUBSYSTEMS_DIR}/${side}`
      const localizedRegion = localizePageRegion(region, rel)
      let current: string
      try {
        current = readFileSync(resolve(root, rel), 'utf8')
      } catch {
        // Both pair sides must exist before a region can be injected; the
        // pairing gate owns pair completeness, this generator names the miss.
        problems.push(`${rel}: mapped subsystems page does not exist.`)
        continue
      }
      try {
        outputs.push([rel, spliceRegion(current, localizedRegion)])
      } catch (error) {
        problems.push(`${rel}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }
  if (problems.length > 0) throw new Error(`gen-cordis-catalog: ${problems.length} page violation(s):\n${problems.map(p => `  ${p}`).join('\n')}`)
  return outputs
}

/** CLI entry: default regenerates every artifact, `--check` fails if any is
 * stale. Guarded behind an entry-point check so importing this module for
 * tests neither regenerates the committed files nor calls process.exit.
 * @returns nothing; writes files or reports freshness through the process.
 */
export function main(): void {
  const outputs: [string, string][] = [
    ...computeOutputs(),
    ...renderCordisCoreApiPages(),
  ]
  if (process.argv.includes('--check')) {
    const stale: string[] = []
    for (const [out, content] of outputs) {
      let committed: string | null = null
      try {
        committed = readFileSync(resolve(root, out), 'utf8')
      } catch {
        // Only ENOENT (not yet generated) is expected; a present-but-unreadable
        // file is not a state this repo produces. Either way the remedy is the
        // same — regenerate — so treat a read failure as "stale".
        committed = null
      }
      if (committed !== content) stale.push(out)
    }
    if (stale.length === 0) {
      console.log(`gen-cordis-catalog: ${outputs.length} generated file(s)/region(s) are up to date.`)
      process.exit(0)
    }
    console.error(`gen-cordis-catalog: stale — ${stale.join(', ')}. Run \`pnpm run gen-cordis-catalog\` and commit the result.`)
    process.exit(1)
  }

  let changedPages = 0
  for (const [out, content] of outputs) {
    const destination = resolve(root, out)
    if (existsSync(destination) && readFileSync(destination, 'utf8') === content) continue
    mkdirSync(dirname(destination), { recursive: true })
    writeFileSync(destination, content)
    changedPages++
  }
  console.log(`gen-cordis-catalog: ${outputs.length} artifact(s) computed, ${changedPages} written.`)
}

// Run only when invoked as a script, not when imported by a test.
if (process.argv[1] && import.meta.filename === resolve(process.argv[1])) {
  main()
}
