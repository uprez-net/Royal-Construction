#!/usr/bin/env python3
"""Hermes's client for the owner-calls service on this server.

Standard library only. Talks to the service's local API (loopback, bearer
token) and prints its JSON answer.

Exit codes: 0 done; 1 refused (read "refusal"); 2 the request may not have
reached the service, so check with `list` or `get` before trying again.

The token comes from OWNER_CALLS_API_TOKEN, or the file the deploy writes
(~/services/royal-owner-calls/shared/api-token). The URL from OWNER_CALLS_API_URL,
default http://127.0.0.1:8650/v1.
"""

import argparse
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request

DEFAULT_URL = "http://127.0.0.1:8650/v1"
TOKEN_FILE = os.path.expanduser("~/services/royal-owner-calls/shared/api-token")
TIMEOUT_SECONDS = 60


def fail(message, code=2):
    print(json.dumps({"ok": False, "refusal": message}, indent=2))
    sys.exit(code)


def token():
    value = os.environ.get("OWNER_CALLS_API_TOKEN", "").strip()
    if value:
        return value
    try:
        with open(TOKEN_FILE, encoding="utf-8") as handle:
            value = handle.read().strip()
    except OSError:
        value = ""
    if not value:
        fail(
            "No API token: the owner-calls service is not set up on this server "
            "(OWNER_CALLS_API_TOKEN in its shared/.env, then a redeploy).",
            1,
        )
    return value


def call(method, path, body=None):
    base = os.environ.get("OWNER_CALLS_API_URL", DEFAULT_URL).rstrip("/")
    data = json.dumps(body).encode("utf-8") if body is not None else None
    request = urllib.request.Request(
        f"{base}{path}",
        data=data,
        method=method,
        headers={
            "Accept": "application/json",
            "Authorization": f"Bearer {token()}",
            **({"Content-Type": "application/json"} if data else {}),
        },
    )
    try:
        with urllib.request.urlopen(request, timeout=TIMEOUT_SECONDS) as response:
            payload = json.loads(response.read().decode("utf-8") or "{}")
            print(json.dumps(payload, indent=2, ensure_ascii=False))
            sys.exit(0)
    except urllib.error.HTTPError as error:
        try:
            payload = json.loads(error.read().decode("utf-8") or "{}")
        except ValueError:
            payload = {"ok": False, "refusal": f"HTTP {error.code}"}
        print(json.dumps(payload, indent=2, ensure_ascii=False))
        # A 5xx may have happened; a 4xx was refused and nothing was done.
        sys.exit(2 if error.code >= 500 else 1)
    except (urllib.error.URLError, TimeoutError, OSError) as error:
        fail(
            "Could not reach the owner-calls service; it may or may not have "
            f"acted ({error.__class__.__name__}). Check with `list` or `get` "
            "before trying again."
        )


def quoted(value):
    return urllib.parse.quote(value, safe="")


def main():
    parser = argparse.ArgumentParser(description="Royal owner calls")
    commands = parser.add_subparsers(dest="command", required=True)

    schedule = commands.add_parser("schedule", help="ring the owner now or later")
    schedule.add_argument(
        "--json",
        help="the call as a JSON object; read from stdin when left out",
    )
    get = commands.add_parser("get", help="one owner call")
    get.add_argument("owner_call_id")
    commands.add_parser("list", help="calls still to ring, and recent ones")
    cancel = commands.add_parser("cancel", help="cancel a call not yet rung")
    cancel.add_argument("owner_call_id")
    handoffs = commands.add_parser("handoffs", help="outstanding post-call handoffs")
    handoffs.add_argument("--cursor")
    handoff = commands.add_parser("handoff", help="one post-call handoff")
    handoff.add_argument("handoff_id")
    resolve = commands.add_parser("resolve", help="close a handoff without a callback")
    resolve.add_argument("handoff_id")
    resolve.add_argument("--revision", type=int, required=True)
    resolve.add_argument("--resolution", required=True)

    args = parser.parse_args()
    if args.command == "schedule":
        raw = args.json if args.json is not None else sys.stdin.read()
        try:
            body = json.loads(raw)
        except ValueError as error:
            fail(f"--json is not valid JSON: {error}", 1)
        if not isinstance(body, dict):
            fail("--json must be a JSON object.", 1)
        call("POST", "/owner-calls", body)
    elif args.command == "get":
        call("GET", f"/owner-calls/{quoted(args.owner_call_id)}")
    elif args.command == "list":
        call("GET", "/owner-calls")
    elif args.command == "cancel":
        call("POST", f"/owner-calls/{quoted(args.owner_call_id)}/cancel")
    elif args.command == "handoffs":
        query = f"?cursor={quoted(args.cursor)}" if args.cursor else ""
        call("GET", f"/handoffs{query}")
    elif args.command == "handoff":
        call("GET", f"/handoffs/{quoted(args.handoff_id)}")
    elif args.command == "resolve":
        call(
            "POST",
            f"/handoffs/{quoted(args.handoff_id)}/resolve",
            {"handoff_revision": args.revision, "resolution": args.resolution},
        )


if __name__ == "__main__":
    main()
