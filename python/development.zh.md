# Python 贡献者工作流

[English](development.md) | 中文

根据所需的贡献者成果选择工作流：构建运行时产物、验证 SDK、从源码运行或构建分发包。包行为分别见 [SDK 参考](sdk/README.zh.md) 和[运行时载体参考](sdk-runtime/README.zh.md)。

## 构建运行时产物

可执行文件构建器在暂存目录中按仓库锁文件安装运行时的生产依赖。复用已有工作区制作发行包时，请先运行 `pnpm run clean`，再编译所选提交。增量构建可能在 `lib/` 中留下会被打进可执行文件的过期 JavaScript。请从仓库根目录构建平台可执行文件。

```sh
pnpm install
pnpm exec tsx scripts/build-exe-for-python-sdk.ts
```

所需 `lib/` 产物已存在时使用 `--skip-build`；如需选择平台，请使用 `--targets=node24-linux-x64,node24-linux-arm64,node24-macos-arm64,node24-macos-x64,node24-win-x64`。每个目标都应在其原生架构上构建。产物写入 `dist-exe/`，脚本会将所选载体同步到 `python/sdk-runtime/`。Windows 会生成 `.exe` 与 `-rg.exe`；macOS 构建还会同步 `node-pty` 所需的配套 spawn 辅助程序。Intel macOS 构建需要 Apple 命令行工具来处理可执行文件副本的 Mach-O 文件头并验证最终签名。下载的 Node 二进制文件保持不变。

## 验证 SDK

请将虚拟环境放在 `python/` 之外，安装测试组，然后运行 Python 测试套件：

```sh
export UV_PROJECT_ENVIRONMENT="$PWD/tmp/py-sdk-venv"
uv sync --project python/sdk --group test
uv run --project python/sdk pytest
```

`python/sdk/tests/test_bundled_runtime.py` 会运行可用的内置载体；某个载体的产物尚未构建时，会跳过该载体。仓库级测试政策见 [测试](../docs/testing.zh.md)。

有匹配的引擎包可用时，LibreOffice Kit 的 CI 会在 macOS、Windows 与 Linux 上通过已安装的 Node API 与 CLI 检查 Office 的可见内容。Harness 通过 installed-wheel smoke 验证重定位后的 Office sidecar。每轮验收都将共用的用户技能目录（`DSH_AGENTS_HOME`）设为独立的空目录。在 macOS 上，如果卷支持写时复制，重定位会创建独立的写时复制文件。Python 测试会拒绝纯白、全透明、镜像翻转与无文字的输出。

将 `DSH_OFFICE_TEST_ARTIFACTS` 设为一个新目录，即可保留 installed-wheel smoke 的 Office 输入、PNG、manifest 与失败诊断。CI 在成功与失败时都会上传这些文件；临时运行时文件除外。

Windows 上的打包运行时测试会在关闭运行时后清理工作目录。若 Shell 或 Office 进程仍占用目录，清理会在 30 秒内重试。持续占用会使测试失败。清理重试不会重跑场景或更新快照。

该套件面向的是伪造的运行时对端。`scripts/smoke-python-runtime.py` 面向打包运行时。`python-runtime` CI 任务在拉取请求上通过可复用的 `build-exe-for-python-sdk` 工作流构建 Linux x64 与 Windows x64；发布验证保留全部五个原生目标。每个选定目标把匹配的 SDK wheel 包与运行时 wheel 包安装进新的 Python 3.10 虚拟环境，在 checkout 外清除 `PYTHONPATH` 与 `DSH_RUNTIME_MODE` 后运行，证明两个模块及可执行文件都来自这些 distribution，然后运行选定的冒烟场景。要运行全部免密检查，请在仓库外用该虚拟环境的 Python 执行 `scripts/smoke-python-runtime.py` 的绝对路径，并传入 `--installed-wheel --scenario all`。指定 `sdk-mcp` 等场景时只运行所选内容。本地可以用源码 SDK 选择一个已构建的可执行文件和场景。

```sh
uv run --project python/sdk python scripts/smoke-python-runtime.py \
  --scenario sdk-minimal --exe dist-exe/deepseek-harness-sdk-runtime-macos-arm64
```

默认、外部 profile 插件和在线 SDK 场景关闭写入实例后，会先解码压缩的 Session，核对会话标识、工作目录、每轮结果和工具调用记录。新的 SDK 实例再恢复同一会话，无需发送新提示。

SDK 场景会比对 `scripts/snapshots/python-sdk-single-exe/` 下已提交的期望输出。`minimal/model-visible.json` 固定 Linux／macOS `sdk-minimal` profile 所组装的系统提示词、对外公布的工具 schema 与模型可见消息；`minimal/win-x64/model-visible.json` 固定对应的 PowerShell 版本。`authoring/model-visible.json` 固定 Linux／macOS 的 Office 创作技能目录与依赖查询结果；`authoring/win-x64/model-visible.json` 固定 Windows 目录，包括 ACL 诊断技能。因此，插件一旦贡献出计划外的系统分段或 user 消息，该任务即失败，且该 profile 发出的每条消息都会参与比对。`advanced/` 固定直接工具调用、子代理与工作流；`advanced-ptc/` 固定程序式调用与嵌套拒绝。两者都跨所有目标比较 SDK 结果与会话日志。`restart/` 针对同一持久化根目录启动两个完整 SDK 运行时进程，并跨所有目标固定其彼此隔离的模型历史、高层结果与独立持久日志。`sdk-minimal-in-history` 复用持久 shell 与编辑器场景，并在首次 shell 调用成功后更改一个分段。`minimal-in-history/prompt-history.json` 固定两个提示词版本、后续请求中不变的首条提示词、追加的 SDK system-message 事件及 `request/context.systemPromptUpdate`；工具 schema 保持不变，并独立检查编辑器创建的文件。`sdk-dynamic-tools` 在 `dynamic-tools/tool-history.json` 中固定原生工具的新增与移除，包括历史 header 引用，以及 Python SDK 结果、通知与持久事件的一致性。重新运行对应场景时加上 `--update-snapshots`，并在提交前审阅该差异。

`scheduler-recovery/` 记录一个失败的工具轮次及后续完成的轮次。它保留原始的 `UNKNOWN` 轮次错误、第一个工具已完成的结果，以及其余调用的 `TOOL_OUTCOME_UNKNOWN` / `TOOL_NOT_STARTED` 结果。`sdk-snapshot` 和 `all` 包含此场景；`--scenario sdk-recovery` 单独运行它。

`advanced`、`advanced-ptc` 与 `restart` 的比较按每份输入自身的 Session 代际匹配原生 delivery 限定值，包括 SDK 事件与通知。捕获的代际及其他 delivery 代际保留数值。每一侧的 Session 角色必须使用同一个代际，新日志必须标识当前写入器。不带 `--update-snapshots` 时比较不写出任何文件；刷新会写入当前写入器的输出并保留更早的 Session 代际。

可信运行还可以在原生目标上执行 `--scenario sdk-live --installed-wheel`。该场景面向 `https://api.deepseek.com` 执行两个使用工具的轮次：立即检查已创建文件，将其内容替换为仅宿主知道的随机挑战值，并要求第二轮将变更后的内容复制到全新的回执文件，且不修改源文件。两个轮次都必须完成、返回精确的哨兵答案并由模型请求调用工具；文件通过外部逐字节比较验证。缺少 `DEEPSEEK_API_KEY` 或 `DEEPSEEK_BASE_URL` 时失败，而不是自行 skip。

交互式冒烟测试需要环境变量或仓库根目录 `.env` 中存在 `DEEPSEEK_API_KEY`：

```python
from deepseek_harness import DeepSeekHarness

with DeepSeekHarness(dsh_home="/absolute/path/to/test-dsh-home") as harness:
    print(harness.run("say hi").final_response)
```

也可以导出非空 `DSH_HOME`。SDK 会拒绝可能静默使用 `~/.dsh` 的启动。

## 针对 Node 源码运行

仓库贡献者可以选择以下任一开发路径；两者都执行普通的 `dsh --profile sdk` 启动器：

- 设置 `DSH_RUNTIME_MODE=node`，在系统 Node `>=22.19` 上使用已构建的 Node 载体。构建脚本会刷新该载体，但分发物绝不会包含或自动选择它。
- 将 `dsh_bin` 设置为已构建 `apps/cli/lib/bin.js` 的绝对路径，直接验证当前 checkout 的 CLI。请显式提供 `dsh_home`，并按需提供 `profile` 与有序 `patches`。

`python/sdk/tests/manual_sdk_agent_smoke.py` 使用内部 `_launch_args` 测试适配器，通过 tsx 验证未构建的 TypeScript CLI。公开 SDK 刻意不提供任意 argv 替换。

## 构建分发包

根目录 `package.json` 提供 SDK 和四个 Runtime 分发包的版本。SDK 锁定 `deepseek-harness-runtime-bin`，后者再把其余三个包锁定到同一版本。

SDK wheel 只需构建一次，每个原生平台各构建一套 Runtime wheel：

```sh
version="$(python - <<'PY'
import runpy

release = runpy.run_path("scripts/build-python-release.py")
print(release["pep440_version"](release["repository_version"]()))
PY
)"
python scripts/build-python-release.py --package sdk --output-dir dist-python
python scripts/build-python-release.py --package runtime --platform macos-arm64 --runtime-exe dist-exe/deepseek-harness-sdk-runtime-macos-arm64 --output-dir dist-python
pip install \
  "dist-python/deepseek_harness_sdk-$version-py3-none-any.whl" \
  dist-python/deepseek_harness_runtime_*-"$version"-py3-none-macosx_14_0_arm64.whl
```

Runtime 分发包只提供 wheel。公开发行包含 SDK wheel，以及以下五个原生目标各四个 wheel：Linux x64、Linux arm64、macOS 14 或更高版本的 arm64、x64，以及 Windows x64（`win_amd64`）。只有与仓库版本匹配时，才接受 `python-v<repository-version>` 标签；`0.0.1-rc.1` 之类的仓库预发布版本在 wheel 包文件名和元数据中使用规范化的 PEP 440 写法，例如 `0.0.1rc1`。CoHarness 版本 `0.1.2-alpha.3.coharness.1` 在 Python wheel 文件名和元数据中使用公开版本写法 `0.1.2a3.post1`，因为 PEP 440 local version 不适合发布到公共索引。

## 验证候选发行版

为拉取请求添加 `python-release-dry-run` 标签，或手动运行 GitHub 的 `Release (Python)` 工作流并设置 `publish=false`，即可构建全部五个平台的四个 Runtime wheel，另加 SDK wheel，在 Python 3.10 和 3.14 上安装 Linux 发行集合，检查精确文件名和元数据，执行 PyPI 默认单文件大小限制，并保留一份带 SHA-256 哈希的汇总产物。两条路径都没有注册表凭据，拉取请求运行无法进入发布作业。

公开发布从私有自动化仓库运行。包元数据指向独立的只读公开源码镜像，该镜像不运行发布 Actions。私有仓库把仓库变量 `PYPI_PUBLISHER_REPOSITORY` 定义为自身的 `owner/name`，并且只在有意发布期间把 `PUBLIC_PYPI_RELEASE_ENABLED` 从 `false` 改为 `true`。

发布作业先上传三个配套分发包，再上传可执行程序和 SDK。可单独重试失败的下游作业，已成功的上游发行无需重传。发布需要配置好的仓库、匹配的 `python-v*` 标签及受保护的 `pypi-runtime` 和 `pypi` 环境。首次发布前，为 `deepseek-harness-runtime-office`、`deepseek-harness-runtime-tools` 和 `deepseek-harness-runtime-python` 注册与 `deepseek-harness-runtime-bin` 相同的工作流及 `pypi-runtime` 环境。PyPI Trusted Publishing 仍会提供短期 OIDC 凭据，但公开 attestation 会披露私有发布仓库身份，因此将其禁用。

## 静态验证与类型检查

在仓库根目录运行 `pnpm run check:python:static`。锁定的 quality 依赖组固定 Ruff 版本，检查语法、未定义名称和选定的确定错误，不格式化 SDK。Python CI 在 pytest 之外执行此检查。严格 mypy 不属于必需车道；公共 API 类型变化或下一次上游 SDK 更新时，由 SDK 负责人复评已记录的类型欠账。

Python 发布还需要[发布证据](../scripts/release/README.zh.md)所述的同提交 run ID；受保护的发布作业在上传前重新核对已测试的 wheel 包。
