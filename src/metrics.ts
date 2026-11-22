type Primitive = string | number | boolean;
export type MetricAttrs = Record<string, Primitive>;

interface CounterPoint {
	name: string;
	unit?: string;
	value: number;
	attrs: MetricAttrs;
	isDouble: boolean;
}

interface HistogramPoint {
	name: string;
	unit?: string;
	attrs: MetricAttrs;
	bounds: number[];
	bucketCounts: number[];
	sum: number;
	count: number;
}

const key = (name: string, attrs: MetricAttrs) =>
	name + "" + JSON.stringify(Object.keys(attrs).sort().map((k) => [k, attrs[k]]));

/** In-memory delta-temporality metric aggregation. */
export class Metrics {
	private counters = new Map<string, CounterPoint>();
	private histograms = new Map<string, HistogramPoint>();
	private startTimeUnixNano = nowUnixNano();

	addCounter(name: string, value: number, attrs: MetricAttrs = {}, unit?: string): void {
		const k = key(name, attrs);
		const existing = this.counters.get(k);
		if (existing) {
			existing.value += value;
		} else {
			this.counters.set(k, {
				name,
				unit,
				value,
				attrs,
				isDouble: !Number.isInteger(value),
			});
		}
	}

	observe(name: string, value: number, attrs: MetricAttrs = {}, bounds: number[] = []): void {
		const k = key(name, attrs);
		let h = this.histograms.get(k);
		if (!h) {
			h = {
				name,
				unit: "ms",
				attrs,
				bounds,
				bucketCounts: new Array(bounds.length + 1).fill(0),
				sum: 0,
				count: 0,
			};
			this.histograms.set(k, h);
		}
		let bucket = h.bounds.findIndex((b) => value <= b);
		if (bucket === -1) bucket = h.bounds.length;
		h.bucketCounts[bucket]++;
		h.sum += value;
		h.count++;
	}

	get empty(): boolean {
		return this.counters.size === 0 && this.histograms.size === 0;
	}

	/** Build OTLP JSON metric entries and reset all points (delta temporality). */
	collect(): unknown[] {
		const timeUnixNano = nowUnixNano();
		const startTimeUnixNano = this.startTimeUnixNano;
		const metrics: unknown[] = [];

		const byName = new Map<string, CounterPoint[]>();
		for (const c of this.counters.values()) {
			const list = byName.get(c.name) ?? [];
			list.push(c);
			byName.set(c.name, list);
		}
		for (const [name, points] of byName) {
			metrics.push({
				name,
				unit: points[0].unit ?? "1",
				sum: {
					aggregationTemporality: 1, // AGGREGATION_TEMPORALITY_DELTA
					isMonotonic: true,
					dataPoints: points.map((p) => ({
						attributes: toOtlpAttributes(p.attrs),
						startTimeUnixNano,
						timeUnixNano,
						...(p.isDouble
							? { asDouble: p.value }
							: { asInt: String(Math.trunc(p.value)) }),
					})),
				},
			});
		}

		const histByName = new Map<string, HistogramPoint[]>();
		for (const h of this.histograms.values()) {
			const list = histByName.get(h.name) ?? [];
			list.push(h);
			histByName.set(h.name, list);
		}
		for (const [name, points] of histByName) {
			metrics.push({
				name,
				unit: points[0].unit ?? "ms",
				histogram: {
					aggregationTemporality: 1,
					dataPoints: points.map((p) => ({
						attributes: toOtlpAttributes(p.attrs),
						startTimeUnixNano,
						timeUnixNano,
						count: String(p.count),
						sum: p.sum,
						bucketCounts: p.bucketCounts.map(String),
						explicitBounds: p.bounds,
					})),
				},
			});
		}

		this.counters.clear();
		this.histograms.clear();
		this.startTimeUnixNano = timeUnixNano;
		return metrics;
	}
}

export function nowUnixNano(): string {
	return String(BigInt(Date.now()) * 1_000_000n);
}

export function toOtlpAttributes(
	attrs: Record<string, Primitive | undefined>,
): { key: string; value: Record<string, unknown> }[] {
	const out: { key: string; value: Record<string, unknown> }[] = [];
	for (const [k, v] of Object.entries(attrs)) {
		if (v === undefined) continue;
		let value: Record<string, unknown>;
		if (typeof v === "boolean") value = { boolValue: v };
		else if (typeof v === "number")
			value = Number.isInteger(v) ? { intValue: String(v) } : { doubleValue: v };
		else value = { stringValue: v };
		out.push({ key: k, value });
	}
	return out;
}
