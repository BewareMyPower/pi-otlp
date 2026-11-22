# pi-otlp

pi CLI 的 OpenTelemetry 导出扩展：把 pi session 的事件和指标以 **OTLP/HTTP JSON** 发到任意 OTLP collector；配套 `telescope/` 子目录提供经 [Telescope](https://github.com/scopedb/telescope) 写入 ScopeDB Cloud 的完整部署。

```text
pi (extension)
  ├─ logs signal    --/v1/logs-->    OTLP collector (或 Telescope -> scopedb.pi_cli.events)
  └─ metrics signal --/v1/metrics--> OTLP collector (或 Telescope -> scopedb.pi_cli.metrics)
```

设计参考 Devin CLI 的 OTLP 实现（`devin.session.*` 指标体系 + 事件日志），事件模型按 pi extension 生命周期一一映射。

## 仓库结构

```text
src/            扩展源码
  index.ts      pi extension 入口：session/agent/tool 事件接线、指标采集
  otlp.ts       OTLP/HTTP JSON exporter（logs 批量 + metrics delta 聚合 + flush）
  config.ts     ~/.pi/agent/pi-otlp.json + OTEL_EXPORTER_OTLP_* 环境变量解析
  metrics.ts    delta temporality 计数器/直方图内存聚合
telescope/      Telescope -> ScopeDB 部署（映射、catalog 建表、compose、样例）
pi/             扩展配置文件示例
package.json    pi package 声明（pi.extensions -> src/index.ts）
```

## 安装为 pi 扩展

任选其一：

```jsonc
// ~/.pi/agent/settings.json
{
  "packages": ["<本仓库绝对路径>"]        // 方式一：作为 pi package
  // "extensions": ["<本仓库绝对路径>/src/index.ts"]  // 方式二：直接挂入口文件
}
```

项目级：放 `.pi/extensions/` 下。加载后 `/reload` 可热更新。

## 配置

`~/.pi/agent/pi-otlp.json`（参考 `pi/pi-otlp.example.json`）：

```jsonc
{
  "enabled": true,                       // 总开关
  "endpoint": "http://localhost:4318",   // 共享 base，自动拼 /v1/logs /v1/metrics
  // "logs_endpoint": "...",            // 单信号完整 URL（不设则不导出该信号）
  // "metrics_endpoint": "...",
  "headers": {},                         // 共享 HTTP 头（鉴权等）
  // "logs_headers": {}, "metrics_headers": {},
  "resource_attributes": { "team.id": "x", "deployment.environment": "local" },
  "timeout_ms": 10000,                   // 1s-60s
  "log_export_interval_ms": 5000,        // 1s-60s
  "metric_export_interval_ms": 60000,    // 1s-1h
  "disable_user_prompt_logging": false,  // true = 不带 prompt/response 文本
  "disable_tool_logging": false          // true = 不带 tool_input/error 文本
}
```

环境变量覆盖（仅覆盖，不单独激活）：
`OTEL_EXPORTER_OTLP_{ENDPOINT,HEADERS,TIMEOUT}` 及 `_{LOGS,METRICS}_` 单信号变体；
`OTEL_LOG_USER_PROMPTS=0`、`OTEL_LOG_TOOL_DETAILS=0` 只能关闭内容字段。

只要解析出至少一个 endpoint 即激活；导出失败不阻塞会话，session 结束时 flush。

## 导出内容

**事件**（logs，scope `ai.pi.local.events`）：`session_start`、`user_prompt`、`api_request`/`api_error`（model/provider/duration_ms/五类 token/cost）、`assistant_response`、`tool_decision`、`tool_result`（success/duration/尺寸/error_type）、`compaction`、`model_change`、`thinking_level_change`、`session_end`。由 `session.id` + `prompt.id` + `tool_use_id` 关联。

**指标**（metrics，scope `ai.pi.local`，delta temporality）：

| 指标 | 说明 |
|---|---|
| `pi.session.count` | 会话启动 {start_type} |
| `pi.token.usage` | token 用量 {model, provider, type: input/output/cacheRead/cacheCreation/reasoning} |
| `pi.tool.call.count` | 工具调用 {tool_name, result} |
| `pi.tool.duration` | 工具耗时直方图 {tool_name} |
| `pi.model.request.duration` | 模型请求耗时直方图 {model, provider} |
| `pi.cost.total` | 估算成本（USD）{model, provider} |
| `pi.lines_of_code.count` | edit 工具 patch 增删行 {type} |
| `pi.commit.count` / `pi.pull_request.count` | bash 中检测成功 git commit / pr create |
| `pi.active_time.total` | turn 处理秒数 |
| `pi.compaction.count` | 压缩 {reason} |

Resource：`service.name=pi-local`、`service.version`、`os.type`、`host.arch`、`pi.device_id`、`user.id`、自定义 `resource_attributes`。所有事件/datapoint 另带 `session.id`、`terminal.type=cli`、`user.id`。

## 推到线上 ScopeDB

见 [`telescope/README.md`](telescope/README.md)：建表 → `make up` 起接收器 → `make verify` 探针 → 数据落 `scopedb.pi_cli.{metrics,events}`。

## 开发

```bash
npm install
npm run typecheck    # tsc --noEmit
cd telescope && make preview   # 用样例离线预览映射（需 Docker）
```
