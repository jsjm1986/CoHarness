# 对外服务插件模板

这是一个运行在 Harness Runtime 内的小型对外服务插件骨架。插件只监听本机私有 `127.0.0.1` 端口，再通过隧道把这一个端口发布成外部入口；它不会也不应该暴露 Harness 自己的 Web 界面、工作台或管理接口。

外部访问者或系统访问公网 URL 时，请求只会到达本插件的 HTTP 路由。交付真实业务插件前，请把示例 `/api/echo` 替换为经过确认的业务动作，并按需增加访问认证。

## 默认方式：临时隧道（Quick Tunnel）

临时隧道适合没有自有域名、没有运维隧道、只希望快速试用的普通用户。

特点：

- 不需要自有域名、Cloudflare 账号、Tunnel Token 或其他凭据。
- 默认配置不填写 `publicUrl` 和 `port` 即可自动创建 `https://<random>.trycloudflare.com`。
- 插件自动绑定本机随机 `127.0.0.1` 端口，并启动本机已安装的 `cloudflared` 子进程。

### 安装 cloudflared

- Windows（PowerShell）：`winget install Cloudflare.cloudflared`
- macOS（终端）：`brew install cloudflared`
- Linux：从 Cloudflare 官方发布页下载对应架构的二进制，放到 `PATH` 中的目录（例如 `/usr/local/bin`）并赋予可执行权限。

如果 `cloudflared` 不在 `PATH` 中，可以设置环境变量 `DSH_CLOUDFLARED` 为可执行文件绝对路径，或在插件 `config` 中设置 `cloudflaredPath`。插件只探测已经安装的 `cloudflared`，不会在启动时下载二进制。

### 查看当前公网地址

临时地址每次启动都会随机生成。可通过以下方式查看当前值：

1. 插件状态文件：`$DSH_HOME/external-plugins/<id>.json`；未设置 `DSH_HOME` 时通常位于用户目录下的 `.dsh/external-plugins/<id>.json`。
2. Runtime 日志中的 `public URL` 行。
3. 本机回环接口 `/api/health` 返回的 `publicUrl` 字段。

状态文件还包含当前 loopback `port`、最近错误和更新时间。禁用或卸载插件时，该文件会被移除。

### 生命周期与限制

- 临时 URL 不是固定域名；插件重载、重启或隧道子进程重启后通常会更换。
- 禁用或卸载插件后，HTTP 服务器和隧道子进程会关闭，旧临时 URL 会停止可用。
- Cloudflare 可能对临时隧道返回 `429` 限流；此时不要循环重试，应稍后重试，或改用 SSH 转发、其他隧道服务或命名隧道。
- 如果当前网络无法访问 Cloudflare 边缘节点，临时隧道即使启动也可能无法稳定访问。

## 进阶方式：自有域名 / 运维托管命名隧道

团队部署或需要固定域名时，推荐使用运维托管的 Named Tunnel：

1. 在插件 `config` 中配置固定 `port`，例如 `43111`。
2. 在插件 `config` 中配置 `publicUrl`，例如 `https://ext.example.com`。
3. 由运维在 `cloudflared` ingress 中把该域名或路径转发到 `http://127.0.0.1:<port>`。
4. 确保该 ingress 规则位于 catch-all 规则之前。

这种模式下插件只绑定固定 loopback 端口，不启动 `cloudflared` 子进程，也不读取、保存或接触任何隧道凭据。隧道凭据和 DNS 完全由运维侧管理。

## 验证与安全提醒

先在运行插件的机器上验证回环接口，再验证公网入口：

```bash
curl -i http://127.0.0.1:<port>/api/health
curl -i https://<public-host>/api/health
```

`/api/health` 应返回 `ok: true` 以及当前 `publicUrl`。如果回环失败，先检查插件是否启用和端口是否被占用；如果回环成功而公网失败，再检查隧道、DNS、ingress 或网络出口。

交付前务必：

- 用真实业务动作替换示例 `/api/echo`。
- 删除不再需要的诊断或测试路由。
- 为匿名公网入口增加 bearer token、一次性码或用户批准的认证方式。
- 对所有外部输入做类型、长度和取值边界校验。
