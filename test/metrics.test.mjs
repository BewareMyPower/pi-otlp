import assert from "node:assert/strict";
import test from "node:test";
import { OtlpExporter } from "../src/otlp.ts";

function metricsExporter() {
	return new OtlpExporter({ metricsEndpoint: "http://collector.invalid/v1/metrics", timeoutMs: 1000 }, {});
}

test("shutdown retries the in-flight delta before exporting observations made during the request", async (t) => {
	const requests = [];
	const first = Promise.withResolvers();
	t.mock.method(globalThis, "fetch", async (_, { body }) => {
		requests.push(JSON.parse(body).resourceMetrics[0].scopeMetrics[0].metrics);
		return requests.length === 1 ? first.promise : new Response(null, { status: 200 });
	});
	const exporter = metricsExporter();
	exporter.counter("active", 1);
	exporter.counter("active", 0.25);
	exporter.histogram("duration", 25, {}, [10, 100]);
	const flush = exporter.flushMetrics();
	exporter.counter("active", 2);
	const shutdown = exporter.shutdown();
	first.resolve(new Response(null, { status: 503 }));
	await Promise.all([flush, shutdown]);

	assert.equal(requests.length, 3);
	assert.deepEqual(requests[1], requests[0]);
	const original = requests[1][0].sum.dataPoints[0];
	assert.equal(original.asDouble, 1.25);
	assert.deepEqual(requests[1][1].histogram.dataPoints[0].bucketCounts, ["0", "1", "0"]);
	const next = requests[2][0].sum.dataPoints[0];
	assert.equal(next.asInt, "2");
	assert.equal(next.startTimeUnixNano, original.timeUnixNano);
});

test("shutdown makes a bounded retry when the collector stays unavailable", async (t) => {
	const fetch = t.mock.method(globalThis, "fetch", async () => { throw new TypeError("offline"); });
	const exporter = metricsExporter();
	exporter.counter("sessions", 1);
	await exporter.shutdown();
	assert.equal(fetch.mock.callCount(), 2);
});
