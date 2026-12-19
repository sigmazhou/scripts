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
Without the bridge, the hotkey (`F2`) only works while a trade2 tab is focused.

- **Windows (AutoHotkey v2 — zero Python dependencies):**
  Keep `poe2_hotkey_bridge.ahk` and `poe2_hotkey_bridge.py` in the same folder and run `poe2_hotkey_bridge.ahk`. It launches the Python HTTP server hidden and cleans it up on exit.
- **Windows / macOS (Python + `pynput`):**
  ```bash
  pip install pynput
  python3 poe2_hotkey_bridge.py --key f2
  ```
  On macOS, grant Accessibility / Input Monitoring permission to your terminal app.
- **Any other hotkey tool (Hammerspoon, Stream Deck, etc.):**
  Run `python3 poe2_hotkey_bridge.py --http-only` and trigger `POST http://127.0.0.1:47821/trigger`.

## Usage & Modes

- **Default (Instant Latest):** Press `F2` to click `Travel to Hideout` on the top row of whichever trade2 tab received the most recent new listing. If pressed inside a trade2 tab with no pending new alert, falls back to that tab's top row.
- **Wait-for-Next Mode (one-shot):** Toggle **`Wait-for-Next Mode`** from the Tampermonkey toolbar menu on a trade2 tab (persists and syncs across all open trade2 tabs). Press `F2` to arm (`F2` again to disarm); the next new listing across any trade2 tab disarms and clicks once after a short random delay.
- **Manual clicks:** Clicking `Travel to Hideout` with the mouse also auto-confirms the `In demand / Teleport anyway?` prompt (`AUTO_CONFIRM_MANUAL_CLICK`).

## Key `CONFIG` Options

Editable at the top of `poe2-one-key-teleport.user.js`:

- `HOTKEY` (`"F2"`): In-browser key (`KeyboardEvent.key`). Update `HOTKEY_BIND` in `.ahk` or `--key` in `.py` to match for global use.
- `WAIT_FOR_NEXT_MODE` (`false`): Default mode before toggling via Tampermonkey menu.
- `FIRST_CLICK_DELAY_MIN_MS` / `FIRST_CLICK_DELAY_MAX_MS` (`100–180`): Random delay before clicking a newly arrived listing in Wait-for-Next mode.
- `CONFIRM_DELAY_MIN_MS` / `CONFIRM_DELAY_MAX_MS` (`100–180`): Random delay before clicking `In demand / Teleport anyway?`.
- `BRIDGE_ENABLED` (`true`) / `BRIDGE_URL` (`"http://127.0.0.1:47821"`): Local bridge connection.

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
