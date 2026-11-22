import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readDeviceId, resolveConfig, type OtlpConfig } from "./config.ts";
import { OtlpExporter } from "./otlp.ts";

const TOOL_DURATION_BOUNDS_MS = [
	5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000,
];

interface PendingToolCall {
	toolName: string;
	input: unknown;
}

interface SessionTelemetry {
	exporter: OtlpExporter;
	cfg: OtlpConfig;
	promptId?: string;
	pendingTools: Map<string, PendingToolCall>;
	turnStartedAt?: number;
	activeMs: number;
}

export default function (pi: ExtensionAPI) {
	let t: SessionTelemetry | undefined;

	function emit(name: string, attrs: Parameters<OtlpExporter["event"]>[1] = {}) {
		t?.exporter.event(name, attrs);
	}

	function sessionId(ctx: ExtensionContext): string {
		return ctx.sessionManager.getSessionId() ?? ctx.sessionManager.getSessionFile() ?? "unknown";
	}

	pi.on("session_start", async (event, ctx) => {
		const cfg = resolveConfig();
		if (!cfg.enabled || (!cfg.logsEndpoint && !cfg.metricsEndpoint)) return;

		const deviceId = readDeviceId();
		const exporter = new OtlpExporter(
			cfg,
			{
				"service.name": "pi-local",
				"service.version": piVersion(),
				"os.type": process.platform,
				"host.arch": process.arch,
				...(deviceId ? { "pi.device_id": deviceId, "user.id": deviceId } : {}),
				...cfg.resourceAttributes,
			},
			{
				"session.id": sessionId(ctx),
				"terminal.type": "cli",
				...(deviceId ? { "user.id": deviceId } : {}),
			},
			(msg) => {
				if (ctx.hasUI) ctx.ui.notify(msg, "warning");
			},
		);
		t = { exporter, cfg, pendingTools: new Map(), activeMs: 0 };
		exporter.start();
		emit("session_start", { start_type: event.reason });
		exporter.counter("pi.session.count", 1, { start_type: event.reason });
	});

	pi.on("session_shutdown", async (event) => {
		if (!t) return;
		emit("session_end", { reason: event.reason });
		await t.exporter.shutdown();
		t = undefined;
	});

	pi.on("input", async (event) => {
		if (!t) return;
		const promptId = randomUUID();
		t.promptId = promptId;
		emit("user_prompt", {
			"prompt.id": promptId,
			prompt_length: event.text.length,
			source: event.source,
			...(event.streamingBehavior
				? { streaming_behavior: event.streamingBehavior }
				: {}),
			...(t.cfg.logUserPrompts ? { prompt: event.text } : {}),
		});
		return { action: "continue" };
	});

	pi.on("before_agent_start", async (event) => {
		if (!t) return;
		// Runs started by extension custom messages have no `input` event.
		if (!t.promptId) t.promptId = randomUUID();
	});

	pi.on("turn_start", async () => {
		if (t) t.turnStartedAt = Date.now();
	});

	pi.on("turn_end", async () => {
		if (!t || t.turnStartedAt === undefined) return;
		const ms = Date.now() - t.turnStartedAt;
		t.turnStartedAt = undefined;
		t.activeMs += ms;
		t.exporter.counter("pi.active_time.total", ms / 1000, { type: "cli" }, "s");
	});

	pi.on("message_end", async (event) => {
		const msg = event.message as Record<string, unknown>;
		if (!t || msg.role !== "assistant") return;

		const usage = (msg.usage ?? {}) as {
			input?: number;
			output?: number;
			cacheRead?: number;
			cacheWrite?: number;
			reasoning?: number;
			cost?: { total?: number };
		};
		const model = (msg.model as string) ?? "unknown";
		const provider = (msg.provider as string) ?? "unknown";
		const durationMs = msg.durationMs as number | undefined;
		const stopReason = msg.stopReason as string | undefined;
		const common = {
			"prompt.id": t.promptId ?? "unknown",
			model,
			provider,
			...(durationMs !== undefined ? { duration_ms: durationMs } : {}),
		};

		if (stopReason === "error" || stopReason === "aborted") {
			emit("api_error", {
				...common,
				error: (msg.errorMessage as string) ?? stopReason,
				error_kind: stopReason,
			});
		} else {
			emit("api_request", {
				...common,
				...(msg.responseId ? { request_id: msg.responseId as string } : {}),
				input_tokens: usage.input ?? 0,
				output_tokens: usage.output ?? 0,
				cache_read_tokens: usage.cacheRead ?? 0,
				cache_creation_tokens: usage.cacheWrite ?? 0,
				reasoning_tokens: usage.reasoning ?? 0,
				...(usage.cost?.total !== undefined ? { cost_total: usage.cost.total } : {}),
			});
		}

		const response = textOf(msg);
		if (response.length > 0) {
			emit("assistant_response", {
				...common,
				response_length: response.length,
				...(t.cfg.logUserPrompts ? { response } : {}),
			});
		}

		for (const [type, count] of Object.entries({
			input: usage.input ?? 0,
			output: usage.output ?? 0,
			cacheRead: usage.cacheRead ?? 0,
			cacheCreation: usage.cacheWrite ?? 0,
			reasoning: usage.reasoning ?? 0,
		})) {
			if (count > 0)
				t.exporter.counter("pi.token.usage", count, { model, provider, type });
		}
		const cost = usage.cost as Record<string, number> | undefined;
		if (cost?.total) t.exporter.counter("pi.cost.total", cost.total, { model, provider }, "usd");

		if (durationMs !== undefined)
			t.exporter.histogram(
				"pi.model.request.duration",
				durationMs,
				{ model, provider },
				[100, 250, 500, 1000, 2500, 5000, 10000, 30000, 60000, 120000],
			);
	});

	pi.on("tool_call", async (event) => {
		if (!t) return;
		t.pendingTools.set(event.toolCallId, {
			toolName: event.toolName,
			input: event.input,
		});
		emit("tool_decision", {
			"prompt.id": t.promptId ?? "unknown",
			tool_name: event.toolName,
			tool_use_id: event.toolCallId,
			tool_source: "builtin",
			decision: "accepted",
			source: "config",
		});
	});

	pi.on("tool_execution_end", async (event) => {
		if (!t) return;
		const pending = t.pendingTools.get(event.toolCallId);
		t.pendingTools.delete(event.toolCallId);

		const input = pending?.input;
		const inputSize = input === undefined ? 0 : sizeOf(input);
		const resultSize = sizeOf((event.result as { content?: unknown })?.content);
		const success = !event.isError;

		emit("tool_result", {
			"prompt.id": t.promptId ?? "unknown",
			tool_name: event.toolName,
			tool_use_id: event.toolCallId,
			success,
			...(event.durationMs !== undefined ? { duration_ms: event.durationMs } : {}),
			tool_input_size_bytes: inputSize,
			tool_result_size_bytes: resultSize,
			...(event.isError ? { error_type: "tool_error" } : {}),
			...(t.cfg.logToolDetails
				? {
						...(input !== undefined ? { tool_input: JSON.stringify(input) } : {}),
						...(event.isError
							? { error: resultText(event.result).slice(0, 2000) }
							: {}),
					}
				: {}),
		});

		t.exporter.counter("pi.tool.call.count", 1, {
			tool_name: event.toolName,
			result: success ? "success" : "error",
		});
		if (event.durationMs !== undefined)
			t.exporter.histogram(
				"pi.tool.duration",
				event.durationMs,
				{ tool_name: event.toolName },
				TOOL_DURATION_BOUNDS_MS,
			);

		if (!success) return;
		if (event.toolName === "edit") countDiffLines(event.result);
		if (event.toolName === "bash" || event.toolName === "powershell") {
			const command = (input as { command?: string } | undefined)?.command ?? "";
			if (/(^|&&|\|\||;|\|)\s*git\s+commit\b/.test(command))
				t.exporter.counter("pi.commit.count", 1);
			if (/\b(gh\s+pr\s+create|glab\s+mr\s+create)\b/.test(command))
				t.exporter.counter("pi.pull_request.count", 1);
		}
	});

	pi.on("session_compact", async (event) => {
		const entry = event.compactionEntry as
			| { tokensBefore?: number; summary?: string }
			| undefined;
		emit("compaction", {
			"prompt.id": t?.promptId ?? "unknown",
			reason: event.reason,
			...(entry?.tokensBefore !== undefined ? { tokens_before: entry.tokensBefore } : {}),
			...(entry?.summary !== undefined ? { summary_length: entry.summary.length } : {}),
		});
		t?.exporter.counter("pi.compaction.count", 1, { reason: event.reason });
	});

	pi.on("model_select", async (event) => {
		emit("model_change", {
			provider: event.model.provider,
			model: event.model.id,
			source: event.source,
		});
	});

	pi.on("thinking_level_select", async (event) => {
		emit("thinking_level_change", {
			level: event.level,
			...(event.previousLevel ? { previous_level: event.previousLevel } : {}),
		});
	});

	function countDiffLines(result: unknown) {
		const patch = (result as { details?: { patch?: string } } | undefined)?.details?.patch;
		if (!patch || !t) return;
		let added = 0;
		let removed = 0;
		for (const line of patch.split("\n")) {
			if (line.startsWith("+++") || line.startsWith("---")) continue;
			if (line.startsWith("+")) added++;
			else if (line.startsWith("-")) removed++;
		}
		if (added) t.exporter.counter("pi.lines_of_code.count", added, { type: "added" });
		if (removed)
			t.exporter.counter("pi.lines_of_code.count", removed, { type: "removed" });
	}
}

function sizeOf(value: unknown): number {
	if (value === undefined || value === null) return 0;
	try {
		return JSON.stringify(value).length;
	} catch {
		return 0;
	}
}

function textOf(message: Record<string, unknown>): string {
	const content = message.content;
	if (!Array.isArray(content)) return typeof content === "string" ? content : "";
	return content
		.filter((b): b is { type: string; text: string } => b?.type === "text")
		.map((b) => b.text)
		.join("");
}

function resultText(result: unknown): string {
	const content = (result as { content?: unknown } | undefined)?.content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((b): b is { type: string; text: string } => b?.type === "text")
		.map((b) => b.text)
		.join("\n");
}

function piVersion(): string {
	try {
		const req = createRequire(import.meta.url);
		const pkg = req("@earendil-works/pi-coding-agent/package.json") as {
			version?: string;
		};
		return pkg.version ?? "unknown";
	} catch {
		return "unknown";
	}
}
