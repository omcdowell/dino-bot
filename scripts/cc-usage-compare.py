#!/usr/bin/env python3
"""Claude Code bot usage per bot, per day, split by runtime (TUI vs Claude Agent SDK).

Reads each bot's Claude Code transcripts (<state>/<bot>/claude-config/projects/**/*.jsonl) and its usage ledger
(<state>/<bot>/usage.json). <state> is the daemon's Claude Code state folder: <bots root>/.cc.

The runtime of a request is the transcript's own `entrypoint` field, written by Claude Code itself: "cli" is the
TUI, "sdk-ts" / "sdk-cli" / "sdk-py" the Agent SDK. A request is one assistant message id (Claude Code writes one
record per content block of a reply; they share the id and the usage, so each id is counted once).

Per row: requests, turns (prompts that are not tool results), input, cache-read, cache-write and output tokens,
and the cache-read share of all input. Max-plan utilisation (5-hour and weekly) is only known as the ledger's
latest snapshot (rateLimits, rateLimitsAt): Claude Code reports it only with a direct claude.ai login, not
through a proxy. It is printed per bot when present.

  cc-usage-compare.py <state> [--days 7] [--bot NAME ...] [--json]
"""
import argparse
import calendar
import collections
import glob
import json
import os
import sys
import time

FIELDS = (("input", "input_tokens"), ("cache_read", "cache_read_input_tokens"), ("cache_write", "cache_creation_input_tokens"), ("output", "output_tokens"))


def runtime_of(entrypoint):
    if entrypoint == "cli":
        return "tui"
    if isinstance(entrypoint, str) and entrypoint.startswith("sdk"):
        return "sdk"
    return entrypoint or "unknown"


LOCAL_COMMAND = ("<command-name>", "<command-message>", "<local-command-stdout>", "<local-command-stderr>", "<local-command-caveat>")


def is_prompt(record):
    """A prompt from the bot's user: not a tool result, a compaction summary, a slash command's own records or the
    copy a hook writes in its place (rowSource "hook": the view mod's prompt with the chat view)."""
    if record.get("rowSource") == "hook" or record.get("isMeta") or record.get("isSidechain") or record.get("isCompactSummary"):
        return False
    content = (record.get("message") or {}).get("content")
    if isinstance(content, str):
        return not content.lstrip().startswith(LOCAL_COMMAND)
    return isinstance(content, list) and not any(isinstance(x, dict) and x.get("type") == "tool_result" for x in content)


def epoch(ts):
    try:
        return calendar.timegm(time.strptime(ts[:19], "%Y-%m-%dT%H:%M:%S"))
    except (TypeError, ValueError):
        return None


def scan(state, days, bots):
    cut = time.time() - days * 86400
    rows = collections.defaultdict(collections.Counter)  # (bot, day, runtime) -> counts
    for bot in sorted(os.listdir(state)):
        if bots and bot not in bots:
            continue
        for path in glob.glob(os.path.join(state, bot, "claude-config", "projects", "**", "*.jsonl"), recursive=True):
            if os.path.getmtime(path) < cut:
                continue
            seen = set()
            with open(path, errors="replace") as f:
                for line in f:
                    try:
                        d = json.loads(line)
                    except ValueError:
                        continue
                    t = d.get("type")
                    if t not in ("user", "assistant"):
                        continue
                    at = epoch(d.get("timestamp"))
                    if at is None or at < cut:
                        continue
                    key = (bot, time.strftime("%Y-%m-%d", time.gmtime(at)), runtime_of(d.get("entrypoint")))
                    if t == "user":
                        if is_prompt(d):
                            rows[key]["turns"] += 1
                        continue
                    m = d.get("message") or {}
                    mid = m.get("id")
                    if not mid or mid in seen or m.get("model") == "<synthetic>":
                        continue
                    seen.add(mid)
                    u = m.get("usage") or {}
                    c = rows[key]
                    c["requests"] += 1
                    for name, field in FIELDS:
                        c[name] += u.get(field) or 0
    return rows


def limits(state, bots):
    out = {}
    for path in sorted(glob.glob(os.path.join(state, "*", "usage.json"))):
        bot = os.path.basename(os.path.dirname(path))
        if bots and bot not in bots:
            continue
        try:
            d = json.load(open(path))
        except (OSError, ValueError):
            continue
        if d.get("rateLimits"):
            out[bot] = {"at": d.get("rateLimitsAt"), "limits": d["rateLimits"]}
    return out


def share(c):
    total = c["input"] + c["cache_read"] + c["cache_write"]
    return c["cache_read"] / total if total else 0.0


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("state", help="the daemon's Claude Code state folder (<bots root>/.cc)")
    ap.add_argument("--days", type=float, default=7)
    ap.add_argument("--bot", action="append", default=[])
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args()
    if not os.path.isdir(a.state):
        sys.exit(f"no such folder: {a.state}")
    rows = scan(a.state, a.days, set(a.bot))
    lim = limits(a.state, set(a.bot))
    totals = collections.defaultdict(collections.Counter)
    for (bot, day, rt), c in rows.items():
        totals[rt].update(c)
    if a.json:
        print(json.dumps({
            "days": a.days,
            "rows": [{"bot": b, "day": d, "runtime": r, **c} for (b, d, r), c in sorted(rows.items())],
            "totals": {r: dict(c) for r, c in totals.items()},
            "rateLimits": lim,
        }, indent=2))
        return
    head = f"{'bot':20}{'day':12}{'rt':5}{'req':>7}{'turns':>7}{'input':>10}{'read M':>9}{'write M':>9}{'out k':>8}{'read%':>7}"
    print(head)
    print("-" * len(head))
    for (bot, day, rt), c in sorted(rows.items()):
        if not c["requests"] and not c["turns"]:
            continue
        print(f"{bot:20}{day:12}{rt:5}{c['requests']:7}{c['turns']:7}{c['input']:10}{c['cache_read']/1e6:9.2f}{c['cache_write']/1e6:9.2f}{c['output']/1e3:8.1f}{share(c)*100:6.1f}%")
    print("-" * len(head))
    for rt, c in sorted(totals.items()):
        per = c["requests"] or 1
        print(f"{'ALL ' + rt:37}{c['requests']:7}{c['turns']:7}{c['input']:10}{c['cache_read']/1e6:9.2f}{c['cache_write']/1e6:9.2f}{c['output']/1e3:8.1f}{share(c)*100:6.1f}%"
              f"   per request: write {c['cache_write']/per/1e3:.1f}k, read {c['cache_read']/per/1e3:.1f}k")
    print()
    if lim:
        for bot, v in lim.items():
            parts = ", ".join(f"{x.get('kind')} {x.get('percentUsed')}%" + (f" (resets {x['resetsAt']})" if x.get("resetsAt") else "") for x in v["limits"])
            print(f"limits {bot}: {parts}  [as of {v['at']}]")
    else:
        print("limits: none recorded (Claude Code reports Max-plan utilisation only with a direct claude.ai login, not through a proxy)")


if __name__ == "__main__":
    main()
