# Agent Note: 经持有句柄校验 Windows 移动源类型

Status: implemented

[English](2026-12-04-windows-move-source-type-validation.md) | 中文

## Problem

Windows `MoveFileExW` 在 `MOVEFILE_REPLACE_EXISTING` 下可能完成 POSIX `rename` 所拒绝的"目录覆盖文件"替换，因此[文档目录移动器](../../../../packages/attachment/userdoc-local/src/directory-move-win32.ts)的文件覆盖文件替换契约依赖于平台行为而非强制执行。裸路径 `lstat` 校验无法在 Windows 上堵住该缺口：原生测试 harness 拦截的是持有句柄操作，脱离该所有权的路径检查既绕过了 harness，也失去了句柄机制本要提供的抗置换保障。

## Decision

对于替换式移动，移动器通过 `CreateFileW` 以 backup 语义并禁用重解析点穿越地打开源，经该持有句柄上的 `GetFileInformationByHandle` 读取其属性，并在调用 `MoveFileExW` 之前拒绝目录与重解析点。句柄使用最宽松的共享模式并在重命名前关闭，使其无法干扰重命名所需的删除访问；残余置换窗口与 POSIX `lstat` 占位检查既有的窗口同级。

## Alternatives considered

**将类型相容性交由 `MoveFileExW` 决定。** Windows 上的重定位完成了契约禁止的目录覆盖文件替换，因此平台行为不构成强制执行。

**以裸路径 `lstat` 校验。** 脱离持有句柄纪律的路径检查绕过了 Windows 测试套件依赖的原生 harness 拦截，并重新引入了句柄机制本要排除的检查内置换。

**在重命名期间持续持有源句柄。** 贯穿操作钉住对象可以关闭残余窗口，但重命名需要删除访问，其与打开句柄的共享交互随平台版本而异；接受的窗口与既有 POSIX 检查同级。

## Consequences

文件覆盖文件替换契约在每个平台的决策点得到强制执行。源为目录或重解析点的替换式移动在任何重定位之前即失败，Windows harness 经与移动本身相同的持有句柄通道观测到该校验。

## Verification

[目录移动套件](../../../../packages/attachment/userdoc-local/tests/directory-move.spec.ts)将目录置于常规占位文件之上并要求拒绝，同时两侧字节均存活——在 Windows 原生 lane 与 POSIX 上同等成立。
