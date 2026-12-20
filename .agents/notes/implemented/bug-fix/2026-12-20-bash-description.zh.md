# Agent Note: Bash 执行时允许省略展示说明

Status: implemented

[English](2026-12-20-bash-description.md) | 中文

## 问题

部分模型返回的 Bash 调用缺少展示说明。拒绝执行会让模型多走一轮。回放时，同样的参数也可能来自持久 shell，其输出未必对应单个退出状态。

## 决策

保留模型参数声明和字段顺序。[单次 Bash](../../../../packages/shell/tool-bash/README.zh.md) 在执行和展示时接受省略说明的调用。传入说明时必须使用非空白字符串。对于缺少说明的已完成调用，[终端卡片](../../../../packages/client/ui-tool/README.zh.md)依据结果中记录的绝对工作目录 `cwd` 区分单次 Bash 与持久 shell。

## 考虑过的替代方案

将模型参数声明中的说明改为可选会改变请求内容和缓存前缀。仅凭命令推断执行成功，可能把 shell 重置或后台启动回执误报为正常退出。

## 影响

命令必填，审批和沙箱校验继续生效。原始参数和已提交的会话代次保持不变。

## 验证

分别回放[省略说明的命令](../../../../snapshots/session/bash-omitted-description/snapshot.yml)和[带说明的命令](../../../../snapshots/session/bash-tool-turn/snapshot.yml)，检查无效说明、缺少提权理由、前台失败、后台任务和持久 shell 输出。
