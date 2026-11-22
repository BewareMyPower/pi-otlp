# pi-otlp

An OpenTelemetry exporter extension for the pi CLI: ships session events and metrics over **OTLP/HTTP JSON** to any OTLP collector. The `telescope/` directory adds a complete deployment that lands the data in ScopeDB Cloud via [Telescope](https://github.com/scopedb/telescope).

```text
pi (extension)
  ├─ logs signal    --/v1/logs-->    OTLP collector (or Telescope -> scopedb.pi_cli.events)
  └─ metrics signal --/v1/metrics--> OTLP collector (or Telescope -> scopedb.pi_cli.metrics)
```

Modeled on Devin CLI's OTLP implementation (the `devin.session.*` metric set plus event logs), with the event model mapped one-to-one onto the pi extension lifecycle.

## Repository layout

```text
src/            Extension source
  index.ts      Extension entry: session/agent/tool event wiring, metric collection
  otlp.ts       OTLP/HTTP JSON exporter (log batching, delta metric aggregation, flush)
  config.ts     ~/.pi/agent/pi-otlp.json + OTEL_EXPORTER_OTLP_* env resolution
  metrics.ts    In-memory delta-temporality counter/histogram aggregation
telescope/      Telescope -> ScopeDB deployment (mapping, catalog DDL, compose, samples)
pi/             Extension config template
package.json    pi package manifest (pi.extensions -> src/index.ts)
```

## Install as a pi extension

Pick one:

```jsonc
// ~/.pi/agent/settings.json
{
  "packages": ["<absolute path to this repo>"]           // Option 1: as a pi package
  // "extensions": ["<absolute path>/src/index.ts"]      // Option 2: direct entry file
}
```

Project-local: place under `.pi/extensions/`. Once loaded, `/reload` hot-reloads it.

## Configuration

`~/.pi/agent/pi-otlp.json` (see `pi/pi-otlp.example.json`):

```jsonc
{
  "enabled": true,                       // master switch
  "endpoint": "http://localhost:4318",   // shared base; appends /v1/logs and /v1/metrics
  // "logs_endpoint": "...",            // full per-signal URL (unset = signal disabled)
  // "metrics_endpoint": "...",
  "headers": {},                         // shared HTTP headers (auth etc.)
  // "logs_headers": {}, "metrics_headers": {},
  "resource_attributes": { "team.id": "x", "deployment.environment": "local" },
  "timeout_ms": 10000,                   // 1s-60s
  "log_export_interval_ms": 5000,        // 1s-60s
  "metric_export_interval_ms": 60000,    // 1s-1h
  "disable_user_prompt_logging": false,  // true = omit prompt/response text
  "disable_tool_logging": false          // true = omit tool_input/error text
}
```

Environment overrides (override only — they do not activate export alone):
`OTEL_EXPORTER_OTLP_{ENDPOINT,HEADERS,TIMEOUT}` plus per-signal `_{LOGS,METRICS}_` variants;
`OTEL_LOG_USER_PROMPTS=0` and `OTEL_LOG_TOOL_DETAILS=0` can only turn content fields off.

Export activates once at least one endpoint resolves. Failures never block the session; pending data flushes on session end.

## What it exports

**Events** (logs, scope `ai.pi.local.events`): `session_start`, `user_prompt`, `api_request`/`api_error` (model/provider/duration_ms/five token kinds/cost), `assistant_response`, `tool_decision`, `tool_result` (success/duration/sizes/error_type), `compaction`, `model_change`, `thinking_level_change`, `session_end`. Correlated by `session.id` + `prompt.id` + `tool_use_id`.

**Metrics** (metrics, scope `ai.pi.local`, delta temporality):

| Metric | Description |
|---|---|
| `pi.session.count` | Sessions started {start_type} |
| `pi.token.usage` | Token usage {model, provider, type: input/output/cacheRead/cacheCreation/reasoning} |
| `pi.tool.call.count` | Tool calls {tool_name, result} |
| `pi.tool.duration` | Tool latency histogram {tool_name} |
| `pi.model.request.duration` | Model request latency histogram {model, provider} |
| `pi.cost.total` | Estimated cost in USD {model, provider} |
| `pi.lines_of_code.count` | Lines added/removed parsed from edit patch {type} |
| `pi.commit.count` / `pi.pull_request.count` | Successful `git commit` / `gh pr create` in bash |
| `pi.active_time.total` | Seconds spent processing turns |
| `pi.compaction.count` | Compactions {reason} |

Resource: `service.name=pi-local`, `service.version`, `os.type`, `host.arch`, `pi.device_id`, `user.id`, plus custom `resource_attributes`. Every event and datapoint also carries `session.id`, `terminal.type=cli`, and `user.id`.

## Ship to ScopeDB

See [`telescope/README.md`](telescope/README.md): create tables -> `make up` -> `make verify` -> rows land in `scopedb.pi_cli.{metrics,events}`.

## Development

```bash
npm install
npm run typecheck    # tsc --noEmit
cd telescope && make preview   # Offline mapping preview from samples (requires Docker)
```
