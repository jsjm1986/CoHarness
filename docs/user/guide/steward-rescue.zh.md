# 在每台电脑运行独立维护服务

[English](steward-rescue.md) | 中文

## 概述

日常运维和故障救援共用每台电脑上常驻的一个独立 Runtime。平时从主站打开，收藏该电脑的 HTTPS 直连地址，另行保管救援凭据。即使 Gateway、PostgreSQL 和普通 Runtime 全部停止，也可以直接访问、独立登录，在原对话中继续处理。历史、工具和终端都在这台电脑上。智能体回复需要独立可用的模型连接。

遇到故障时，保留已经打开的对话标签页。新开的主站页面若显示**打开救援中心**，点击即可。主站完全打不开时，使用事先收藏的救援中心地址。如果连目录也打不开，打开保存在本机的 `maintenance.html`。选择**原来的电脑**，默认入口不可用时点**备用入口**。核对地址，输入这台电脑的救援密钥，再从侧栏打开原来的运维对话。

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
  "managementUrl": "https://gateway.example.test/",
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

可选的 `managementUrl` 让输入框的「独立运维」提供在线操作。请填主站不含凭据的 HTTPS 根地址，主机名须与两个救援地址都不同。运维服务启动无需访问这个地址。点击「将在线诊断添加到输入框」，按提示登录主站。Gateway 会复核这台电脑上的权限并记录审计。核对草稿中的时间、统计和首个异常 Runtime 编号后再发送。「打开主站管理」沿用原有管理员登录和审批。

<a id="configure-independent-access"></a>

## 配置独立访问

每台电脑的救援服务独立保存密钥并直连上游。请勿使用主 Gateway 的模型代理。维护源码时可把 Harness 检出目录添加为工作区。工作区外的文件遵循 Agent 审批规则。交互终端使用维护账号的操作系统权限。

登录这台电脑的 HTTPS 救援页，打开**设置 → 模型 → 添加提供方**。填写提供方 ID、API 地址、协议和密钥。使用 HTTPS 地址，本机回环地址也可使用 HTTP。点击**获取可用模型**，勾选后点击**添加所选**，也可以手动填写模型 ID。展开每个模型的容量设置，按上游实际支持情况配置上下文窗口、最大输出、图片输入和思考等级。点击**创建提供方**，在新对话中选择模型。提供方 ID 会自动加上 `rescue-` 前缀。可在此页编辑或删除提供方，更换地址或协议时需要重新输入密钥。新安装不预选提供方。未配置模型时仍可使用终端。

由主机管理员审查并注册生成的 launchd daemon、systemd unit 或两个 Windows 计划任务。POSIX 监督器在进程退出后重启服务。在 Windows 上，把 `<serviceName>.xml` 以准确的 `serviceName` 注册到任务计划程序根目录，再以同一维护账号注册 `<serviceName>-watchdog.xml`。该账号需要启动后端任务的权限。停止启动任务会请求其 Web 进程关闭。看门狗每分钟请求启动后端，正常退出后也能恢复。运行中的后端忽略重复启动。HTTPS 代理和隧道需要各自的监督。安装和升级服务是独立运维操作。

配置独立运作的 HTTPS 代理或隧道，直达生成的回环监听端口。保留外部 `Host`，转发 WebSocket 升级，在 HTTPS 链路为 Cookie 添加 `Secure`，并保持后端端口私有；参见[公开部署](public-deployments.zh.md)。每台电脑使用不同的源，不要在同一源下分配多个路径前缀。TLS、DNS、隧道凭据和路由启用均由运维人员提供。

`publicUrl` 接受 HTTPS 的 IP 加端口，不要求域名。可选 `fallbackUrl` 指定不同源的 HTTPS 隧道入口；两个地址都会显式加入可信列表。保持默认回环监听并使用独立 HTTPS 代理或隧道，或者将 `listenHost` 设为本机一个具体网卡 IP，并提供 `tls: { "certFile": "/absolute/rescue-chain.pem", "keyFile": "/absolute/rescue-key.pem" }`。通配监听和非回环明文监听会被拒绝。原生 TLS 文件必须独立于普通受管目录；预检检查文件可读性，以及不超过 64 KiB 的私有密钥权限。接收连接的 TLS 监听器验证 PEM 配对；运维人员验证证书覆盖地址且浏览器信任。原生 TLS 在激活时加载证书；证书续期不得重启维护进程时，应使用独立 TLS 终止层。

独立服务首次启动时在 `<stateRoot>/home/rescue.key` 生成随机密钥。将密钥存入主站离线时也能打开的运维凭据库。只在已核对地址的电脑 HTTPS 登录页输入密钥，目录页不收取密钥。每个地址单独签发浏览器 Cookie。重启服务会保留密钥和对话。撤销主站授权后这把密钥仍然有效。要轮换密钥，先停止独立服务，把旧密钥移到私有存储，重启后再安全分发新密钥。

**可选的在线管理。** 将 `managementUrl` 设为实际打开管理端的 HTTPS 根地址。在 [Gateway 入口配置](#advertise-the-entry)中将这台电脑的 UUID 对应到救援主地址。核对该电脑 Gateway 的 `HGW_PRINCIPAL_KEY_DIR`（默认 `<Gateway stateRoot>/principal-keys`）中的 `principal-public.pem`。只复制这份公钥到独立服务的 `<stateRoot>/home/rescue-admin.pub`，使用仅文件所有者可写的普通文件。服务每次请求都重新检查。移走这份公钥即可停用在线密钥管理。独立登录始终可用。

启用后，这台电脑信任该 Gateway 为同时持有电脑使用权和在线运维授权的管理员批准密钥操作。在「管理端 → 维护空间 → 救援凭据」核对电脑名称，输入主站密码即可查看或重新生成密钥。重新生成还需单独确认。将新密钥与下载的离线目录分开保管，再用新浏览器逐个验证入口。要收回已知密钥，即便已撤销在线权限，也需要重新生成。

原生启动地址和 `<stateRoot>/logs` 日志须保密。更换曾由 root 写日志的服务时，先将旧日志归入私有存储，并让维护账号拥有可写的私有日志文件，再启动新服务。

<a id="advertise-the-entry"></a>

## 发布发现入口

在主站设置 `HGW_STEWARD=on`，并在 `HGW_STEWARD_RESCUE_URLS` 里把每台电脑的 UUID 映射到 HTTPS 根地址，或一对主备地址，例如 `{ "publicUrl": "https://192.0.2.10:19099/", "fallbackUrl": "https://node.rescue.example.test/" }`。各地址的来源必须唯一，不能包含凭据、查询参数、片段或路径前缀。只有同时具有该电脑使用权和运维授权的活跃管理员，才能在「选择工作环境」（`/?environments=1`）看到入口。

可选的 `HGW_STEWARD_RESCUE_CONSOLE_URL` 指向已配置的某个主救援地址下的 `/console/`。将此项放在节点映射之外便于回退。获准的运维人员可同时收藏这份静态电脑目录和各台电脑的直连地址。

使用 `node gateway/scripts/render-rescue-console.mjs INVENTORY.json NEW_DIRECTORY` 生成静态救援台。只允许受信任的运维人员维护清单，清单本身不公开。`machines` 数组中每台电脑填写名称 `name`、HTTPS 根地址 `url`、部署目录 `directory` 和线路 `routes`。每条线路填写唯一的 `id`、标题 `title`、地址 `address` 以及 SSH 参数数组 `standard` 和 `mac`。只填可公开的连接信息，禁止写入密码、私钥或令牌。使用 Mac 主机别名时填入独立核验的 SHA256 指纹 `fingerprint`，可用 `macKnownHosts` 指向 `~/.ssh/` 下的主机记录。仅对外提供 `index.html`，在服务器应用 `manifest.json` 中的策略，并保留这两个文件供回退。部署目录变更后重新生成，开启主机密钥校验实测复制的命令。

空间选择器在新标签页打开独立服务。未配置的电脑不显示运维入口。有入口只表示已配置，既不授予登录权，也不代表服务在线。主站故障时仍要能取得直连地址和登录方法。

以[三台电脑示例](../../../apps/cli/config/examples/steward-rescue/fleet.example.json)作为统一部署清单。替换其中的保留示例地址、UUID、账号和路径。将 `release` 设为已审查发布的标识，并为每个目标平台构建该版本的产物；该标签不证明安装版本或健康状态。每个节点包含名称、主系统的 `nodeId` 和使用上述字段的 `deployment` 文档。只生成离线方案时可省略全部节点 UUID；部分填写或重复 UUID 会被拒绝。

```sh
pnpm --dir gateway exec tsx --tsconfig tsconfig.run.json scripts/steward-rescue.ts ../apps/cli/config/examples/steward-rescue/fleet.example.json --fleet /absolute/maintenance.html
```

该命令为各目标平台生成方案，并独占创建不含凭据、无脚本的 HTML 备用目录，不进行目标机预检、服务安装或网络启用。每个节点方案都包含相同的 `maintenance.html`；请在主应用之外保存本地副本。`gatewayDiscovery` 从同一组节点记录生成主系统地址映射；只发布已经通过节点验收的条目。现有环境页仍是日常入口，保存的目录仅作故障备用，不是另一套工作台或控制服务。

用同一份清单在新目录生成两个静态页面。救援中心使用独立的 HTTPS 源。能打开目录的人都能看到电脑名称和默认地址，发布前请核对。清单、命令输出和含备用地址的离线副本只供运维人员保管。

```sh
pnpm --dir gateway exec tsx --tsconfig tsconfig.run.json scripts/steward-rescue.ts /absolute/fleet.json --portal https://recovery.example.test/ /absolute/new-pages
```

分别用 `caddy run --config FILE --adapter caddyfile` 启动[救援目录](../../../gateway/deploy/rescue.Caddyfile)和[主站代理](../../../gateway/deploy/gateway-edge.Caddyfile)两个独立服务。各自将 `HGW_RESCUE_PAGES` 设为本地目录。目录服务只需复制 `index.html`，主站代理只需复制 `unavailable.html`。用 `HGW_PORTAL_PORT` 和 `HGW_EDGE_PORT` 分别指定回环端口。主站代理的 `HGW_PORT` 指向本机 Gateway 端口。两条 HTTPS 隧道分别连接对应的回环端口，在 Gateway 外独立托管。

代理连不上 Gateway 时，新打开的 HTML 页面显示 503 故障提示。点击救援链接才会打开新标签页。API 请求、Gateway 自身返回的响应和已打开的对话沿用原有行为。救援目录仅在打开页面或点击**重新检查**时向各默认入口发出不带 Cookie 的 `GET /rescue/status`，结果只表示当前浏览器能否连通入口。

让 `fallbackUrl` 通过独立管理的网络访问同一个 Runtime，例如运维专用 VPN。同一条隧道下的两个域名仍会一起失效。离线保管备用地址、证书信任信息和连接步骤。

<a id="verify-and-operate"></a>

## 验证与运维

切换前，在隔离部署中从主站入口开始一条运维对话。停掉测试 Gateway、数据库和所有普通 Runtime。用全新浏览器确认直连地址要求救援凭据，登录后打开原对话，检查模型回复是否沿用前文，并验证终端。只重启独立服务，再次核对两轮记录。

停掉测试主站代理、救援目录和首选救援线路。换一个网络，用全新浏览器打开已保存的备用链接，核对能否在同一条对话继续处理。另一台电脑有自己的历史记录。

旧受管 Runtime 由运维人员安排交接后停用。旧对话保留在原存储，不自动导入。独立安装应与普通发布和插件变更隔离。主机断电、操作系统故障、网络中断和模型不可用仍需单独准备恢复方案。
