# Agent Note: 运行时准备期间固定已分配对象

Status: implemented

[English](2026-12-01-runtime-host-inputs.md) | 中文

## 问题

Gateway 在 Runtime 账号拥有的目录下写入配置和策略包。高权限操作等待期间，目录名可能被重新分配。systemd 对环境变量、目录挂载和凭据源也采用不同的解析规则。

## 决策

Linux 配置准备保留已分配的 home 和策略包目录描述符，以新 inode 替换目录项来发布生成文件。递归清理逐层打开子目录，拒绝跟随链接。项目导入和普通 Runtime 启动排除服务数据，包括独立配置的备份及隧道状态路径。已登记的 Steward 项目保留其确切分配的工作区。

unit 生成器转义文件系统路径的百分号，并按 systemd 的语法引用列表字段。systemd 255 执行器无法保留的路径会被拒绝。CLI 从启动环境获取监督进程、包管理器和其他启动设置。普通工作区凭据继续沿用现有来源优先级。

Windows ACL 提供方按原分配器释放内存。只读令牌的新建对象默认 DACL 授权当前登录 SID。凭据提供方在启动、迁移和重载时检查同一个已打开的文件。关闭阶段在写锁下完成已接受的修改。持久 Shell 包装器把脚本文本作为数据交给所属 Shell 后，再由 Shell 解析执行。

## 备选方案

**紧邻修改前检查解析得到的路径。** 后续路径查找仍可能选中替换对象。保留目录描述符并创建新的输出 inode，可以让高权限修改留在已分配的树内。

**为了支持 Windows 匿名管道而扩大对象访问权限。** 当前登录 SID 的授权支持本登录会话中的所需操作。继承和忽略标准输入输出继续遵循既有行为。

## 影响

systemd 255 部署使用不带空格或反斜杠的凭据源路径。见[运行时启动输入](../../../../docs/upgrade-guide/v0.2.1-rc.1.coharness.1/runtime-startup-inputs/guide.zh.md)。[凭据隔离决策](2026-11-13-runtime-credential-sandbox-and-session-removal.zh.md)说明 Linux 沙箱内的凭据可见性。
