#!/usr/bin/env python3
"""Localhost hotkey bridge for poe2-one-key-teleport.user.js.

Listens for a global OS hotkey (even when Firefox/Chrome is in the background)
and wakes up the userscript's long-poll endpoint on http://127.0.0.1:47821.

You can also trigger actions from any external hotkey tool (AutoHotkey,
Hammerspoon, Stream Deck, etc.) via:
    curl -X POST "http://127.0.0.1:47821/trigger?action=travel"
    curl -X POST "http://127.0.0.1:47821/trigger?action=wait"

Usage:
    python3 poe2_hotkey_bridge.py                                # default: f2=travel, f3=wait
    python3 poe2_hotkey_bridge.py --travel-key f2 --wait-key f4  # custom keys
    python3 poe2_hotkey_bridge.py --http-only                    # no pynput needed; use POST /trigger
"""

from __future__ import annotations

import argparse
import json
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

HOST = "127.0.0.1"
PORT = 47821
POLL_WAIT_SECONDS = 25.0
VALID_ACTIONS = ("travel", "wait")


class TriggerHub:
    def __init__(self, cooldown_seconds: float = 0.35) -> None:
        self._cond = threading.Condition()
        self._seq = 0
        self._action: str | None = None
        self._last_trigger_by_action: dict[str, float] = {}
        self._cooldown_seconds = cooldown_seconds

    def current_state(self) -> tuple[int, str | None]:
        with self._cond:
            return self._seq, self._action

    def trigger(self, action: str = "travel") -> tuple[bool, int, str]:
        if action not in VALID_ACTIONS:
            raise ValueError(f"invalid action: {action}")
        with self._cond:
            now = time.monotonic()
            last = self._last_trigger_by_action.get(action)
            if last is not None and now - last < self._cooldown_seconds:
                return False, self._seq, action
            self._last_trigger_by_action[action] = now
            self._seq += 1
            self._action = action
            self._cond.notify_all()
            return True, self._seq, action

    def wait_for_next(self, since: int, timeout_seconds: float) -> tuple[int, str | None]:
        deadline = time.monotonic() + timeout_seconds
        with self._cond:
            while self._seq <= since:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    break
                self._cond.wait(timeout=remaining)
            return self._seq, self._action


def make_handler(hub: TriggerHub) -> type[BaseHTTPRequestHandler]:
    class BridgeHandler(BaseHTTPRequestHandler):
        def _send_json(self, status: int, payload: dict[str, object]) -> None:
            body = json.dumps(payload).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self) -> None:
            parsed = urlparse(self.path)
            if parsed.path != "/poll":
                self._send_json(404, {"error": "not_found"})
                return

            params = parse_qs(parsed.query)
            if "init" in params:
                seq, action = hub.current_state()
                self._send_json(200, {"seq": seq, "action": action})
                return

            try:
                since = int(params.get("since", ["0"])[0])
            except ValueError:
                self._send_json(400, {"error": "invalid_since"})
                return

            seq, action = hub.wait_for_next(since, POLL_WAIT_SECONDS)
            self._send_json(200, {"seq": seq, "action": action})

        def do_POST(self) -> None:
            parsed = urlparse(self.path)
            if parsed.path != "/trigger":
                self._send_json(404, {"error": "not_found"})
                return

            params = parse_qs(parsed.query)
            action = params.get("action", ["travel"])[0].strip().lower()
            if action not in VALID_ACTIONS:
                self._send_json(400, {"error": "invalid_action"})
                return

            fired, seq, action = hub.trigger(action)
            if fired:
                print(f"[bridge] triggered '{action}' #{seq}", flush=True)
            self._send_json(200, {"triggered": fired, "seq": seq, "action": action})

        def log_message(self, format: str, *args: object) -> None:
            return

    return BridgeHandler


def start_hotkey_listener(travel_key: str, wait_key: str, hub: TriggerHub) -> object:
    try:
        from pynput import keyboard
    except ImportError as exc:
        raise SystemExit(
            "pynput is required for global hotkeys (install with `pip install pynput` "
            "or run with `--http-only` and trigger POST /trigger from AutoHotkey/Hammerspoon)."
        ) from exc

    def build_matcher(key_name: str):
        target_name = key_name.strip().lower()
        target_special = getattr(keyboard.Key, target_name, None)

        def matches(key: object) -> bool:
            if target_special is not None:
                return key == target_special
            char = getattr(key, "char", None)
            return isinstance(char, str) and char.lower() == target_name

        return matches

    bindings = [
        ("travel", travel_key, build_matcher(travel_key)),
        ("wait", wait_key, build_matcher(wait_key)),
    ]

    def on_press(key: object) -> None:
        for action, key_name, matches in bindings:
            if matches(key):
                fired, seq, _ = hub.trigger(action)
                if fired:
                    print(f"[bridge] hotkey '{key_name}' -> {action} #{seq}", flush=True)
                return

    listener = keyboard.Listener(on_press=on_press)
    listener.daemon = True
    listener.start()
    return listener


def main() -> None:
    parser = argparse.ArgumentParser(description="PoE2 trade one-key teleport hotkey bridge")
    parser.add_argument("--host", default=HOST)
    parser.add_argument("--port", type=int, default=PORT)
    parser.add_argument("--travel-key", default="f2", help="Global hotkey for Travel now (default: f2)")
    parser.add_argument("--wait-key", default="f3", help="Global hotkey for Wait-for-Next toggle (default: f3)")
    parser.add_argument(
        "--http-only",
        action="store_true",
        help="Skip pynput keyboard hook; trigger via POST /trigger instead",
    )
    args = parser.parse_args()

    hub = TriggerHub()
    if not args.http_only:
        start_hotkey_listener(args.travel_key, args.wait_key, hub)
        print(
            f"[bridge] listening for global keys: travel='{args.travel_key}', wait='{args.wait_key}'",
            flush=True,
        )

    server = ThreadingHTTPServer((args.host, args.port), make_handler(hub))
    print(f"[bridge] HTTP server on http://{args.host}:{args.port} (Ctrl+C to stop)", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
