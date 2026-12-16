/** Dedicated verification machine administration. */
export const zh = {
  title: '验证机', description: '只在专用机器上运行批准的项目检查。验证机不加入 SSH 目标或计算节点列表。',
  section: '专用机器', create: '登记验证机', empty: '尚未登记验证机', loading: '正在读取验证机…', refresh: '刷新',
  inactive: '当前节点未加载验证插件。可先登记机器。管理员设置 HGW_VERIFICATION_HOSTS=on 并重启网关和项目运行时后，方可启用。',
  notice: '请使用独立的验证环境和不含生产凭据的仓库。限制验证机访问敏感网络，文件写入限制无法替代网络隔离。',
  name: '名称', host: '专用 SSH 别名', node: 'Node 可执行文件', helper: '辅助程序路径', helperHash: '辅助程序 SHA-256',
  workspace: '基线仓库目录', tasks: '验证任务', task: '任务名', args: '命令和参数', argvHint: '用 JSON 数组逐项填写，例如 ["npm","test"]。请勿填写密钥。',
  accounts: '获准的项目和账号', project: '项目 ID', user: '账号 ID', addTask: '添加任务', addPair: '添加授权', drop: '移除本行',
  status: '状态', enabled: '已启用', disabled: '已停用', actions: '操作', edit: '编辑', save: '保存并停用', cancel: '取消',
  enable: '启用', disable: '停用', remove: '删除', confirm: '确认', invalid: '请检查命令数组、项目 ID 和账号 ID。',
  setup: '将下方身份标识写入验证机上由 root 管理的 /etc/coharness/verification-id 文件，再启用机器。用户每次都要确认变更清单、目录和完整命令。',
  confirmation: '此操作立即生效。停用、编辑或删除会撤销当前授权。', changed: '已更新验证机配置。', failed: '无法更新验证机，请检查地址、权限和配置。',
}
export const en: Record<keyof typeof zh, string> = {
  title: 'Verification hosts', description: 'Run approved checks only on dedicated machines. They stay separate from ordinary SSH targets and compute nodes.',
  section: 'Dedicated machines', create: 'Register host', empty: 'No verification hosts yet', loading: 'Loading verification hosts…', refresh: 'Refresh',
  inactive: 'The verification plugin is off on this node. Register machines now. Set HGW_VERIFICATION_HOSTS=on and restart the gateway and project runtimes before enabling them.',
  notice: 'Use an isolated machine and a repository without production credentials. Restrict access to sensitive networks separately from filesystem writes.',
  name: 'Name', host: 'Dedicated SSH alias', node: 'Node executable', helper: 'Helper path', helperHash: 'Helper SHA-256',
  workspace: 'Base repository', tasks: 'Verification tasks', task: 'Task name', args: 'Command and arguments', argvHint: 'Enter a JSON array such as ["npm","test"]. Omit secrets.',
  accounts: 'Authorized projects and accounts', project: 'Project ID', user: 'Account ID', addTask: 'Add task', addPair: 'Add grant', drop: 'Remove row',
  status: 'Status', enabled: 'Enabled', disabled: 'Disabled', actions: 'Actions', edit: 'Edit', save: 'Save disabled', cancel: 'Cancel',
  enable: 'Enable', disable: 'Disable', remove: 'Delete', confirm: 'Confirm', invalid: 'Check the command arrays, project IDs and account IDs.',
  setup: 'Write the identifier below to the root-owned file /etc/coharness/verification-id on the dedicated machine before enabling it. Operators confirm the change list, directory and full command for each run.',
  confirmation: 'Changes take effect immediately. Disabling, editing or deleting a host revokes active grants.', changed: 'Verification host updated.', failed: 'Check the host address, access and configuration.',
}
