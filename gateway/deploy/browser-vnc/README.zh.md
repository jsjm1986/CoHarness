# CoHarness VNC 浏览器运行时（`Xvfb + openbox + x11vnc`）

[English](README.md) | 中文

每个托管 VNC 身份使用独立虚拟桌面。同一根会话内的授权成员可以共同观看。VNC 仅支持人工控制。需要限制网址或开发者工具时请使用 Chromium Lite。

## 构建镜像

```sh
docker build -t coharness-browser-xvfb:latest gateway/deploy/browser-vnc
```

设置 `HGW_BROWSER_VNC_DOCKER_IMAGE=coharness-browser-xvfb:latest`（默认自动探测 `coharness-browser-xvfb:poc` 或配置的镜像标签）。

## 安装 Camoucat C++ 防关联内核

从 [daijro/camoucat Releases](https://github.com/daijro/camoucat/releases) 下载匹配架构的发行包并解压至 `~/.cache/coharness-browsers/`：

- Linux x64 / Windows Docker：`camoucat-<ver>-lin.x86_64.zip`
- Linux ARM64 / Apple Silicon Docker：`camoucat-<ver>-lin.arm64.zip`

可通过 `HGW_BROWSER_CAMOUCAT_DOCKER_DIR`（容器挂载目录）或 `HGW_BROWSER_CAMOUCAT_PATH`（原生路径）显式覆盖路径。

<a id="native-linux-without-docker"></a>
## 原生 Linux 无 Docker 部署

```sh
sudo apt-get install -y xvfb x11vnc openbox xdotool libgl1-mesa-dri libegl1 fonts-wqy-zenhei
```

机器级共享桌面（`native_headed`）不可用。在 Linux 上，若 Gateway 能从自己的 `PATH` 找到并执行 `Xvfb`、`openbox` 和 `x11vnc`，则自动选择 `xvfb_native`。如果缺少任一程序或没有执行权限，自动选择模式会在 Docker 镜像就绪时改用该镜像。

原生桌面测试需要安装工作区和网关依赖，并以普通用户身份运行启用沙箱的 Chrome 或 Chromium。将 `HGW_TEST_DATABASE_URL` 指向名称以 `_test` 结尾的临时 PostgreSQL 数据库。在 `gateway/` 中按实际浏览器路径运行 `HGW_TEST_XVFB_CHROME_PATH=/usr/bin/chromium npx vitest run tests/browser-profiles-postgres.spec.ts -t 'private Linux Xvfb'`。测试启动两个 Xvfb 桌面，使用侧栏 noVNC 客户端发送输入，通过本机回环页面验证共同观看、成员移除、交接和不同身份的隔离。
