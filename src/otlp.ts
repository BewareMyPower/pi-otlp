import { Metrics, type MetricAttrs, nowUnixNano, toOtlpAttributes } from "./metrics.ts";
import type { OtlpConfig } from "./config.ts";

export type Attrs = Record<string, string | number | boolean | undefined>;

const EVENT_SCOPE = "ai.pi.local.events";
const METRIC_SCOPE = "ai.pi.local";

interface LogRecord {
	timeUnixNano: string;
	body: string;
	attributes: Attrs;
}

/**
 * OTLP/HTTP JSON exporter for pi session telemetry.
 *
 * Events go to `<endpoint>` (POST, signal logs). Metrics are aggregated in
 * memory and exported as delta-temporality sums/histograms on an interval.
 * Both flush on shutdown(). Export failures are swallowed after a single
 * notification so a dead collector never interrupts the session.
 */
export class OtlpExporter {
	readonly metrics = new Metrics();
	private queue: LogRecord[] = [];
	private sequence = 0;
	private logTimer?: NodeJS.Timeout;
	private metricTimer?: NodeJS.Timeout;
	private metricFlush?: Promise<void>;
	private pendingMetrics?: unknown[];
	private failedNotified = false;

	constructor(
		private cfg: OtlpConfig,
		private resourceAttrs: Record<string, string>,
		private sharedAttrs: Attrs = {},
		private onError: (msg: string) => void = () => {},
	) {}

	get logsEnabled(): boolean {
		return !!this.cfg.logsEndpoint;
	}
	get metricsEnabled(): boolean {
		return !!this.cfg.metricsEndpoint;
	}

	start(): void {
		if (this.logsEnabled) {
			this.logTimer = setInterval(() => void this.flushLogs(), this.cfg.logExportIntervalMs);
			this.logTimer.unref();
		}
		if (this.metricsEnabled) {
			this.metricTimer = setInterval(
				() => void this.flushMetrics(),
				this.cfg.metricExportIntervalMs,
			);
			this.metricTimer.unref();
		}
	}

	event(name: string, attributes: Attrs = {}): void {
		if (!this.logsEnabled) return;
		this.queue.push({
			timeUnixNano: nowUnixNano(),
			body: name,
			attributes: {
				"event.name": name,
				"event.sequence": ++this.sequence,
				...this.sharedAttrs,
				...attributes,
			},
		});
	}

	counter(name: string, value: number, attrs: MetricAttrs = {}, unit?: string): void {
		if (this.metricsEnabled)
			this.metrics.addCounter(name, value, { ...this.sharedAttrs, ...attrs } as MetricAttrs, unit);
	}

	histogram(name: string, value: number, attrs: MetricAttrs = {}, bounds?: number[]): void {
		if (this.metricsEnabled)
			this.metrics.observe(name, value, { ...this.sharedAttrs, ...attrs } as MetricAttrs, bounds);
	}

	async flushLogs(): Promise<void> {
		if (!this.logsEnabled || this.queue.length === 0) return;
		const records = this.queue;
		this.queue = [];
		const payload = {
			resourceLogs: [
				{
					resource: { attributes: toOtlpAttributes(this.resourceAttrs) },
					scopeLogs: [
						{
							scope: { name: EVENT_SCOPE },
							logRecords: records.map((r) => ({
								timeUnixNano: r.timeUnixNano,
								observedTimeUnixNano: r.timeUnixNano,
								severityNumber: 9, // INFO
								severityText: "INFO",
								eventName: r.body,
								body: { stringValue: r.body },
								attributes: toOtlpAttributes(r.attributes),
							})),
						},
					],
				},
			],
		};
		try {
			await this.post(this.cfg.logsEndpoint!, this.cfg.logsHeaders, payload);
		} catch (e) {
			// Re-queue a bounded number of records for the next flush.
			this.queue.unshift(...records.slice(-1000));
			this.noteFailure(`pi-otlp: logs export failed: ${errMsg(e)}`);
		}
	}

	async flushMetrics(): Promise<void> {
		if (this.metricFlush) return this.metricFlush;
		if (!this.metricsEnabled || (!this.pendingMetrics && this.metrics.empty)) return;
		const metrics = this.pendingMetrics ??= this.metrics.collect();
		const payload = {
			resourceMetrics: [
				{
					resource: { attributes: toOtlpAttributes(this.resourceAttrs) },
					scopeMetrics: [{ scope: { name: METRIC_SCOPE }, metrics }],
				},
			],
		};
		this.metricFlush = this.post(this.cfg.metricsEndpoint!, this.cfg.metricsHeaders, payload)
			.then(
				() => { this.pendingMetrics = undefined; },
				(e) => { this.noteFailure(`pi-otlp: metrics export failed: ${errMsg(e)}`); },
			)
			.finally(() => { this.metricFlush = undefined; });
		return this.metricFlush;
	}

	async shutdown(): Promise<void> {
		if (this.logTimer) clearInterval(this.logTimer);
		if (this.metricTimer) clearInterval(this.metricTimer);
		await Promise.allSettled([this.flushLogs(), this.drainMetrics()]);
	}

	private async drainMetrics(): Promise<void> {
		if (!this.metricsEnabled) return;
		await this.metricFlush;
		let retries = 1;
		while (this.pendingMetrics || !this.metrics.empty) {
			await this.flushMetrics();
			if (this.pendingMetrics && retries-- === 0) break;
		}
	}

	private async post(url: string, headers: Record<string, string>, body: unknown) {
		const res = await fetch(url, {
			method: "POST",
			headers: { "content-type": "application/json", ...headers },
			body: JSON.stringify(body),
			signal: AbortSignal.timeout(this.cfg.timeoutMs),
		});
		if (!res.ok) throw new Error(`HTTP ${res.status}`);
	}

	private noteFailure(msg: string): void {
		if (this.failedNotified) return;
		this.failedNotified = true;
		this.onError(msg);
	}
}

function errMsg(e: unknown): string {
	return e instanceof Error ? e.message : String(e);
}
