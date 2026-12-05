# Agent Note：序列化嵌套的递归 Schemastery schema

Status: implemented

[English](2026-12-02-schemastery-recursive-serialization.md) | 中文

## 问题

Settings RPC 在脱敏前序列化已注册的 schema。嵌套在独立根节点下的循环可能在引用登记前再次访问同一 schema，耗尽调用栈。遍历失败也可能把引用表留给下一次请求。

## 决定

序列化器先预留 schema ID，再访问字段。子树失败时撤销其新增引用，最外层调用结束时释放引用表。Schemastery 的 ESM 和 CommonJS 入口共用该表，使同一 schema 图可以包含两个入口创建的节点。

## 已考虑的替代方案

每个模块使用独立的引用表会拆开跨入口 schema 图。把每条引用展开成内联数据会丢失共享身份，也无法表达循环。

## 后果

消费者继续使用 `{ uid, refs }` 格式还原 schema。Settings 对递归注册使用正常的序列化和脱敏路径。[RPC 回归](../../../../packages/host/apiproxy/tests/api-proxy-config.spec.ts)验证嵌套引用、默认值与存储值脱敏，以及还原后的校验。
