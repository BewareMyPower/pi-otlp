#!/usr/bin/env python3
# Copyright 2026 Yunze Xu
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.

"""Reconcile and backfill pi.token.usage from local pi session files.

Sessions predate the pi-otlp extension (or ran with export disabled) have no
recorded rows. Every assistant message in ~/.pi/agent/sessions/**/*.jsonl
carries a full usage block, so token usage can be reconstructed and uploaded
through the same OTLP endpoint. Adapted from devin-metrics transcript_usage.py.
"""

import argparse
import json
import os
import platform
import re
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone

DEFAULT_SESSIONS = os.path.expanduser("~/.pi/agent/sessions")
DEFAULT_SETTINGS = os.path.expanduser("~/.pi/agent/settings.json")
DEFAULT_PI_CONFIG = os.path.expanduser("~/.pi/agent/pi-otlp.json")
DEFAULT_OTLP_ENDPOINT = "http://localhost:14318"
METRIC_NAME = "pi.token.usage"
BACKFILL_TAG = "session"
TOKEN_KINDS = ("input", "cacheRead", "cacheCreation", "reasoning", "output")


def load_env_file(path):
    values = {}
    try:
        env_file = open(path, encoding="utf-8")
    except OSError as error:
        raise SystemExit(f"cannot read {path}: {error}") from error
    with env_file:
        for line in env_file:
            line = line.strip()
            if not line or line.startswith("#"):
                continue
            if line.startswith("export "):
                line = line[len("export ") :].lstrip()
            key, separator, value = line.partition("=")
            if separator != "=":
                continue
            values[key.strip()] = value.strip().strip("'\"")
    return values


def scopedb_credentials(env_file):
    values = load_env_file(env_file)
    endpoint = (
        os.getenv("TELESCOPE_SCOPEDB_ENDPOINT")
        or os.getenv("SCOPEDB_ENDPOINT")
        or values.get("TELESCOPE_SCOPEDB_ENDPOINT")
        or values.get("SCOPEDB_ENDPOINT")
    )
    api_key = (
        os.getenv("TELESCOPE_SCOPEDB_API_KEY")
        or os.getenv("SCOPEDB_API_KEY")
        or values.get("TELESCOPE_SCOPEDB_API_KEY")
        or values.get("SCOPEDB_API_KEY")
    )
    if not endpoint or not api_key:
        raise SystemExit("set TELESCOPE_SCOPEDB_ENDPOINT and TELESCOPE_SCOPEDB_API_KEY")
    return endpoint.rstrip("/"), api_key


def install_dig_dns_fallback():
    # mDNSResponder can serve a cached negative answer while the configured DNS
    # server resolves fine; fall back to `dig` for the TCP connect address.
    real_getaddrinfo = socket.getaddrinfo

    def fallback(host, *args, **kwargs):
        try:
            return real_getaddrinfo(host, *args, **kwargs)
        except socket.gaierror:
            if not re.fullmatch(r"[A-Za-z0-9.-]+", host or ""):
                raise
            try:
                output = subprocess.check_output(["dig", "+short", host, "A"], timeout=5)
            except (OSError, subprocess.SubprocessError):
                raise
            addresses = [line for line in output.decode().split() if re.fullmatch(r"\d+\.\d+\.\d+\.\d+", line)]
            if not addresses:
                raise
            return real_getaddrinfo(addresses[0], *args, **kwargs)

    socket.getaddrinfo = fallback


def http_json(url, payload=None, headers=None, timeout=30, method=None):
    body = None if payload is None else json.dumps(payload, separators=(",", ":")).encode("utf-8")
    request = urllib.request.Request(url, data=body, method=method or ("POST" if body is not None else "GET"))
    for name, value in (headers or {}).items():
        request.add_header(name, value)
    if body is not None:
        request.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            data = response.read()
    except urllib.error.HTTPError as error:
        details = error.read().decode("utf-8", "replace").strip()
        raise SystemExit(f"request failed: HTTP {error.code}: {details}") from error
    except urllib.error.URLError as error:
        raise SystemExit(f"request failed: {error.reason}") from error
    return json.loads(data) if data else None


def run_scopeql(endpoint, api_key, statement, timeout=120):
    auth = {"Authorization": "Bearer " + api_key}
    response = http_json(
        endpoint + "/v1/statements",
        payload={"statement": statement, "format": "json"},
        headers=auth,
        timeout=timeout,
    )
    deadline = datetime.now().timestamp() + timeout
    while response.get("status") in {"pending", "running"}:
        if datetime.now().timestamp() > deadline:
            raise SystemExit("statement timed out")
        time.sleep(1)
        response = http_json(
            endpoint + "/v1/statements/" + response["statement_id"] + "?" + urllib.parse.urlencode({"format": "json"}),
            headers=auth,
            timeout=timeout,
        )
    if response.get("status") != "finished":
        message = response.get("error", {}).get("message", "unknown error")
        raise SystemExit(f"statement failed: {message}")
    return response["result_set"]["rows"]


def recorded_usage(endpoint, api_key):
    rows = run_scopeql(
        endpoint,
        api_key,
        "FROM scopedb.pi_cli.metrics WHERE metric_name = 'pi.token.usage' "
        "GROUP BY session_id, model AGGREGATE "
        "MAX(recorded_at) AS last_any, "
        "MAX(CASE datapoint_attributes['backfill']::string WHEN 'session' THEN recorded_at END) AS last_fill",
    )
    return {
        (row[0], row[1]): (parse_timestamp(row[2])[1], parse_timestamp(row[3])[1] if row[3] else None)
        for row in rows
    }


def discover_user_id(endpoint, api_key):
    rows = run_scopeql(
        endpoint,
        api_key,
        "FROM scopedb.pi_cli.metrics WHERE user_id IS NOT NULL "
        "GROUP BY user_id AGGREGATE COUNT(1) AS n ORDER BY n DESC LIMIT 1",
    )
    if not rows:
        raise SystemExit("cannot discover user.id from recorded metrics; pass --user")
    return rows[0][0]


def load_json(path):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, json.JSONDecodeError):
        return {}


def otel_resource_attributes(config_path):
    config = load_json(config_path)
    return config.get("resource_attributes", {}) or {}


def device_id(settings_path):
    return load_json(settings_path).get("deviceId")


def pi_version(settings_path):
    return load_json(settings_path).get("lastChangelogVersion", "unknown")


def parse_timestamp(value):
    match = re.match(r"^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:?\d{2})?$", value or "")
    if not match:
        return None
    fraction = (match.group(2) or "").ljust(9, "0")[:9]
    offset = (match.group(3) or "+00:00").replace("Z", "+00:00")
    if ":" not in offset:
        offset = offset[:3] + ":" + offset[3:]
    instant = datetime.fromisoformat(match.group(1) + offset)
    epoch = datetime(1970, 1, 1, tzinfo=timezone.utc)
    nanos = int((instant - epoch).total_seconds()) * 10**9 + int(fraction or 0)
    return instant.astimezone(timezone.utc), nanos


def entry_time_nanos(entry):
    # The entry timestamp is ISO 8601; the nested message timestamp is Unix ms.
    message = entry.get("message") or {}
    millis = message.get("timestamp")
    if isinstance(millis, (int, float)) and millis > 0:
        return int(millis) * 10**6
    parsed = parse_timestamp(entry.get("timestamp"))
    return parsed[1] if parsed else None


def iter_session_usage(path, since=None):
    """Yield assistant-message and standalone usage records from one session file."""
    session_id = None
    calls = []
    try:
        with open(path, encoding="utf-8") as session_file:
            for line in session_file:
                line = line.strip()
                if not line:
                    continue
                try:
                    entry = json.loads(line)
                except json.JSONDecodeError:
                    continue
                etype = entry.get("type")
                if etype == "session":
                    session_id = entry.get("id")
                    continue
                nanos = entry_time_nanos(entry)
                if etype == "message":
                    message = entry.get("message") or {}
                    if message.get("role") != "assistant":
                        continue
                    usage = message.get("usage")
                    provider = message.get("provider")
                    model = message.get("model")
                    kind = "message"
                elif etype == "usage":
                    usage = entry.get("usage")
                    provider = entry.get("provider")
                    model = entry.get("model")
                    kind = entry.get("kind") or "usage"
                else:
                    continue
                if not usage or not model or nanos is None:
                    continue
                if since is not None and nanos < since[1]:
                    continue
                calls.append(
                    {
                        "time_unix_nano": nanos,
                        "provider": provider or "unknown",
                        "model": model,
                        "kind": kind,
                        "input": int(usage.get("input") or 0),
                        "cache_read": int(usage.get("cacheRead") or 0),
                        "cache_creation": int(usage.get("cacheWrite") or 0),
                        "reasoning": int(usage.get("reasoning") or 0),
                        "output": int(usage.get("output") or 0),
                    }
                )
    except OSError:
        return None
    if session_id is None:
        # Fall back to the uuid in <timestamp>_<session-id>.jsonl
        match = re.search(r"_([0-9a-f-]{36})\.jsonl$", path)
        session_id = match.group(1) if match else os.path.basename(path)
    return {"session": session_id, "calls": calls}


def collect_usage(sessions_dir, since=None):
    sessions = []
    for root, _dirs, files in os.walk(sessions_dir):
        for name in sorted(files):
            if not name.endswith(".jsonl"):
                continue
            result = iter_session_usage(os.path.join(root, name), since=since)
            if result is not None and result["calls"]:
                sessions.append(result)
    return sessions


def fmt_tokens(value):
    if value >= 1_000_000:
        return f"{value / 1_000_000:.1f}M"
    if value >= 1_000:
        return f"{value / 1_000:.1f}K"
    return str(value)


def command_report(args):
    sessions = collect_usage(args.sessions, since=args.since)
    recorded = {}
    if not args.offline:
        endpoint, api_key = scopedb_credentials(args.env_file)
        recorded = recorded_usage(endpoint, api_key)

    header = f"{'session':<38} {'provider/model':<42} {'calls':>5} {'input':>9} {'cacheRead':>10} {'output':>9} {'recorded'}"
    print(header)
    print("-" * len(header))
    totals = [0, 0, 0, 0]
    missing = 0
    for result in sessions:
        per_model = {}
        for call in result["calls"]:
            key = (call["provider"], call["model"])
            bucket = per_model.setdefault(key, [0, 0, 0, 0])
            bucket[0] += 1
            bucket[1] += call["input"]
            bucket[2] += call["cache_read"]
            bucket[3] += call["output"]
        for (provider, model), (calls, input_, cache_read, output) in sorted(per_model.items()):
            seen = recorded.get((result["session"], model))
            if seen is None:
                mark = "MISSING"
                missing += 1
            else:
                last_any, last_fill = seen
                mark = "backfill" if last_fill == last_any else "yes"
            totals[0] += calls
            totals[1] += input_
            totals[2] += cache_read
            totals[3] += output
            print(
                f"{result['session']:<38} {provider + '/' + model:<42} {calls:>5} {fmt_tokens(input_):>9} "
                f"{fmt_tokens(cache_read):>10} {fmt_tokens(output):>9} {mark}"
            )
    print("-" * len(header))
    print(f"{'TOTAL':<38} {'':<42} {totals[0]:>5} {fmt_tokens(totals[1]):>9} {fmt_tokens(totals[2]):>10} {fmt_tokens(totals[3]):>9}")
    if not args.offline:
        print(f"\n{missing} session/model combination(s) have no recorded pi.token.usage rows")


def build_otlp_payload(result, user_id, version, extra_resource):
    attributes = [
        {"key": "service.name", "value": {"stringValue": "pi-local"}},
        {"key": "service.version", "value": {"stringValue": version}},
        {"key": "os.type", "value": {"stringValue": "macos" if platform.system() == "Darwin" else platform.system().lower()}},
        {"key": "host.arch", "value": {"stringValue": platform.machine() or "unknown"}},
        {"key": "pi.device_id", "value": {"stringValue": user_id}},
        {"key": "user.id", "value": {"stringValue": user_id}},
    ]
    for key, value in extra_resource.items():
        attributes.append({"key": key, "value": {"stringValue": str(value)}})

    data_points = []
    for call in result["calls"]:
        for kind, value in (
            ("input", call["input"]),
            ("cacheRead", call["cache_read"]),
            ("cacheCreation", call["cache_creation"]),
            ("reasoning", call["reasoning"]),
            ("output", call["output"]),
        ):
            if value <= 0:
                continue
            data_points.append(
                {
                    "startTimeUnixNano": str(call["time_unix_nano"]),
                    "timeUnixNano": str(call["time_unix_nano"]),
                    "asInt": str(value),
                    "attributes": [
                        {"key": "session.id", "value": {"stringValue": result["session"]}},
                        {"key": "terminal.type", "value": {"stringValue": "cli"}},
                        {"key": "user.id", "value": {"stringValue": user_id}},
                        {"key": "provider", "value": {"stringValue": call["provider"]}},
                        {"key": "model", "value": {"stringValue": call["model"]}},
                        {"key": "type", "value": {"stringValue": kind}},
                        {"key": "kind", "value": {"stringValue": call["kind"]}},
                        {"key": "backfill", "value": {"stringValue": BACKFILL_TAG}},
                    ],
                }
            )
    return {
        "resourceMetrics": [
            {
                "resource": {"attributes": attributes},
                "scopeMetrics": [
                    {
                        "scope": {"name": "ai.pi.local"},
                        "metrics": [
                            {
                                "name": METRIC_NAME,
                                "description": "Tokens used by model requests",
                                "unit": "tokens",
                                "sum": {
                                    "dataPoints": data_points,
                                    "aggregationTemporality": 1,
                                    "isMonotonic": True,
                                },
                            }
                        ],
                    }
                ],
            }
        ]
    }


def command_backfill(args):
    endpoint, api_key = scopedb_credentials(args.env_file)
    user_id = args.user or device_id(args.settings) or discover_user_id(endpoint, api_key)
    extra_resource = otel_resource_attributes(args.pi_config)
    sessions = collect_usage(args.sessions, since=args.since)
    recorded = recorded_usage(endpoint, api_key)

    uploaded_calls = uploaded_points = 0
    skipped = []
    for result in sessions:
        by_model = {}
        for call in result["calls"]:
            by_model.setdefault(call["model"], []).append(call)
        pending = []
        for model, calls in by_model.items():
            seen = recorded.get((result["session"], model))
            if seen is not None and not args.force:
                last_any, last_fill = seen
                if last_fill != last_any:
                    skipped.append(f"{result['session']}:{model} (recorded by extension)")
                    continue
                calls = [call for call in calls if call["time_unix_nano"] > last_any]
                if not calls:
                    skipped.append(f"{result['session']}:{model} (already backfilled)")
                    continue
            pending.extend(calls)
        if not pending:
            continue
        payload = build_otlp_payload(
            {**result, "calls": pending}, user_id, pi_version(args.settings), extra_resource
        )
        points = len(payload["resourceMetrics"][0]["scopeMetrics"][0]["metrics"][0]["sum"]["dataPoints"])
        if args.dry_run:
            print(f"dry-run: would upload {len(pending)} call(s), {points} point(s) for session {result['session']}")
            continue
        response = http_json(
            args.otlp_endpoint.rstrip("/") + "/v1/metrics",
            payload=payload,
            timeout=args.timeout,
        )
        rejected = (response or {}).get("partialSuccess", {}).get("rejectedDataPoints")
        if rejected:
            raise SystemExit(f"OTLP export partially rejected: {rejected} data point(s)")
        uploaded_calls += len(pending)
        uploaded_points += points
        print(f"uploaded {len(pending)} call(s), {points} point(s) for session {result['session']}")

    for item in skipped:
        print(f"skipped {item}")
    if args.dry_run:
        print("dry-run complete; nothing was sent")
    else:
        print(f"backfill complete: {uploaded_calls} model call(s), {uploaded_points} data point(s) sent")


def main():
    parser = argparse.ArgumentParser(
        description="Reconcile and backfill pi.token.usage from local pi session files"
    )
    subparsers = parser.add_subparsers(dest="command", required=True)

    def add_session_args(command_parser):
        command_parser.add_argument("--sessions", default=DEFAULT_SESSIONS)
        command_parser.add_argument(
            "--since",
            type=lambda v: parse_timestamp(v + "T00:00:00Z") if "T" not in v else parse_timestamp(v),
            help="only include records at or after this ISO time (or YYYY-MM-DD)",
        )
        command_parser.add_argument("--user", help="user.id/deviceId; defaults to settings.json deviceId")
        command_parser.add_argument("--settings", default=DEFAULT_SETTINGS)

    report_parser = subparsers.add_parser("report", help="print a session usage reconciliation table")
    add_session_args(report_parser)
    report_parser.add_argument("--env-file", default=".env")
    report_parser.add_argument("--offline", action="store_true", help="skip querying recorded rows")
    report_parser.set_defaults(run=command_report)

    backfill_parser = subparsers.add_parser("backfill", help="upload missing usage as OTLP metrics to Telescope")
    add_session_args(backfill_parser)
    backfill_parser.add_argument("--env-file", default=".env")
    backfill_parser.add_argument("--pi-config", default=DEFAULT_PI_CONFIG)
    backfill_parser.add_argument("--otlp-endpoint", default=DEFAULT_OTLP_ENDPOINT)
    backfill_parser.add_argument("--timeout", type=float, default=30)
    backfill_parser.add_argument("--dry-run", action="store_true")
    backfill_parser.add_argument("--force", action="store_true",
                                 help="upload even for session/model pairs already recorded")
    backfill_parser.set_defaults(run=command_backfill)

    args = parser.parse_args()
    install_dig_dns_fallback()
    args.run(args)


if __name__ == "__main__":
    main()
