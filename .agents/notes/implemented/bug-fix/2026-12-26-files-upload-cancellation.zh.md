# Agent Note: 在发出 Files 请求时取消上传

Status: implemented

[English](2026-12-26-files-upload-cancellation.md) | 中文

## Problem

最后一名调用方取消图片上传时，Files 客户端会中止 HTTP 请求。Node.js 24.19.0 自带的 undici 在取消操作关闭流后，仍可能通过 `FormData` 编码器写入下一段数据。即使调用方处理了请求取消，未处理的 Promise 拒绝仍可能导致进程退出。

## Decision

[Files 客户端](../../../../packages/llm/llm-deepseek/src/files-api.ts)在发送前将两个过期字段和图片组合成一个多部分表单（multipart）`Blob`。客户端转义文件名中的引号和换行符，请求头与正文使用相同的随机分隔符。最后一名调用方仍可立即中止传输。

## Alternatives considered

**通过 Response 序列化整个表单。** 将编码后的表单读入第二个 Blob 需要再次复制整张图片。组合式 Blob 可以复用文件字节。

**要求升级 Node.js。** 现有部署符合工作区声明的运行版本范围，仍需支持安全取消。

## Consequences

客户端负责这三个字段的表单编码。新增上传字段时，需要同步调整编码并核对解码后的请求。[回环测试](../../../../packages/llm/llm-deepseek/tests/files-upload-cancel.spec.ts)在请求发出后的两个时点触发取消。
