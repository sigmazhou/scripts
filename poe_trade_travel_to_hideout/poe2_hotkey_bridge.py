#!/usr/bin/env python3
"""Localhost hotkey bridge for poe2-one-key-teleport.user.js.

Listens for a global OS hotkey (even when Firefox/Chrome is in the background)
and wakes up the userscript's long-poll endpoint on http://127.0.0.1:47821.

You can also trigger a teleport from any external hotkey tool (AutoHotkey,
Hammerspoon, Stream Deck, etc.) via:
    curl -X POST http://127.0.0.1:47821/trigger

Usage:
    python3 poe2_hotkey_bridge.py                 # default hotkey: f2
    python3 poe2_hotkey_bridge.py --key f3        # custom key
    python3 poe2_hotkey_bridge.py --http-only     # no pynput needed; use POST /trigger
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


class TriggerHub:
    def __init__(self, cooldown_seconds: float = 0.35) -> None:
        self._cond = threading.Condition()
        self._seq = 0
        self._last_trigger_monotonic = 0.0
        self._cooldown_seconds = cooldown_seconds

    def current_seq(self) -> int:
        with self._cond:
            return self._seq

    def trigger(self) -> tuple[bool, int]:
        with self._cond:
            now = time.monotonic()
            if now - self._last_trigger_monotonic < self._cooldown_seconds:
                return False, self._seq
            self._last_trigger_monotonic = now
            self._seq += 1
            self._cond.notify_all()
            return True, self._seq

    def wait_for_next(self, since: int, timeout_seconds: float) -> int:
        deadline = time.monotonic() + timeout_seconds
        with self._cond:
            while self._seq <= since:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    break
                self._cond.wait(timeout=remaining)
            return self._seq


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
                self._send_json(200, {"seq": hub.current_seq()})
                return

            try:
                since = int(params.get("since", ["0"])[0])
            except ValueError:
                self._send_json(400, {"error": "invalid_since"})
                return

            seq = hub.wait_for_next(since, POLL_WAIT_SECONDS)
            self._send_json(200, {"seq": seq})

        def do_POST(self) -> None:
            parsed = urlparse(self.path)
            if parsed.path != "/trigger":
                self._send_json(404, {"error": "not_found"})
                return

            fired, seq = hub.trigger()
            if fired:
                print(f"[bridge] triggered #{seq}", flush=True)
            self._send_json(200, {"triggered": fired, "seq": seq})

        def log_message(self, format: str, *args: object) -> None:
            return

    return BridgeHandler


def start_hotkey_listener(key_name: str, hub: TriggerHub) -> object:
    try:
        from pynput import keyboard
    except ImportError as exc:
        raise SystemExit(
            "pynput is required for global hotkeys (install with `pip install pynput` "
            "or run with `--http-only` and trigger POST /trigger from AutoHotkey/Hammerspoon)."
        ) from exc

    target_name = key_name.strip().lower()
    target_special = getattr(keyboard.Key, target_name, None)

    def matches(key: object) -> bool:
        if target_special is not None:
            return key == target_special
        char = getattr(key, "char", None)
        return isinstance(char, str) and char.lower() == target_name

    def on_press(key: object) -> None:
        if matches(key):
            fired, seq = hub.trigger()
            if fired:
                print(f"[bridge] hotkey '{key_name}' -> teleport #{seq}", flush=True)

    listener = keyboard.Listener(on_press=on_press)
    listener.daemon = True
    listener.start()
    return listener


def main() -> None:
    parser = argparse.ArgumentParser(description="PoE2 trade one-key teleport hotkey bridge")
    parser.add_argument("--host", default=HOST)
    parser.add_argument("--port", type=int, default=PORT)
    parser.add_argument("--key", default="f2", help="Global hotkey name (e.g. f2, f3, `)")
    parser.add_argument(
        "--http-only",
        action="store_true",
        help="Skip pynput keyboard hook; trigger via POST /trigger instead",
    )
    args = parser.parse_args()

    hub = TriggerHub()
    if not args.http_only:
        start_hotkey_listener(args.key, hub)
        print(f"[bridge] listening for global key '{args.key}'", flush=True)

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
