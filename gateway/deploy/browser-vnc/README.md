# CoHarness VNC Browser Runtime (`Xvfb + openbox + x11vnc`)

English | [中文](README.zh.md)

Each managed VNC identity gets a private virtual display. Members of one authorized root session can watch it together. VNC supports human control only. Use Chromium Lite when site or developer tools restrictions apply.

## Build the image

```sh
docker build -t coharness-browser-xvfb:latest gateway/deploy/browser-vnc
```

Set `HGW_BROWSER_VNC_DOCKER_IMAGE=coharness-browser-xvfb:latest` (default auto-detects `coharness-browser-xvfb:poc` or the configured tag).

## Install Camoucat C++ anti-detect binary

Download the matching architecture release from [daijro/camoucat Releases](https://github.com/daijro/camoucat/releases) into `~/.cache/coharness-browsers/`:

- Linux x64 / Windows Docker: `camoucat-<ver>-lin.x86_64.zip`
- Linux ARM64 / Apple Silicon Docker: `camoucat-<ver>-lin.arm64.zip`

Override paths explicitly with `HGW_BROWSER_CAMOUCAT_DOCKER_DIR` (container mount) or `HGW_BROWSER_CAMOUCAT_PATH` (native).

## Native Linux without Docker

```sh
sudo apt-get install -y xvfb x11vnc openbox xdotool libgl1-mesa-dri libegl1 fonts-wqy-zenhei
```

The shared machine desktop (`native_headed`) is unavailable. On Linux, Gateway automatically selects `xvfb_native` when it can run `Xvfb`, `openbox` and `x11vnc` from its `PATH`. If any program is missing or lacks execute permission, automatic selection falls back to a ready Docker image when available.

For the native desktop test, install the workspace and Gateway dependencies and run as a non-root user with sandboxed Chrome or Chromium. Set `HGW_TEST_DATABASE_URL` to a disposable PostgreSQL database ending in `_test`. From `gateway/`, run `HGW_TEST_XVFB_CHROME_PATH=/usr/bin/chromium npx vitest run tests/browser-profiles-postgres.spec.ts -t 'private Linux Xvfb'` with your browser path. The test starts two Xvfb displays, sends input through the sidebar noVNC client, and checks shared viewing, membership removal, handoff and independent identities on loopback pages.
