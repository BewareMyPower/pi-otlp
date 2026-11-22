# pi-otlp → Telescope → ScopeDB

将 pi CLI（pi-otlp 扩展）的 OTLP 事件和指标经本地 Telescope 接收器写入 ScopeDB Cloud。

```text
pi (extension) --OTLP/HTTP JSON--> Telescope :4318 --ScopeDB append--> scopedb.pi_cli.{metrics,events}
```

两个信号都启用：`metrics` → `scopedb.pi_cli.metrics`，`logs`（事件流）→ `scopedb.pi_cli.events`。映射见 `telescope.yaml`；参考实现为 devin-metrics。

## 前置条件

- Docker / Docker Compose
- Python 3（Catalog API 脚本用）
- ScopeDB Cloud workspace 数据面 endpoint + API key：

```bash
scope workspace get
scope api-key create pi-otlp --expires-in 720h
```

- pi 已加载 pi-otlp 扩展（见仓库根目录 package.json 的 `pi.extensions` 或 `settings.json` 的 `packages`/`extensions`）

## 建表（Catalog API）

```bash
cp .env.example .env     # 填 TELESCOPE_SCOPEDB_ENDPOINT / TELESCOPE_SCOPEDB_API_KEY
make config-check
make plan                # dry-run 预览 catalog/pi-cli.schema.json -> catalog-plan.json
make catalog-apply       # 提交建 scopedb.pi_cli schema（metrics + events 两表）
make validate            # 用线上 catalog 校验 telescope.yaml 映射
```

catalog 定义是整体替换：schema 定义拥有 `pi_cli` 下所有表和视图。预览报 `destructive: true` 时确认后再 `ALLOW_DESTRUCTIVE=1 make catalog-apply`。

## 启动接收器

```bash
make up
make status
make verify         # metrics 探针
make verify-logs    # logs 探针
```

Telescope OTLP/HTTP 端点为 `http://localhost:4318`；pi 扩展 POST 到 `/v1/logs` 和 `/v1/metrics`。gRPC 4317 容器内可用但默认不发布。

## 配置 pi 扩展

把 `../pi/pi-otlp.example.json` 复制为 `~/.pi/agent/pi-otlp.json`：

```json
{
  "endpoint": "http://localhost:4318",
  "log_export_interval_ms": 5000,
  "metric_export_interval_ms": 10000,
  "resource_attributes": {
    "team.id": "pi-otlp",
    "deployment.environment": "local"
  }
}
```

远程部署时把 `endpoint` 改成 `http://<host>:4318`，并设 `TELESCOPE_OTLP_HTTP_BIND=0.0.0.0`（仅限可信网络或 TLS 代理后）。也可用 `OTEL_EXPORTER_OTLP_*` 环境变量覆盖。

## 数据落点

- `scopedb.pi_cli.metrics`：每个指标 data point 一行，列含 `metric_name/value/int_value/double_value/distribution` + `model/provider/tool_name/result/attribute_type` + `session_id/user_id/device_id`。
- `scopedb.pi_cli.events`：每条日志记录一行，`event_name` ∈ `session_start/user_prompt/api_request/api_error/assistant_response/tool_decision/tool_result/compaction/model_change/thinking_level_change/session_end`，用 `session_id + prompt_id + tool_use_id` 关联；`record_attributes` 保留全部原始属性。

示例：

```bash
make query Q="FROM scopedb.pi_cli.metrics WHERE metric_name = 'pi.token.usage' SELECT recorded_at, model, attribute_type, value LIMIT 20"
make query Q="FROM scopedb.pi_cli.events WHERE event_name = 'api_request' SELECT recorded_at, model, input_tokens, output_tokens, duration_ms LIMIT 20"
```

计数器为 OTLP delta temporality，聚合时注意 delta 语义。

## 本地预览（无需 ScopeDB 凭证）

```bash
make preview    # 用 samples/ 下两份样例预览 metrics + logs 映射产物
make inspect    # 列出样例中的 OTLP selector
```

## 运维

```bash
make logs       # 跟踪容器日志
make status     # received / written / queued / dropped / ambiguous
make capture    # 抓取最近 100 个数据点调试映射
curl -s http://127.0.0.1:18080/v1/ingestion/status
```

## 安全说明

- `.env` 含 API key，已被 git 忽略；禁止提交真实值。
- OTLP 接收器为明文 HTTP，仅限可信网络；远程部署放到 TLS/认证代理后。
- `/healthz`、`/readyz`、`/v1/ingestion/status`、`/metrics` 无鉴权，Compose 默认绑 `127.0.0.1:18080`。
- 事件默认含 prompt/response/tool_input 文本——在 `pi-otlp.json` 设 `disable_user_prompt_logging`/`disable_tool_logging` 可关闭内容字段（长度/计数仍保留）。
