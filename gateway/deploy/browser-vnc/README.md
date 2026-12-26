# CoHarness VNC Browser Runtime (`Xvfb + openbox + x11vnc`)

English | [中文](README.zh.md)

Isolated virtual-display container base image used by Managed Browser Profiles on macOS and Windows nodes (and optional on Linux) to run L2 (`chromium_headed_vnc`) and L3 (`camoucat_vnc`, `fingerprint_chromium_vnc`) zero-CDP headed browsers without opening desktop windows or stealing OS focus.

## Build the image

```sh
docker build -t coharness-browser-xvfb:latest gateway/deploy/browser-vnc
```

Set `HGW_BROWSER_VNC_DOCKER_IMAGE=coharness-browser-xvfb:latest` (default auto-detects `coharness-browser-xvfb:poc` or the configured tag).

## Install Camoucat C++ anti-detect binary

Download the matching architecture release from [daijro/camoucat Releases](https://github.com/daijro/camoucat/releases) into `~/.cache/coharness-browsers/`:

- Linux x64 / Windows Docker: `camoucat-<ver>-lin.x86_64.zip`
- Linux ARM64 / Apple Silicon Docker: `camoucat-<ver>-lin.arm64.zip`
- Native macOS ARM64 / Windows x64 (`HGW_BROWSER_VNC_BACKEND=native_headed`): matching `mac.arm64` / `win.x86_64` archive.

Override paths explicitly with `HGW_BROWSER_CAMOUCAT_DOCKER_DIR` (container mount) or `HGW_BROWSER_CAMOUCAT_PATH` (native).

## Native Linux (`ubuntu`) without Docker

```sh
sudo apt-get install -y xvfb x11vnc openbox xdotool libgl1-mesa-dri libegl1 fonts-wqy-zenhei
```

Gateway auto-selects `xvfb_native` on Linux when `Xvfb` and `x11vnc` are installed.
