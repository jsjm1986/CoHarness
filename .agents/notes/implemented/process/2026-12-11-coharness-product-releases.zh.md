# Agent Note: CoHarness 产品发布

Status: implemented

[English](2026-12-11-coharness-product-releases.md) | 中文

## Problem

CoHarness 多次构建之间共用工作区包版本。发布目录可以指向本地组合的构建产物，所以仅凭目录名无法确定源码提交、发布的具体字节以及回退能否成功。

## Decision

[部署手册](../../../../gateway/deploy/README.zh.md#coharness-product-releases)负责发布流程。CoHarness 产品标签把独立版本号绑定到准确提交。工作流暂存验证附到草稿的同一批平台包，并记录其摘要。节点从验证通过的包安装，保留启动目录的构建元数据及安装回执。

Gateway 把本次启动标识与心跳一起写入部署操作台账。同一事务把观察结果绑定到该心跳。旧 Gateway 发来新心跳或节点离线后，后台部署页仍保留最后确认记录。回退证据绑定新旧归档包及经过测试的回退产物。

## Alternatives considered

**为发布状态增加数据库表。** 以读取为主的部署观察会增加治理库的版本依赖和回退兼容要求。现有操作台账已在企业范围内保留已完成的部署证据。

**从当前符号链接推断版本。** 新进程启动前指针可以提前切换，报告一个尚未处理请求的版本。

## Consequences

发布包和安装回执标识目标平台。每次进程启动都有各自的台账记录。发布观察沿用现有数据库 schema，首版切换可与旧写者共存。
