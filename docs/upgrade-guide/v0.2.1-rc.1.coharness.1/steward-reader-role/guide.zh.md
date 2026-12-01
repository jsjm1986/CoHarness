---
kind: upgrade-guide
description: 维护中枢 SQL 读取与预览需要各组织专用的 PostgreSQL 登录。
---
# 维护中枢 SQL 读取角色

[English](guide.md) | 中文

## 变更

维护中枢的读取与 `dry_run` 预览使用本组织专用的 PostgreSQL 登录。该角色可访问运维元数据。PostgreSQL 按组织筛选这些表的记录。经批准的写入沿用带审计的事务。启用维护中枢且读取角色缺失或无效时，读取和预览返回 `steward-reader-unavailable`。

读取与预览拒绝解释嵌套语句的 SQL 封装函数，以及可能挂起或锁住其他工作的函数。两种操作都在收集结果后回滚读取事务。

项目名称的列权限让 PostgreSQL 能为改名生成计划。限制性行策略拒绝维护中枢读取角色修改数据，即使其他策略允许更新。记录退役证据时，Gateway 数据库所有者仍可调用集群标识函数。

## 迁移

1. 将 Gateway PostgreSQL 迁移应用到 `154_steward_read_privileges.sql`。
2. 由数据库运维人员调用 `SELECT harness.provision_steward_reader('your-organization-slug');`。按照数据库的凭据配置流程为返回的登录设置密码。该登录专供本组织使用。
3. 将登录的连接 URL 存入 Gateway 账号可读的私有文件。文件应位于 Runtime 工作区与维护中枢读取授权目录之外。在每个启用维护中枢的 Gateway 上，将 `HGW_STEWARD_READ_DATABASE_URL_FILE` 设置为该文件的绝对路径。
4. 重启 Gateway 后，用 `steward_query` 执行 `SELECT name FROM harness.projects`，确认返回本组织的项目。`dry_run` 预览需要读取角色持有相应的 PostgreSQL 权限。
