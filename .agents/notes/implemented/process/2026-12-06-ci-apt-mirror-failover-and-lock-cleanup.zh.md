# Agent Note: Ubuntu APT 官方 HTTP 源、Azure HTTPS 回退镜像与孤儿锁清理

Status: implemented

[English](2026-12-06-ci-apt-mirror-failover-and-lock-cleanup.md) | 中文

## 问题

GitHub 托管 Ubuntu CI 任务（`ubuntu-24.04` 与 `ubuntu-latest`）在 `node 24 / benchmarks`、`node 24 / coverage`（CJK 字体安装）、`web verification`（`playwright install --with-deps`）及 `sandbox-proof / landlock`（`musl-tools`）中同时出现大面积 `Ign: https://archive.ubuntu.com/ubuntu ... InRelease` 零字节超时。两个缺陷相互叠加：

1. [scripts/prepare-ci-apt.mjs](../../../../scripts/prepare-ci-apt.mjs) 将镜像源强制改写为 `https://archive.ubuntu.com/ubuntu/` 与 `https://security.ubuntu.com/ubuntu/`，并从 `/etc/apt/apt-mirrors.txt` 移除 `azure.archive.ubuntu.com`。Canonical 并未在 `archive.ubuntu.com` 与 `security.ubuntu.com` 上提供可靠 TLS 服务（APT 通过 `Signed-By` GPG 密钥校验所有索引与 `.deb` 包签名），导致 runner 在不可达的 443 端口上卡死且无备用镜像。
2. `.github/workflows/ci.yml` 中 6 处重试安装循环以非 root 身份运行 `timeout -k 30 240` 包裹内部调用 `sudo apt-get` 的命令。第 1 次超时时非 root `timeout` 无法向 root `apt-get` 子进程发送信号，遗留的孤儿 `apt-get` 持续占用 `/var/lib/apt/lists/lock`，导致第 2、3 次重试立即以 `Could not get lock /var/lib/apt/lists/lock` 失败。

## 决策

更新 [scripts/prepare-ci-apt.mjs](../../../../scripts/prepare-ci-apt.mjs)，将 `archive.ubuntu.com` 与 `security.ubuntu.com` 保持为官方 HTTP（保留 `Signed-By` GPG 校验，并继续将支持可靠 TLS 的 `ports.ubuntu.com` 升级为 HTTPS），同时将 `apt-mirrors.txt` 幂等改写为去重回退列表：`http://archive.ubuntu.com/ubuntu/` 为 `priority:1`，`https://azure.archive.ubuntu.com/ubuntu/` 为 `priority:2`。

在 `.github/workflows/ci.yml` 全部 6 处重试 APT 安装循环的 `sudo dpkg --configure -a` 之前，加入孤儿 root `apt-get` 清理（`sudo pkill -TERM -x apt-get`、`sleep 2`、`sudo pkill -KILL -x apt-get`），并在 [scripts/prepare-ci-apt-workflow.spec.ts](../../../../scripts/prepare-ci-apt-workflow.spec.ts) 中强制校验该顺序。

## 考虑过的替代方案

仅延长 `https://archive.ubuntu.com/ubuntu/` 的超时或增加重试次数被否决，因为 `archive.ubuntu.com` 的 443 端口直接丢包而非单纯偏慢。

仅保留 `azure.archive.ubuntu.com` 而不保留 `archive.ubuntu.com` 被否决，因为 Azure 镜像卡顿正是 [2026-10-08-hosted-ubuntu-apt-provisioning.zh.md](2026-10-08-hosted-ubuntu-apt-provisioning.zh.md) 的背景；将两者组合在 20 秒 `98-dsh-ci-network` 超时策略下，可在两套独立基础设施间实现确定性回退。

## 影响

托管 Ubuntu APT 安装不再因 Canonical 443 端口不可达而挂死，在 `archive.ubuntu.com` 退化时可在 20 秒内自动回退至 Azure HTTPS 镜像，且重试前始终释放遗留的 root `apt-get` 锁。
