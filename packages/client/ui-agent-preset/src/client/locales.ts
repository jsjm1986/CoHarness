/** Locale bundles for the agent-preset settings row, hero chip, header label, and management section. */

import { guideEn, guideZh, type PresetGuideKey } from './guide-locales.ts'

/** Locale keys these surfaces render. */
export type AgentPresetSettingsKey =
  | PresetGuideKey
  | 'title' | 'description' | 'managedByProject' | 'managedByAccount' | 'managedByOrganization' | 'managedByDeployment' | 'loading' | 'error' | 'userTrust' | 'seatHint' | 'headerHint'
  | 'switchRefused'
  | 'nav' | 'sectionIntro' | 'projectFilesystem' | 'builtIn' | 'setDefault' | 'view'
  | 'presetStandardName' | 'presetStandardDescription'
  | 'presetPtcName' | 'presetPtcDescription'
  | 'presetMinimalName' | 'presetMinimalDescription'
  | 'presetCordisName' | 'presetCordisDescription'
  | 'presetExternalPluginName' | 'presetExternalPluginDescription'
  | 'duplicate' | 'duplicateUnavailable' | 'delete' | 'presetId' | 'presetIdPlaceholder' | 'copyOf'
  | 'displayName' | 'displayNamePlaceholder'
  | 'inUse' | 'noDescription' | 'builtInGroup' | 'customGroup'
  | 'brokenBadge' | 'brokenNoCopy'
  | 'brokenYaml' | 'brokenMissing' | 'brokenUnreadable'
  | 'composition' | 'copyYaml' | 'copiedYaml' | 'downloadYaml' | 'saveToDocuments' | 'cancel' | 'close' | 'retry'
  | 'copyTitle' | 'copyIntro' | 'create' | 'creating' | 'creatorDraft'
  | 'createPlugin' | 'createPluginDescription' | 'createPluginChecking' | 'createPluginUnavailable' | 'createPluginMissing'
  | 'pluginFromChat' | 'pluginDraftPrompt' | 'pluginDraftFailed' | 'pluginDraftUnavailable'
  | 'openLocation' | 'showLocation' | 'revealedPathLabel'
  | 'idRequired' | 'idInvalid' | 'idTaken'
  | 'deleteTitle' | 'deleteDescription' | 'deleteConfirm' | 'deleting'
  | 'showPicker' | 'showPickerBeta' | 'showPickerDescription' | 'retrySeat'
   | 'readOnly' | 'readOnlyProject' | 'readOnlyAccount' | 'readOnlyOrganization' | 'readOnlyDeployment'

/** English copy. */
export const en: Record<AgentPresetSettingsKey, string> = {
  ...guideEn,
  title: 'Agent preset',
  description: 'Applies to sessions you start from now on. Running sessions keep the preset they began with.',
  managedByProject: 'The project owner or an organization administrator manages the default for new project sessions.',
  managedByAccount: 'This account manages the default Agent preset.',
  managedByOrganization: 'An organization administrator manages the default Agent preset.',
  managedByDeployment: 'This deployment manages the default Agent preset.',
  loading: 'Loading presets…',
  error: 'Could not load agent presets.',
  userTrust: 'Custom',
  seatHint: 'Agent preset for the session you are about to start',
  retrySeat: 'Retry loading Agent presets',
  headerHint: 'The agent preset this session runs, fixed when it started',
  switchRefused: 'Could not switch to {name}: {reason}',
  nav: 'Agent presets',
  sectionIntro:
    'A preset is the plugin composition one session\'s agent runs — its tools, prompt, and capabilities. '
    + 'Duplicate an existing one and make it yours, or let the agent draft one for you in Creator mode.',
  projectFilesystem: 'Project folders and server files are managed in the admin console.',
  builtIn: 'Built-in',
  setDefault: 'Set as default',
  view: 'View',
  presetStandardName: 'Standard mode',
  presetStandardDescription:
    'Full coding agent with file editing, shell, file and web search, skills, planning, goals, subagents, and workflows.',
  presetPtcName: 'PTC mode',
  presetPtcDescription:
    'Combine this preset’s tools in one TypeScript program with the PTC SDK. Workflow and session history tools are unavailable by default.',
  presetMinimalName: 'Minimal mode',
  presetMinimalDescription:
    'Single-tool coding agent with the platform-selected persistent shell.',
  presetCordisName: 'Creator mode',
  presetCordisDescription:
    'Create custom agent presets, inspect the runtime and install persistent plugins. Session history tools are unavailable by default.',
  presetExternalPluginName: 'External service mode',
  presetExternalPluginDescription:
    'Develop external-service plugins that run in this runtime and expose an interactive entry through a temporary or operator-managed tunnel, so outside visitors or systems can trigger plugin capabilities.',
  duplicate: 'Duplicate',
  duplicateUnavailable: 'This deployment has no writable preset directory',
  delete: 'Delete',
  presetId: 'Identifier',
  presetIdPlaceholder: 'my-agent',
  displayName: 'Name',
  displayNamePlaceholder: 'Shown in the picker; defaults to the identifier',
  inUse: 'In use',
  builtInGroup: 'Built-in',
  customGroup: 'Custom',
  noDescription: 'No description.',
  brokenBadge: 'Failed to load',
  brokenYaml: 'The preset file is not valid YAML.',
  brokenMissing: 'The preset file agent.cordis.yml is missing. Restore it to use this preset. The directory still holds the preset ID.',
  brokenUnreadable: 'Could not read the preset file agent.cordis.yml.',
  brokenNoCopy: 'A preset that failed to load cannot be duplicated',
  copyOf: 'Copied from',
  composition: 'Composition (agent.cordis.yml)',
  copyYaml: 'Copy YAML',
  copiedYaml: 'Copied',
  downloadYaml: 'Download .yml',
  saveToDocuments: 'Save to My Documents',
  cancel: 'Cancel',
  close: 'Close',
  retry: 'Retry',
  copyTitle: 'Duplicate preset',
  copyIntro:
    'The whole preset is copied on this machine. The identifier becomes its directory name and cannot '
    + 'be changed later; everything else is edited in the preset\'s own files.',
  create: 'Create',
  creating: 'Creating…',
  creatorDraft: 'Draft a custom preset with Creator mode',
  createPlugin: 'Let the agent create a plugin',
  pluginFromChat: 'Create plugin from chat',
  pluginDraftPrompt: 'In a new folder, draft a reusable plugin for the workflow verified in this chat. Include a usage example. Omit secrets and personal paths. Do not install, publish or rerun the task.',
  pluginDraftUnavailable: 'Creator mode unavailable',
  pluginDraftFailed: 'Could not prepare draft. Retry',
  createPluginDescription: 'Enter Creator mode and make your own DSH plugin',
  createPluginChecking: 'Checking whether Creator mode is available',
  createPluginUnavailable: 'Temporarily unavailable. Reopen this menu to retry',
  createPluginMissing: 'Creator mode is not included in this configuration',
  openLocation: 'Open folder',
  showLocation: 'Show location',
  revealedPathLabel: 'Preset files:',
  idRequired: 'Give the preset an identifier.',
  idInvalid: 'Use lowercase letters, digits, and hyphens, starting with a letter or digit.',
  idTaken: 'A preset with this identifier already exists.',
  deleteTitle: 'Delete this preset?',
  deleteDescription:
    'The preset directory is deleted. Sessions already running on it keep working; new sessions cannot select it.',
  deleteConfirm: 'Delete',
  deleting: 'Deleting…',
  showPicker: 'Allow switching Agent modes',
  showPickerBeta: 'Beta',
  showPickerDescription:
    'When enabled, new sessions can choose Standard, PTC, Creator, Minimal, External service, and custom modes. '
    + 'When disabled, all new sessions use the default mode (Standard by default; configurable). '
    + 'Only affects new sessions.',
  readOnly: 'The settings document is read-only in this deployment.',
  readOnlyProject:
    'Agent mode settings are managed by the project owner or an organization administrator.',
  readOnlyAccount: 'These Agent mode settings belong to the current account.',
  readOnlyOrganization: 'Agent mode settings are managed by an organization administrator.',
  readOnlyDeployment: 'These Agent mode settings are managed by the deployment administrator.',
}

/** Simplified Chinese copy. */
export const zh: Record<AgentPresetSettingsKey, string> = {
  ...guideZh,
  title: 'Agent 预设',
  description: '对此后新建的会话生效。运行中的会话保持它开始时的预设。',
  managedByProject: '项目 owner 或组织管理员管理项目中新会话使用的默认预设。',
  managedByAccount: '此账户负责管理默认 Agent 预设。',
  managedByOrganization: '组织管理员负责管理默认 Agent 预设。',
  managedByDeployment: '此部署负责管理默认 Agent 预设。',
  loading: '正在加载预设…',
  error: '无法加载 Agent 预设。',
  userTrust: '自定义',
  seatHint: '即将开始的这个会话所用的 Agent 预设',
  retrySeat: '重新加载 Agent 预设',
  headerHint: '本会话运行的 Agent 预设，开始时即固定',
  switchRefused: '无法切换到「{name}」：{reason}',
  nav: 'Agent 预设',
  sectionIntro: '预设即一个会话的 Agent 所运行的插件组装 —— 它的工具、提示词与能力。复制一份既有预设改成自己的，或用「创造模式」让 Agent 帮你创建。',
  projectFilesystem: '项目目录和服务器文件由管理端负责。',
  builtIn: '内置',
  setDefault: '设为默认',
  view: '查看',
  presetStandardName: '标准模式',
  presetStandardDescription: '功能完整的编码 Agent，支持文件编辑、Shell、文件与网页检索、Skills、计划、目标、子智能体和工作流。',
  presetPtcName: 'PTC 模式',
  presetPtcDescription: '通过 PTC SDK 将本预设提供的工具组合成多步 TypeScript 程序。默认不提供 workflow 和会话历史查询工具。',
  presetMinimalName: '极简模式',
  presetMinimalDescription: '仅提供平台持久 shell 的单工具编码 Agent。',
  presetCordisName: '创造模式',
  presetCordisDescription: '支持创建自定义 Agent 预设、只读运行时检查和持久插件安装。默认不提供会话历史查询工具。',
  presetExternalPluginName: '对外服务开发模式',
  presetExternalPluginDescription: '开发在本机 harness runtime 中运行的对外服务插件：通过临时或运维托管隧道暴露交互入口，让外部访问者或系统触发插件能力。',
  duplicate: '复制',
  duplicateUnavailable: '此部署未配置可写的预设目录',
  delete: '删除',
  presetId: '标识符',
  presetIdPlaceholder: 'my-agent',
  displayName: '名称',
  displayNamePlaceholder: '选择器中显示的名字，缺省用标识符',
  inUse: '当前使用',
  builtInGroup: '内置',
  customGroup: '自定义',
  noDescription: '暂无描述。',
  brokenBadge: '加载失败',
  brokenYaml: '预设文件的 YAML 格式有误。',
  brokenMissing: '缺少预设文件 agent.cordis.yml。目录仍占用此预设 ID，请恢复该文件。',
  brokenUnreadable: '无法读取预设文件 agent.cordis.yml。',
  brokenNoCopy: '预设加载失败，不能复制',
  copyOf: '复制自',
  composition: '组装（agent.cordis.yml）',
  copyYaml: '复制 YAML',
  copiedYaml: '已复制',
  downloadYaml: '下载 .yml',
  saveToDocuments: '保存到我的文档',
  cancel: '取消',
  close: '关闭',
  retry: '重试',
  copyTitle: '复制预设',
  copyIntro: '整个预设会在本机复制一份。标识符将成为目录名，事后无法更改；其余内容之后直接在预设自己的文件里编辑。',
  create: '创建',
  creating: '正在创建…',
  creatorDraft: '用「创造模式」创作自定义预设',
  createPlugin: '让 Agent 创建插件',
  pluginFromChat: '从对话创建插件',
  pluginDraftPrompt: '请在新目录里把这条对话跑通的流程写成可复用的插件草稿，附上使用示例。去掉密钥和个人路径，先不安装、发布或重跑原任务。',
  pluginDraftUnavailable: '当前无法使用创造模式',
  pluginDraftFailed: '草稿准备失败，点击重试',
  createPluginDescription: '进入创造模式，制作属于你的 DSH 插件',
  createPluginChecking: '正在确认创造模式是否可用',
  createPluginUnavailable: '暂时不可用，请重新打开菜单重试',
  createPluginMissing: '当前配置未提供创造模式',
  openLocation: '打开目录',
  showLocation: '查看路径',
  revealedPathLabel: '预设文件：',
  idRequired: '请填写标识符。',
  idInvalid: '只能使用小写字母、数字与连字符，且以字母或数字开头。',
  idTaken: '该标识符已被占用。',
  deleteTitle: '删除该预设？',
  deleteDescription: '预设目录将被删除。已在其上运行的会话不受影响；新会话将无法再选择它。',
  deleteConfirm: '删除',
  deleting: '正在删除…',
  showPicker: '允许切换 Agent 模式',
  showPickerBeta: 'Beta',
  showPickerDescription:
    '开启后，新会话可选择标准、PTC、创造、极简、对外服务开发及自定义模式；'
    + '关闭后统一使用默认模式（默认为标准模式，可自定义）。仅影响新会话。',
  readOnly: '当前部署的设置文档为只读。',
  readOnlyProject: 'Agent 模式设置由项目 owner 或组织管理员管理。',
  readOnlyAccount: '此 Agent 模式设置属于当前账户。',
  readOnlyOrganization: 'Agent 模式设置由组织管理员管理。',
  readOnlyDeployment: '此 Agent 模式设置由部署管理员管理。',
}

/** Shared browser-safe preset display resolution. */
export {
  presetDisplayText,
} from '@deepseek-ai/dsh-agent-preset-registry/display'
export type {
  PresetDisplaySource,
  PresetDisplayText,
} from '@deepseek-ai/dsh-agent-preset-registry/display'
