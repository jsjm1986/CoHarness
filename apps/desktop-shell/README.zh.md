# CoHarness 桌面壳

[English](README.md) | 中文

面向自托管 CoHarness 网关的 Electron 瘦客户端。壳在顶层加载托管的 Web UI，
因此服务端发版即可更新产品界面，无需客户端发版——与 `apps/android-shell`
同一模式。

## 多服务器模型

首次启动时，桌面壳会提示输入服务器地址，将地址规范化后探测 `/.well-known/coharness`。每次探测从发起请求到收到响应头并读完身份信息共用 8 秒。首次探测超时后，启动器会显示网络警告，服务器列表保持不变。

验证失败时，包括旧版网关缺少身份端点的情况，可点击**仍然添加**确认地址。启动器会再探测一次。如果仍然失败，新条目会使用主机名作为标签。无论探测结果如何，窗口和导航守卫始终生效。

等待期间仍可编辑地址。任何编辑都会清除旧警告并使之前的确认选项失效，即使改回原地址也一样。待本次请求结束后，点击**添加**可重新验证当前地址。如果上次请求已保存服务器，该服务器会显示在列表中，启动器会保留新输入，也不会自动打开旧地址。

每台服务器都有按 origin 哈希命名的独立 `persist:` 分区，不同部署的 Cookie 和存储相互隔离。一个进程可以同时打开多台服务器，每台服务器也可以打开多个窗口。窗口标题包含实例名（`[实例名] 文档标题`），方便区分不同组织。

同源 `window.open` 在同一分区内打开为壳窗口（多 Runtime 流程依赖它）；
跨源导航一律离开壳、转入系统浏览器。每次下载只打开一个系统保存对话框。点击完成通知会定位到最终文件，包括用户选定的新文件名和目录。preload 桥只转发输入事件——不向所连接的服务器暴露任何文件系统或
shell 能力，因此恶意或被入侵的部署也无法超出浏览器标签页的能力范围。

## 开发

本包有意**排除在 pnpm workspace 之外**（`pnpm-workspace.yaml` 中的
`!apps/desktop-shell`）：它与 monorepo 不共享任何代码，把
electron/electron-builder 闭包——install 脚本、发布年龄审查、其钉死的
传递工具链——并入 workspace 锁文件会拖累每一次安装。此处使用普通 npm。
一个锐利边角：根 package.json 的 `workspaces` glob 覆盖 `apps/*`，在该目录内直接运行 npm 会向上游走并把 monorepo 当作项目根。请始终在仓库根目录用 `--prefix apps/desktop-shell` 形式调用 npm。

```sh
npm ci --prefix apps/desktop-shell
npm run typecheck --prefix apps/desktop-shell
npm test --prefix apps/desktop-shell
npm run dev --prefix apps/desktop-shell
npm run dist:mac --prefix apps/desktop-shell
```

类型检查先编译桌面壳，再通过 `tsconfig.tests.json` 单独检查测试套件，不输出测试文件。发布工作流在运行桌面壳测试前执行这两项检查。

进行端到端验证时，用 `npm run dev --prefix apps/desktop-shell` 启动壳，输入网关地址（本地
`pnpm --dir gateway dev` 实例或生产部署均可）并登录。开发逃生开关
`DSH_DESKTOP_SHELL_ALLOW_UNPROBED=1` 可跳过身份探测，用于早于 well-known
端点的网关——打包产物绝不可携带它。

## 发布

用附注标签 `desktop-v<version>` 打在 master 上，`<version>` 与
`package.json` 的 `version` 一致；`.github/workflows/desktop-shell-release.yml`
校验标签、运行壳测试，在原生 runner 上构建 macOS（arm64 + x64 zip）、
Windows（x64 + ARM64 NSIS）、Linux（x64 + ARM64 AppImage），并通过
sha256 校验把产物挂到草稿 release。

签名为机会式：配置 `DESKTOP_CSC_LINK` / `DESKTOP_CSC_KEY_PASSWORD`
（以及 Apple API key 公证密钥）后 electron-builder 自动签名；未配置时产物
未签名，release 说明中携带 Gatekeeper/SmartScreen 绕过指引。

## 图标

在仓库根目录运行 `npm run icons --prefix apps/desktop-shell`，将 `shell/firefly.svg` 渲染为 `build/icon.png` 和 `build/icon.ico`。在 macOS 上，`iconutil` 还会生成 `build/icon.icns`。图案变更后，在 macOS 上重新生成这三个文件，并与 SVG 一起提交。
