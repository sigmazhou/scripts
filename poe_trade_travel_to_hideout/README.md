# PoE2 Trade One-Key Teleport

One-key `Travel to Hideout` for `pathofexile.com/trade2/*` that targets the top listing on the latest alerted tab and automatically confirms `In demand / Teleport anyway?` prompts.

## Files

- `poe2-one-key-teleport.user.js` — Tampermonkey / Violentmonkey userscript (runs on `pathofexile.com/trade2/*`).
- `poe2_hotkey_bridge.py` — Local HTTP bridge (`127.0.0.1:47821`) + optional `pynput` global hotkey listener so the hotkey works while the browser is unfocused.
- `poe2_hotkey_bridge.ahk` — Windows AutoHotkey v2 wrapper that binds the global hotkey and auto-starts `poe2_hotkey_bridge.py --http-only` (no `pip install` needed).

## Setup

### 1. Userscript
1. Install Tampermonkey or Violentmonkey in Firefox or Chrome.
2. Create a new userscript, paste `poe2-one-key-teleport.user.js`, save, and reload your `pathofexile.com/trade2/*` tabs.

### 2. Background Hotkey (optional)
Without the bridge, the hotkeys (`F2` / `F3`) only work while a trade2 tab is focused.

- **Windows (AutoHotkey v2 — zero Python dependencies):**
  Keep `poe2_hotkey_bridge.ahk` and `poe2_hotkey_bridge.py` in the same folder and run `poe2_hotkey_bridge.ahk`. It launches the Python HTTP server hidden and cleans it up on exit.
- **Windows / macOS (Python + `pynput`):**
  ```bash
  pip install pynput
  python3 poe2_hotkey_bridge.py --travel-key f2 --wait-key f3
  ```
  On macOS, grant Accessibility / Input Monitoring permission to your terminal app.
- **Any other hotkey tool (Hammerspoon, Stream Deck, etc.):**
  Run `python3 poe2_hotkey_bridge.py --http-only` and trigger `POST http://127.0.0.1:47821/trigger?action=travel` or `POST http://127.0.0.1:47821/trigger?action=wait`.

## Usage

- **Travel Now (`F2`):** Clicks `Travel to Hideout` on the top row of whichever live-search enabled trade tab received the most recent new listing (falls back to the focused tab only if live search is active on it). Also cancels any active wait-for-next state.
- **Wait for Next (`F3`):** Toggles one-shot arming (`Armed: waiting for next live-search listing` / `Disarmed`). The next new listing across any live-search enabled trade tab disarms and clicks once after a short random delay.
- **Manual clicks:** Clicking `Travel to Hideout` with the mouse also auto-confirms the `In demand / Teleport anyway?` prompt (`AUTO_CONFIRM_MANUAL_CLICK`).

## Key `CONFIG` Options

Editable at the top of `poe2-one-key-teleport.user.js`:

- `TRAVEL_HOTKEY` (`"F2"`) / `WAIT_HOTKEY` (`"F3"`): In-browser keys (`KeyboardEvent.key`). Update `TRAVEL_HOTKEY`/`WAIT_HOTKEY` in `.ahk` or `--travel-key`/`--wait-key` in `.py` to match for global use.
- `FIRST_CLICK_DELAY_MIN_MS` / `FIRST_CLICK_DELAY_MAX_MS` (`100–180`): Random delay before clicking a newly arrived listing after arming with `F3`.
- `CONFIRM_DELAY_MIN_MS` / `CONFIRM_DELAY_MAX_MS` (`100–180`): Random delay before clicking `In demand / Teleport anyway?`.
- `BRIDGE_ENABLED` (`true`) / `BRIDGE_URL` (`"http://127.0.0.1:47821"`): Local bridge connection.
- `DEBUG` (`false`): Enable timestamped `[PoE2 TP ...]` logs in the browser DevTools console.

## Avoiding Background Tab Delay

Browsers clamp `setTimeout` in hidden/background tabs to ~1s+, which delays randomized clicks unless adjusted:

- **Firefox (`about:config`):**
  - `dom.timeout.enable_budget_timer_throttling` → `false`
  - `dom.min_background_timeout_value_without_budget_throttling` → `10`
- **Chrome / Edge:** Launch with `--disable-background-timer-throttling --disable-renderer-backgrounding`, and add `pathofexile.com` to **Always keep these sites active** in Performance settings.

## How It Works (Developer Notes)

- **Pure DOM clicks:** Triggers the page's native `button.direct-btn` click handler rather than crafting `/api/trade2/whisper` requests directly, so GGG session headers and `continue` tokens stay handled by the site itself.
- **In-demand handling:** After clicking `Travel to Hideout`, a `MutationObserver` on that `.row[data-id]` watches for the button to relabel to `In demand` / `Teleport anyway?` and clicks it once after the configured delay.
- **Multi-tab sync:** Each tab watches `.resultset .row[data-id]:not(.exchange)` (`childList` only) and writes the newest unconsumed listing to `localStorage` (`poe2_tp_latest_v4`). `BroadcastChannel` dispatches `DO_TELEPORT` to the winning tab and `TOAST` to visible tabs. A shared `localStorage` cooldown prevents double-firing when focused with the bridge running.
- **Single-leader bridge polling:** Tabs elect one leader via `navigator.locks` so only one `GM_xmlhttpRequest` long-poll (`/poll`) stays open regardless of tab count, bypassing page CSP and mixed-content restrictions with automatic failover when the leader tab closes.
