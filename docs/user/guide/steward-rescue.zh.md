# 在每台电脑运行独立维护服务

[English](steward-rescue.md) | 中文

## 概述

独立救援服务让可信运维人员在不依赖主 Gateway、其 PostgreSQL 数据库和模型代理的情况下使用电脑上的终端与编码 Agent。每台电脑拥有自己的服务和本地历史。主应用可以展示入口，但不负责救援操作者的认证，也不控制该服务。请在主应用之外保存每台电脑的直接 HTTPS 地址。

## 目录

- [准备隔离安装](#prepare-an-isolated-installation)
- [生成服务文件](#generate-service-files)
- [配置独立访问](#configure-independent-access)
- [发布发现入口](#advertise-the-entry)
- [验证与运维](#verify-and-operate)

<a id="prepare-an-isolated-installation"></a>

## 准备隔离安装

使用完整、已构建的运行库，依赖与前端产物均保存在其独立的版本化安装目录内。将它放在普通源码、发布及状态目录之外。不要使用 `current` 别名，也不要把依赖链接回普通安装。部署预检会解析真实路径并拒绝外部符号链接。必须包含[运行库闭包](../../../python/sdk-runtime/package.json)：仅部署 CLI 的生产依赖可能漏掉必要的 peer 运行库。

选择具备所需文件系统权限的非 root 维护账号，并以该账号生成文件。在 POSIX 系统上，状态目录必须仅属主可访问；在 Windows 上，写入文件前先配置仅属主可访问的 ACL。不要复制主系统的凭据或会话目录。独立凭据需要独立发放与撤销。

<a id="generate-service-files"></a>

## 生成服务文件

创建由运维人员持有的 JSON 文档。此 macOS 示例使用占位路径与保留的示例主机名；请替换所有部署值：

```json
{
  "nodeKey": "maintenance-node",
  "platform": "darwin",
  "installationRoot": "/Users/operator/rescue-releases/pinned-version",
  "managedRoots": ["/Users/operator/harness-releases", "/Users/operator/.harness-gateway", "/Users/operator/.dsh", "/Users/operator/harness-source"],
  "stateRoot": "/Users/operator/rescue-state",
  "nodeBinary": "/opt/homebrew/bin/node",
  "operatorHome": "/Users/operator",
  "serviceUser": "operator",
  "toolPath": "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
  "publicUrl": "https://rescue-node.example.test/",
  "port": 19099
}
```

`managedRoots` 必须包含此服务不得依赖的每个普通安装及状态根目录。`nodeKey` 是本地服务名，不是主系统的计算节点 UUID。其他主机选择 `linux` 或 `win32`，并使用对应平台的绝对路径。Windows 还需要 `windowsSystemRoot`。

Windows 拒绝 SYSTEM 身份。`windowsLogonType` 默认为 `Password`；选择 `S4U` 可使用 `LeastPrivilege` 进行无密码本地批处理登录。S4U 不携带 Windows 网络凭据，因此不得依赖需要认证的网络共享或 Windows 集成身份验证。

在已安装开发依赖的检出目录中，先在目标电脑验证，再显式写入文件：

```sh
pnpm --dir gateway exec tsx --tsconfig tsconfig.run.json scripts/steward-rescue.ts /absolute/rescue.json
pnpm --dir gateway exec tsx --tsconfig tsconfig.run.json scripts/steward-rescue.ts /absolute/rescue.json --write
```

第一条命令不创建状态。第二条命令在 `<stateRoot>/service` 下创建私有目录及全新文件；服务目录已存在会报错，不代表允许覆盖部署。失败后应检查部分生成的产物。两条命令均不安装、启动、停止或重启服务。

生成的方案选择 `dsh --profile web` 和[救援覆盖配置](../../../apps/cli/config/examples/steward-rescue/cordis.patch.yml)，默认使用回环监听、显式可信地址与清理后的环境。Harness 数据保存在 `<stateRoot>/home`，启动目录是 `<stateRoot>/work`，因此不会加载普通项目的 `.env`。覆盖配置禁用配置热重载、客户端热重载、在线插件管理和会话上传。模型设置与凭据仍可在该独立 Harness home 中配置。

<a id="configure-independent-access"></a>

## 配置独立访问

每台电脑的救援服务独立保存密钥并直连上游。请勿使用主 Gateway 的模型代理。维护源码时可把 Harness 检出目录添加为工作区。工作区外的文件遵循 Agent 审批规则。交互终端使用维护账号的操作系统权限。

登录这台电脑的 HTTPS 救援页，打开**设置 → 模型 → 添加提供方**。填写提供方 ID、API 地址、协议和密钥。使用 HTTPS 地址，本机回环地址也可使用 HTTP。点击**获取可用模型**，勾选后点击**添加所选**，也可以手动填写模型 ID。展开每个模型的容量设置，按上游实际支持情况配置上下文窗口、最大输出、图片输入和思考等级。点击**创建提供方**，在新对话中选择模型。提供方 ID 会自动加上 `rescue-` 前缀。可在此页编辑或删除提供方，更换地址或协议时需要重新输入密钥。新安装不预选提供方。未配置模型时仍可使用终端。

由主机管理员审查并注册生成的 launchd daemon、systemd unit 或两个 Windows 计划任务。POSIX 监督器在进程退出后重启服务。在 Windows 上，把 `<serviceName>.xml` 以准确的 `serviceName` 注册到任务计划程序根目录，再以同一维护账号注册 `<serviceName>-watchdog.xml`。该账号需要启动后端任务的权限。停止启动任务会请求其 Web 进程关闭。看门狗每分钟请求启动后端，正常退出后也能恢复。运行中的后端忽略重复启动。HTTPS 代理和隧道需要各自的监督。安装和升级服务是独立运维操作。

配置独立运作的 HTTPS 代理或隧道，直达生成的回环监听端口。保留外部 `Host`，转发 WebSocket 升级，在 HTTPS 链路为 Cookie 添加 `Secure`，并保持后端端口私有；参见[公开部署](public-deployments.zh.md)。每台电脑使用不同的源，不要在同一源下分配多个路径前缀。TLS、DNS、隧道凭据和路由启用均由运维人员提供。

`publicUrl` 接受 HTTPS 的 IP 加端口，不要求域名。可选 `fallbackUrl` 指定不同源的 HTTPS 隧道入口；两个地址都会显式加入可信列表。保持默认回环监听并使用独立 HTTPS 代理或隧道，或者将 `listenHost` 设为本机一个具体网卡 IP，并提供 `tls: { "certFile": "/absolute/rescue-chain.pem", "keyFile": "/absolute/rescue-key.pem" }`。通配监听和非回环明文监听会被拒绝。原生 TLS 文件必须独立于普通受管目录；预检检查文件可读性，以及不超过 64 KiB 的私有密钥权限。接收连接的 TLS 监听器验证 PEM 配对；运维人员验证证书覆盖地址且浏览器信任。原生 TLS 在激活时加载证书；证书续期不得重启维护进程时，应使用独立 TLS 终止层。

维护账号打开 `<stateRoot>/logs` 下的日志。更换曾由 root 写日志的服务时，先将旧日志归入私有存储，再让维护账号拥有可写的私有日志文件，然后启动新服务。原生启动 URL 是管理员凭据，用于交换浏览器 Cookie。保留主 Gateway 故障时仍可用的运维渠道，以便在首次登录、Cookie 到期或启用另一来源时获取当前 URL。主系统成员资格变化不会撤销独立认证。令牌只用于维护登录，禁止写入发现配置或提供给普通项目成员。

<a id="advertise-the-entry"></a>

## 发布发现入口

可在主 Gateway 上将 `HGW_STEWARD_RESCUE_URLS` 设置为 JSON 对象，把其计算节点 UUID 映射到 HTTPS 根地址字符串，或 `{ "publicUrl": "https://192.0.2.10:19099/", "fallbackUrl": "https://node.rescue.example.test/" }` 条目。每个主地址与备用地址的源必须唯一；凭据、查询串、片段和路径前缀均会被拒绝。只有已获准进入的管理员维护项目会在账号上下文中得到 `rescueUrl`。现有 `/?environments=1` 页面复用该授权展示直连与备用链接，不启动或切换受管 Runtime；普通成员不会收到这两个地址。

在主 Gateway 设置 `HGW_STEWARD_RESCUE_CONSOLE_URL`，取承载救援台的节点主要救援 HTTPS 地址下的 `/console/`。升级时将原有的 `consoleUrl` 从节点映射中移到这个独立配置项，确保回退时旧版本仍能读取映射。拥有该节点维护项目访问权限的管理员可在「选择工作环境」中打开独立救援台。主 Gateway 故障时，使用收藏的直达地址和独立救援登录。

使用 `node gateway/scripts/render-rescue-console.mjs INVENTORY.json NEW_DIRECTORY` 生成静态救援台。只允许受信任的运维人员维护清单，清单本身不公开。`machines` 数组中每台电脑填写名称 `name`、HTTPS 根地址 `url`、部署目录 `directory` 和线路 `routes`。每条线路填写唯一的 `id`、标题 `title`、地址 `address` 以及 SSH 参数数组 `standard` 和 `mac`。只填可公开的连接信息，禁止写入密码、私钥或令牌。使用 Mac 主机别名时填入独立核验的 SHA256 指纹 `fingerprint`，可用 `macKnownHosts` 指向 `~/.ssh/` 下的主机记录。仅对外提供 `index.html`，在服务器应用 `manifest.json` 中的策略，并保留这两个文件供回退。部署目录变更后重新生成，开启主机密钥校验实测复制的命令。

现有空间选择器将已配置的目标标为独立入口，在新标签页打开，不准备或切换受管 Runtime。未配置的节点保留受管维护入口。此发现设置不授予救援访问权限，也不根据主节点心跳断言救援服务可用。已有受管历史留在原运行时；独立服务拥有另一套本地历史。

以[三台电脑示例](../../../apps/cli/config/examples/steward-rescue/fleet.example.json)作为统一部署清单。替换其中的保留示例地址、UUID、账号和路径。将 `release` 设为已审查发布的标识，并为每个目标平台构建该版本的产物；该标签不证明安装版本或健康状态。每个节点包含名称、主系统的 `nodeId` 和使用上述字段的 `deployment` 文档。只生成离线方案时可省略全部节点 UUID；部分填写或重复 UUID 会被拒绝。

```sh
pnpm --dir gateway exec tsx --tsconfig tsconfig.run.json scripts/steward-rescue.ts ../apps/cli/config/examples/steward-rescue/fleet.example.json --fleet /absolute/maintenance.html
```

该命令为各目标平台生成方案，并独占创建不含凭据、无脚本的 HTML 备用目录，不进行目标机预检、服务安装或网络启用。每个节点方案都包含相同的 `maintenance.html`；请在主应用之外保存本地副本。`gatewayDiscovery` 从同一组节点记录生成主系统地址映射；只发布已经通过节点验收的条目。现有环境页仍是日常入口，保存的目录仅作故障备用，不是另一套工作台或控制服务。

<a id="verify-and-operate"></a>

## 验证与运维

更改现有维护入口前，应在隔离测试部署中验证：主 Gateway 与数据库不可用时，独立 URL 仍能认证，用户终端能够打开及关闭，直连模型请求能够完成，本地会话历史在受控重启测试服务后仍可恢复。不要为了演练此检查停止生产组件。

普通发布与插件变更不得替换固定的救援安装及其服务配置。救援服务只能通过显式的节点专属维护操作升级。运维人员批准交接前，保留旧的受管维护 Runtime。主机断电、操作系统故障、网络故障与上游模型故障仍需要另外的恢复安排；任何本地服务都无法修复已断电的电脑。
