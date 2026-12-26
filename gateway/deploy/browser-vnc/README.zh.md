# CoHarness VNC 浏览器运行时（`Xvfb + openbox + x11vnc`）

[English](README.md) | 中文

供受管浏览器身份在 macOS 与 Windows 节点（以及可选的 Linux 节点）使用的隔离虚拟桌面容器基础镜像，用于运行 L2（`chromium_headed_vnc`）与 L3（`camoucat_vnc`、`fingerprint_chromium_vnc`）零 CDP 原生有头浏览器，既不弹出宿主机桌面窗口也不抢占系统焦点。

## 构建镜像

```sh
docker build -t coharness-browser-xvfb:latest gateway/deploy/browser-vnc
```

设置 `HGW_BROWSER_VNC_DOCKER_IMAGE=coharness-browser-xvfb:latest`（默认自动探测 `coharness-browser-xvfb:poc` 或配置的镜像标签）。

## 安装 Camoucat C++ 防关联内核

从 [daijro/camoucat Releases](https://github.com/daijro/camoucat/releases) 下载匹配架构的发行包并解压至 `~/.cache/coharness-browsers/`：

- Linux x64 / Windows Docker：`camoucat-<ver>-lin.x86_64.zip`
- Linux ARM64 / Apple Silicon Docker：`camoucat-<ver>-lin.arm64.zip`
- 原生 macOS ARM64 / Windows x64（`HGW_BROWSER_VNC_BACKEND=native_headed`）：对应 `mac.arm64` / `win.x86_64` 压缩包。

可通过 `HGW_BROWSER_CAMOUCAT_DOCKER_DIR`（容器挂载目录）或 `HGW_BROWSER_CAMOUCAT_PATH`（原生路径）显式覆盖路径。

## 原生 Linux（`ubuntu`）无 Docker 部署

```sh
sudo apt-get install -y xvfb x11vnc openbox xdotool libgl1-mesa-dri libegl1 fonts-wqy-zenhei
```

Linux 节点安装 `Xvfb` 与 `x11vnc` 后，Gateway 会自动选择 `xvfb_native` 后端。
