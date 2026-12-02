# pi-otlp → Telescope → ScopeDB

Ship pi CLI telemetry (from the pi-otlp extension) through a local Telescope OTLP receiver into ScopeDB Cloud.

```text
pi (extension) --OTLP/HTTP JSON--> Telescope :4318 --ScopeDB append--> scopedb.pi_cli.{metrics,events}
```

Both signals are enabled: `metrics` → `scopedb.pi_cli.metrics`, `logs` (the event stream) → `scopedb.pi_cli.events`. See `telescope.yaml` for the mapping; modeled on the devin-metrics project.

## Prerequisites

- Docker / Docker Compose
- Python 3 (for the Catalog API helper)
- A ScopeDB Cloud workspace data-plane endpoint and API key:

```bash
scope workspace get
scope api-key create pi-otlp --expires-in 720h
```

- The pi-otlp extension loaded in pi (see `pi.extensions` in the repo `package.json`, or `packages`/`extensions` in `settings.json`)

## Create the tables (Catalog API)

```bash
cp .env.example .env     # Set TELESCOPE_SCOPEDB_ENDPOINT / TELESCOPE_SCOPEDB_API_KEY
make config-check
make plan                # Dry-run preview of catalog/pi-cli.schema.json -> catalog-plan.json
make catalog-apply       # Apply: creates the scopedb.pi_cli schema (metrics + events tables)
make validate            # Validate telescope.yaml mapping against the live catalog
```

Catalog definitions are complete replacements: the schema definition owns every table and view in `pi_cli`. If the preview reports `destructive: true`, review it carefully and rerun with `ALLOW_DESTRUCTIVE=1 make catalog-apply` only when data loss is intended.

## Start the receiver

```bash
make up
make status
make verify         # metrics probe
make verify-logs    # logs probe
```

The Telescope OTLP/HTTP endpoint is `http://localhost:4318`; the extension posts to `/v1/logs` and `/v1/metrics`. The gRPC port 4317 is available inside the container but not published by default.

## Configure the extension

Copy `../pi/pi-otlp.example.json` to `~/.pi/agent/pi-otlp.json`:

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

For a remote Telescope, change `endpoint` to `http://<host>:4318` and set `TELESCOPE_OTLP_HTTP_BIND=0.0.0.0` (trusted networks or behind a TLS/authenticated proxy only). `OTEL_EXPORTER_OTLP_*` environment variables override the config file.

## Where data lands

- `scopedb.pi_cli.metrics`: one row per metric data point — `metric_name/value/int_value/double_value/distribution` + dimensions `model/provider/tool_name/result/attribute_type` + identity `session_id/user_id/device_id`.
- `scopedb.pi_cli.events`: one row per log record — `event_name` ∈ `session_start/user_prompt/api_request/api_error/assistant_response/tool_decision/tool_result/compaction/model_change/thinking_level_change/session_end`, correlated by `session_id + prompt_id + tool_use_id`; `record_attributes` keeps every raw attribute.

Examples:

```bash
make query Q="FROM scopedb.pi_cli.metrics WHERE metric_name = 'pi.token.usage' SELECT recorded_at, model, attribute_type, value LIMIT 20"
make query Q="FROM scopedb.pi_cli.events WHERE event_name = 'api_request' SELECT recorded_at, model, input_tokens, output_tokens, duration_ms LIMIT 20"
```

Counters use OTLP delta temporality — keep delta semantics when aggregating.

## Token usage and estimated cost

[`queries/model-usage-last-7-days.scopeql`](queries/model-usage-last-7-days.scopeql) groups token usage by provider/model and adds
`cost_usd`, the estimated API cost of those tokens:

```bash
make query Q="$(cat queries/model-usage-last-7-days.scopeql)"
```

The price table is the `VALUES` block inside the query: USD per 1M tokens for input, cache read, cache write, and output.
It records the published default-tier rates as of 2026-12-02:

| Source | Models | Notes |
|---|---|---|
| [OpenAI](https://openai.com/api/pricing/) | `gpt-6.2-sol`, `gpt-6.2-astra`, `gpt-6-luna` | No separate cache-write rate |
| [GitHub Copilot](https://docs.github.com/copilot/reference/copilot-billing/models-and-pricing) | `mai-code-2`, `mai-code-2-flash`, `claude-sonnet-5.5`, `gpt-6-luna`, `gpt-6.1-terra`, `gemini-4-hydrogen`, `gemini-3.8-flash`, `gpt-5.6-luna` | AI-credit rates (1 credit = $0.01) |
| [DeepSeek](https://api-docs.deepseek.com/quick_start/pricing) | `deepseek-flash`, `deepseek-v4-pro` | Mean of the peak and off-peak rates |
| [Devin](https://docs.devin.ai/desktop/models) | `swe-2`, `swe-2-1`, `swe-2-flash`, `gemini-4-carbon`, `deepseek-v4-1-flash-1017` | List token rates, not plan quotas or promotions |
| [StepFun](https://platform.stepfun.ai/docs/en/guides/pricing/details) | `step-5` | Cache misses, including cache writes, use the input rate; cache hits are $0.10/1M |
| opencode | `grok-4.6`, `deepseek-v4-flash-free`, `mimo-v2.5-free` | Free tiers are $0 |

`magpie` is a gateway: its model names are `<provider>/<model>`, so the query prices them under the prefix
(`magpie/devin/swe-2` uses the `devin` rate). A model with no price row reports a NULL `cost_usd`.

The estimate has limits worth knowing: it is a point-in-time snapshot, uses the published token rate rather than promotional
free periods, ignores long-context tiers and later price changes (Gemini 4 Carbon rises to $4/$0.20/$20 on 2026-12-01),
and does not show or bill reasoning separately because `output` already includes those tokens.

## Local preview (no credentials needed)

```bash
make preview    # Preview rows produced from the bundled metrics + logs samples
make inspect    # List the OTLP selectors present in the samples
```

## Operations

```bash
make logs       # Follow Telescope container logs
make status     # received / written / queued / dropped / ambiguous counters
make capture    # Capture the latest 100 data points for mapping debug
curl -s http://127.0.0.1:18080/v1/ingestion/status
```

## Security notes

- `.env` contains the API key and is git-ignored; never commit the real value.
- The OTLP receiver is plaintext HTTP — trusted networks only; put remote deployments behind a TLS/authenticated proxy.
- `/healthz`, `/readyz`, `/v1/ingestion/status`, and `/metrics` have no authentication; Compose binds them to `127.0.0.1:18080` by default.
- Events include prompt/response/tool_input text by default — set `disable_user_prompt_logging`/`disable_tool_logging` in `pi-otlp.json` to drop content fields (lengths and counters still export).
