import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface OtlpConfig {
	enabled: boolean;
	logsEndpoint?: string;
	metricsEndpoint?: string;
	logsHeaders: Record<string, string>;
	metricsHeaders: Record<string, string>;
	resourceAttributes: Record<string, string>;
	timeoutMs: number;
	logExportIntervalMs: number;
	metricExportIntervalMs: number;
	logUserPrompts: boolean;
	logToolDetails: boolean;
}

interface FileConfig {
	enabled?: boolean;
	endpoint?: string;
	logs_endpoint?: string;
	metrics_endpoint?: string;
	headers?: Record<string, string>;
	logs_headers?: Record<string, string>;
	metrics_headers?: Record<string, string>;
	resource_attributes?: Record<string, string>;
	timeout_ms?: number;
	log_export_interval_ms?: number;
	metric_export_interval_ms?: number;
	disable_user_prompt_logging?: boolean;
	disable_tool_logging?: boolean;
}

export const CONFIG_FILE = join(homedir(), ".pi", "agent", "pi-otlp.json");
export const SETTINGS_FILE = join(homedir(), ".pi", "agent", "settings.json");

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

function readJsonFile<T>(path: string): T | undefined {
	try {
		if (!existsSync(path)) return undefined;
		return JSON.parse(readFileSync(path, "utf8")) as T;
	} catch {
		return undefined;
	}
}

function parseHeaders(raw: string | undefined): Record<string, string> {
	const out: Record<string, string> = {};
	if (!raw) return out;
	for (const pair of raw.split(",")) {
		const eq = pair.indexOf("=");
		if (eq <= 0) continue;
		const name = pair.slice(0, eq).trim();
		const value = pair.slice(eq + 1).trim();
		if (!name) continue;
		try {
			out[name] = decodeURIComponent(value);
		} catch {
			out[name] = value;
		}
	}
	return out;
}

function envTimeout(key: string): number | undefined {
	const raw = process.env[key];
	if (!raw) return undefined;
	const ms = Number(raw);
	return Number.isFinite(ms) ? clamp(ms, 1000, 60000) : undefined;
}

function envFlagDisabled(...keys: string[]): boolean {
	for (const key of keys) {
		const v = process.env[key]?.toLowerCase();
		if (v === "0" || v === "false" || v === "no") return true;
	}
	return false;
}

/**
 * Resolve exporter configuration.
 *
 * Sources, lowest to highest precedence for a given signal:
 *   shared config `endpoint` -> signal config -> shared env var -> signal env var.
 *
 * Either a config file entry or an env var alone activates export. At least one
 * resolved endpoint is required for the exporter to do anything.
 */
export function resolveConfig(env: NodeJS.ProcessEnv = process.env): OtlpConfig {
	const file = readJsonFile<FileConfig>(CONFIG_FILE) ?? {};

	const sharedEndpoint = env.OTEL_EXPORTER_OTLP_ENDPOINT ?? file.endpoint;
	const sharedHeaders = {
		...(file.headers ?? {}),
		...parseHeaders(env.OTEL_EXPORTER_OTLP_HEADERS),
	};

	// A shared base endpoint gets the signal path appended; signal-specific
	// endpoints are complete URLs used as-is.
	const logsEndpoint =
		env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT ??
		file.logs_endpoint ??
		(sharedEndpoint ? sharedEndpoint.replace(/\/$/, "") + "/v1/logs" : undefined);
	const metricsEndpoint =
		env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT ??
		file.metrics_endpoint ??
		(sharedEndpoint ? sharedEndpoint.replace(/\/$/, "") + "/v1/metrics" : undefined);

	const logsHeaders = {
		...sharedHeaders,
		...(file.logs_headers ?? {}),
		...(env.OTEL_EXPORTER_OTLP_LOGS_HEADERS
			? parseHeaders(env.OTEL_EXPORTER_OTLP_LOGS_HEADERS)
			: {}),
	};
	const metricsHeaders = {
		...sharedHeaders,
		...(file.metrics_headers ?? {}),
		...(env.OTEL_EXPORTER_OTLP_METRICS_HEADERS
			? parseHeaders(env.OTEL_EXPORTER_OTLP_METRICS_HEADERS)
			: {}),
	};

	const timeoutMs =
		envTimeout("OTEL_EXPORTER_OTLP_TIMEOUT") ??
		clamp(file.timeout_ms ?? 10000, 1000, 60000);

	// Env flags can only disable content logging, never re-enable it.
	const logUserPrompts =
		file.disable_user_prompt_logging === true
			? false
			: !envFlagDisabled("OTEL_LOG_USER_PROMPTS");
	const logToolDetails =
		file.disable_tool_logging === true ? false : !envFlagDisabled("OTEL_LOG_TOOL_DETAILS");

	return {
		enabled: file.enabled !== false,
		logsEndpoint,
		metricsEndpoint,
		logsHeaders,
		metricsHeaders,
		resourceAttributes: file.resource_attributes ?? {},
		timeoutMs,
		logExportIntervalMs: clamp(file.log_export_interval_ms ?? 5000, 1000, 60000),
		metricExportIntervalMs: clamp(file.metric_export_interval_ms ?? 60000, 1000, 3600000),
		logUserPrompts,
		logToolDetails,
	};
}

/** Read pi's stable device id for resource attribution. */
export function readDeviceId(): string | undefined {
	const settings = readJsonFile<{ deviceId?: string }>(SETTINGS_FILE);
	return settings?.deviceId;
}
