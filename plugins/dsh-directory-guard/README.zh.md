# @deepseek-ai/dsh-directory-guard

[English](README.md) | 中文

一个树外 dsh 插件 bundle，在 dsh 实例**内部**强制执行按用户的目录权限，是网关操作系统层（systemd）强制的 philosophy-native 对应层。见平台设计文档 §7 与 §14。

文件补丁和 Office 工具在检查或改动文件前，按文件系统提供方选定的规范路径校验权限。Workspace 文件 RPC 通过 Host 的 `workspace-files/authorize` 事件使用同一份 grants。监听器在读取元数据或内容前检查 canonical provider 路径，路径不属于任何 grant 时返回 `FS_PERMISSION_DENIED`，并在插件卸载时与工具监听器一起移除。这条读取路径独立于模型工具受到保护，不新增第二份授权存储。

请在仓库内开发该私有插件。npm 锁将必需的 Host 同伴依赖指向本地工作区包。部署后由 Host 在运行时提供相应服务。 两个目录选择器均为直接依赖。Gateway 运行时仍为可选同伴依赖。

## 功能

- 在审批前和最终工具守卫处检查已知工具路径。结构化文件工具在访问文件前复核实际解析出的目标。
- 通过 `cordis.patch.yml` 重述普通用户的 `permission` 预设表并**移除 `danger-full-access`**。网关管理的管理员会在其后追加 `cordis.admin.patch.yml`，恢复随产品交付的 Full access 预设。
- 停用 `directory-picker-auto` 并挂上 browse 的 Host/客户端组合，使公网域名上的浏览器得到应用内「选择工作区目录」对话框，而不是宿主桌面上的系统选文件夹框。

## 强制规则

授权是 `{ path, mode: 'ro' | 'rw' }` 条目，也可以带 `label`（browse 根列表的显示名）。强制只读 `path` 与 `mode`，忽略其余字段。普通用户的主目录恒为 `rw`；网关管理的管理员得到一条文件系统根目录的 `rw` 授权。对每个带已知路径参数的工具调用：

本地文件系统与授权加载器使用宿主文件系统返回的规范路径拼写。路径匹配最具体的授权。目录视图省略解析后未获授权的条目。

| 工具 | 路径参数 | 操作 |
|---|---|---|
| `read`、`read_image` | `file_path` | 读 |
| `write`、`edit` | `file_path` | 写 |
| `str_replace_editor` | `path` | `view` = 读；`create`/`str_replace`/`insert` = 写 |
| `grep`、`glob` | `path`（缺省为会话 cwd；pattern 与 include 过滤仍交给搜索引擎） | 读 |
| `lsp` | `file_path`，以及作为工作区被索引的会话 cwd | 读 |
| `present` | 每个 `files[].path` | 读 |
| `office_render`、`office_convert`、`office_recalculate` | 解析后的输入路径 | 读 |
| `apply_patch` | 解析后的源及目标路径 | 写 |
| 其他任意工具 | `file_path` | 读 |

- **写**目标不在任何 `rw` 授权内 → 拒绝。
- **读**目标在所有授权之外 → 拒绝。
- 相对路径使用会话工作目录（`ctx.workingDirectory`；无 agent 的调用使用进程 cwd）。每个路径按 `ctx.fs.processPath(await ctx.fs.resolve(path, { cwd }))` 分类，即文件系统后端实际打开的 canonical 目标，因此符号链接与 `..` 的处理顺序与后端完全一致。后端无法解析的路径一律拒绝。

## 边界（诚实声明）

转发任务可读取已授权文件，用 `send_thread_message` 按签名地址回信，收到回报后还可调用 `wait_threads`。通信插件可以将原始标题解析为签名追问地址。只读咨询分支只能调用回信工具。

同一用户的两个对话之间，修改任务须带有 Gateway 签名。`write`、`edit` 和 `str_replace_editor` 的实际写入路径必须在目标对话工作目录内，并命中读写授权。即使相邻目录也可写，本次任务也不能修改它。未签名任务、普通回信和续聊授权都不授予写权限。执行命令、检索历史和委派工作需要用户直接在目标对话下达指令。

本门覆盖上述**结构化路径 fs 工具**。它有意**不**解析 `bash`（任意 `cd`/命令）与 workspace/host API 面（`workspace.create`、`host.listDirectory`）。这些由以下层兜底：

- dsh 的 `ctx.sandbox` 层，以及
- **Linux 生产环境每实例的 systemd 挂载命名空间**约束（权威的读+写边界）。

macOS 开发环境（无 systemd）下，本插件是普通用户的主要目录强制层。管理员的根目录授权与 Full access 选择会有意开放 Gateway 进程账户能够访问的所有路径。

## 授权交接

网关在每次启动前把按角色解析的用户授权写入实例的 `$DSH_HOME/directory-grants.json`。插件在加载时读取一次 `$DSH_DIRECTORY_GRANTS`（或 `$DSH_HOME/directory-grants.json`）；任何授权或角色变更都会由网关重启实例，因此存活进程始终反映当前授权。

## 上游耦合（同步策略）

所有 dsh 内部导入（`Context`、`ToolExecution`、`PreToolDecision`、`ctx.fs`、`ctx.workingDirectory`）集中在单个文件 [`src/dsh-adapter.ts`](src/dsh-adapter.ts)。上游重命名只触及这一个文件。`src/grants.ts` 与 `src/guard.ts` 无 dsh 依赖；`guard.ts` 以函数形式接收路径解析，其单元测试传入 `dsh-fs-local` 后端的解析。

## 挂载方式

此私有插件仅支持在完整仓库中构建。[生产构建脚本](../../scripts/build-production.ts)先生成 Harness 类型声明，再编译插件。插件目录的 `package-lock.json` 缺少两个目录选择器包和部分对等依赖，因此不支持单独运行 `npm ci`。Gateway 测试另用只转译的配置。

- **开发（源码工作区）：** 使包可解析（链接进 profile / 工作区 `node_modules`），然后带补丁启动：`pnpm dsh web --patch plugins/dsh-directory-guard/cordis.patch.yml`。
- **生产（钉死版本的 npm dsh）：** `dsh plugin --profile <name> add <本包>`，安装进 profile 并激活其 `dsh.bundle` 补丁。

不启动即可检查组合树：普通用户的 `cordis.patch.yml` 应显示 `directory-guard` 行及不含 `danger-full-access` 的 `permission` 表；继续追加 `cordis.admin.patch.yml` 后，该预设应恢复，同时保留 guard 与 browse 行。

## 测试

`npm test` 运行 `grants` 与 `guard` 套件，外加钉住模型可见拒绝文案的快照（`guard.snapshot.spec.ts`）。`npm run typecheck` 对照构建出的 dsh 声明验证 dsh 类型接线。

## 待验证项（手动，需要模型/API key）

挂载本插件启动真实实例，端到端驱动一次被拒工具调用（agent 尝试写授权外路径 → 门返回拒绝结果）。与网关的双用户 e2e 属同一手动验收桶。
