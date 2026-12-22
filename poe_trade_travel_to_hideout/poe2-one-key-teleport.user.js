// ==UserScript==
// @name         PoE2 Trade One-Key Teleport (Latest Result + Background Hotkey)
// @namespace    poe2-one-key-teleport
// @version      5.1.0
// @description  One-key top-row "Travel to Hideout" on the latest alerted PoE2 trade2 tab, auto-confirming "In demand / Teleport anyway?", with optional background hotkey bridge.
// @match        *://*.pathofexile.com/trade*
// @run-at       document-idle
// @grant        GM_xmlhttpRequest
// @connect      127.0.0.1
// @connect      localhost
// ==/UserScript==

(function () {
  "use strict";

  const CONFIG = {
    // In-browser hotkeys (KeyboardEvent.key values, e.g. "F2", "F3", "`", "t")
    // TRAVEL_HOTKEY clicks the latest alerted listing now (and cancels any active wait).
    // WAIT_HOTKEY toggles one-shot waiting for the next new listing refresh.
    TRAVEL_HOTKEY: "F2",
    WAIT_HOTKEY: "F3",
    // Connect to poe2_hotkey_bridge.py so the hotkey works while the browser is in the background
    BRIDGE_ENABLED: true,
    BRIDGE_URL: "http://127.0.0.1:47821",
    // Also auto-click "In demand / Teleport anyway?" after manual mouse clicks
    AUTO_CONFIRM_MANUAL_CLICK: true,
    // Random delay range (ms) before the first click when Wait-for-Next catches a new listing
    FIRST_CLICK_DELAY_MIN_MS: 100,
    FIRST_CLICK_DELAY_MAX_MS: 150,
    // Random delay range (ms) before clicking "In demand / Teleport anyway?".
    // Set both to 0 to click synchronously (avoids background-tab ~1s timer clamping when hidden/minimized).
    CONFIRM_DELAY_MIN_MS: 100,
    CONFIRM_DELAY_MAX_MS: 150,
    // Stop watching for an in-demand prompt after this duration (ms)
    CONFIRM_TIMEOUT_MS: 5000,
    // Minimum interval (ms) between hotkey triggers
    COOLDOWN_MS: 250,
    // Log key events (bridge triggers, new listings, clicks, in-demand confirms) to DevTools console
    DEBUG: false,
  };

  const CHANNEL_NAME = "poe2-one-key-teleport-v5";
  // Most recent unconsumed live-search listing across tabs: { tabId: string, listingId: string, at: number (epoch ms) }
  const LATEST_STORAGE_KEY = "poe2_tp_latest_v5";
  // Present while Wait-for-Next (F3) is armed across tabs: { at: number (epoch ms) }
  const ARMED_STORAGE_KEY = "poe2_tp_armed_v5";
  const COOLDOWN_STORAGE_PREFIX = "poe2_tp_last_trigger_v5_";
  const LOCK_NAME = "poe2-tp-bridge-leader-v5";
  const POLL_RETRY_MS = 2500;
  const POLL_TIMEOUT_MS = 35000;

  const TAB_ID =
    typeof crypto !== "undefined" && crypto.randomUUID
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const SHORT_TAB_ID = TAB_ID.slice(0, 6);

  function debugLog(...args) {
    if (!CONFIG.DEBUG) return;
    const ts = new Date().toISOString().slice(11, 23);
    console.log(`[PoE2 TP ${ts} ${SHORT_TAB_ID}]`, ...args);
  }

  const channel =
    typeof BroadcastChannel !== "undefined"
      ? new BroadcastChannel(CHANNEL_NAME)
      : null;

  const consumedListingIds = new Set();
  const lastTriggerAtByAction = { travel: 0, wait: 0 };

  let lastTopListingId = null;
  let wasLiveSearch = false;
  let syncQueued = false;

  let activeObserver = null;
  let activeTimeout = null;
  let activeDelayTimer = null;

  let bridgeSeq = null;
  let bridgeRetryTimer = null;
  let bridgeRequestHandle = null;
  let bridgeStopped = false;

  function readJsonStorage(key) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }

  function writeJsonStorage(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      // ignore storage errors
    }
  }

  function removeStorage(key) {
    try {
      localStorage.removeItem(key);
    } catch {
      // ignore storage errors
    }
  }

  function claimTriggerCooldown(action) {
    const now = Date.now();
    if (now - (lastTriggerAtByAction[action] || 0) < CONFIG.COOLDOWN_MS) return false;
    const storageKey = `${COOLDOWN_STORAGE_PREFIX}${action}`;
    try {
      // Shared per-action cooldown prevents keydown + bridge double-firing the same key,
      // while still letting Travel immediately cancel an active Wait.
      const sharedLast = parseInt(localStorage.getItem(storageKey) || "0", 10) || 0;
      if (now - sharedLast < CONFIG.COOLDOWN_MS) return false;
      localStorage.setItem(storageKey, String(now));
    } catch {
      // ignore storage errors
    }
    lastTriggerAtByAction[action] = now;
    return true;
  }

  function normText(el) {
    return (el?.textContent || "").replace(/\s+/g, " ").trim().toLowerCase();
  }

  function randomDelayMs(minMs, maxMs) {
    const lo = Math.max(0, Number(minMs) || 0);
    const hi = Math.max(lo, Number(maxMs) || 0);
    if (hi <= 0) return 0;
    return lo + Math.floor(Math.random() * (hi - lo + 1));
  }

  function isClickable(btn) {
    return (
      btn instanceof HTMLButtonElement &&
      !btn.disabled &&
      !btn.classList.contains("disabled") &&
      btn.offsetParent !== null
    );
  }

  function isInitialTravelText(text) {
    return text === "travel to hideout";
  }

  function isInDemandConfirmText(text) {
    return text.includes("in demand") || text.includes("teleport anyway");
  }

  function isLiveSearchPage() {
    if (/\/live\/?$/i.test(location.pathname)) return true;
    const liveBtn = document.querySelector(".livesearch-btn");
    return normText(liveBtn).includes("deactivate");
  }

  function clearLatestIfOwned() {
    const latest = readJsonStorage(LATEST_STORAGE_KEY);
    if (latest && latest.tabId === TAB_ID) {
      removeStorage(LATEST_STORAGE_KEY);
    }
  }

  function getFirstResultRow() {
    return document.querySelector(".resultset .row[data-id]:not(.exchange)");
  }

  function getDirectButton(row) {
    return row.querySelector("button.direct-btn");
  }

  function markConsumed(listingId) {
    if (!listingId) return;
    consumedListingIds.add(listingId);
    if (consumedListingIds.size > 100) {
      const oldest = consumedListingIds.values().next().value;
      if (oldest !== undefined) consumedListingIds.delete(oldest);
    }
    const latest = readJsonStorage(LATEST_STORAGE_KEY);
    if (latest && latest.listingId === listingId) {
      removeStorage(LATEST_STORAGE_KEY);
    }
  }

  function notifyVisible(message) {
    if (document.visibilityState === "visible") {
      showToast(message);
    }
    if (channel) {
      channel.postMessage({ type: "TOAST", message });
    }
  }

  function clearActiveTimers() {
    if (activeObserver) {
      activeObserver.disconnect();
      activeObserver = null;
    }
    if (activeTimeout) {
      clearTimeout(activeTimeout);
      activeTimeout = null;
    }
    if (activeDelayTimer) {
      clearTimeout(activeDelayTimer);
      activeDelayTimer = null;
    }
  }

  // ---------------------------------------------------------------------------
  // Teleport & in-demand confirmation
  // ---------------------------------------------------------------------------

  function watchAndConfirmInDemand(row) {
    clearActiveTimers();

    const tryConfirm = () => {
      const btn = getDirectButton(row);
      if (!isClickable(btn)) return false;
      if (!isInDemandConfirmText(normText(btn))) return false;

      clearActiveTimers();

      const delayMs = randomDelayMs(CONFIG.CONFIRM_DELAY_MIN_MS, CONFIG.CONFIRM_DELAY_MAX_MS);
      const doClick = () => {
        if (isClickable(btn) && isInDemandConfirmText(normText(btn))) {
          debugLog("in-demand confirmed", { delayMs });
          btn.click();
          notifyVisible("In-demand confirmed");
        }
      };

      if (delayMs <= 0) {
        doClick();
      } else {
        activeDelayTimer = setTimeout(() => {
          activeDelayTimer = null;
          doClick();
        }, delayMs);
      }
      return true;
    };

    if (tryConfirm()) return;

    // Trade2 relabels the same row's button to "In demand / Teleport anyway?"
    // after the first POST /api/trade2/whisper returns without success.
    activeObserver = new MutationObserver(() => tryConfirm());
    activeObserver.observe(row, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["disabled", "class"],
    });

    activeTimeout = setTimeout(() => {
      clearActiveTimers();
    }, CONFIG.CONFIRM_TIMEOUT_MS);
  }

  function clickRowTeleport(row, listingId, labelSuffix = "") {
    const btn = getDirectButton(row);
    if (!isClickable(btn)) {
      debugLog("click skipped: button unavailable", { listingId });
      notifyVisible("No Travel to Hideout button on top row");
      return false;
    }

    const text = normText(btn);
    if (!isInitialTravelText(text) && !isInDemandConfirmText(text)) {
      debugLog("click skipped: unexpected button", { listingId, text });
      notifyVisible("Top row is not Travel to Hideout");
      return false;
    }

    markConsumed(listingId);

    if (isInitialTravelText(text)) {
      watchAndConfirmInDemand(row);
      debugLog("travel clicked", { listingId });
      btn.click();
      notifyVisible(`Travel clicked${labelSuffix}`);
      return true;
    }

    clearActiveTimers();
    debugLog("in-demand clicked directly", { listingId });
    btn.click();
    notifyVisible(`In-demand confirmed${labelSuffix}`);
    return true;
  }

  function triggerLocalTop(labelSuffix = "", requireLiveSearch = true) {
    if (requireLiveSearch && !isLiveSearchPage()) {
      clearLatestIfOwned();
      notifyVisible("Live search is not active on this tab");
      return false;
    }
    const row = getFirstResultRow();
    if (!row) {
      notifyVisible("No Travel to Hideout button on top row");
      return false;
    }
    return clickRowTeleport(row, row.getAttribute("data-id") || "", labelSuffix);
  }

  function triggerArmedRow(row, listingId) {
    markConsumed(listingId);
    clearActiveTimers();

    const delayMs = randomDelayMs(
      CONFIG.FIRST_CLICK_DELAY_MIN_MS,
      CONFIG.FIRST_CLICK_DELAY_MAX_MS
    );
    debugLog("armed listing caught", { listingId, delayMs });
    if (delayMs <= 0) {
      clickRowTeleport(row, listingId, " (armed)");
      return;
    }

    activeDelayTimer = setTimeout(() => {
      activeDelayTimer = null;
      if (!row.isConnected || !isLiveSearchPage()) return;
      clickRowTeleport(row, listingId, " (armed)");
    }, delayMs);
  }

  function handleAction(action, allowLocalFallback) {
    debugLog("action", { action, allowLocalFallback });
    if (action === "wait") {
      // Shared armed flag lets whichever live-search tab receives a new listing next claim it once.
      if (readJsonStorage(ARMED_STORAGE_KEY)) {
        removeStorage(ARMED_STORAGE_KEY);
        notifyVisible("Disarmed");
      } else {
        writeJsonStorage(ARMED_STORAGE_KEY, { at: Date.now() });
        notifyVisible("Armed: waiting for next live-search listing");
      }
      return;
    }

    // Direct travel always cancels any pending wait-for-next state.
    const cancelledWait = Boolean(readJsonStorage(ARMED_STORAGE_KEY));
    if (cancelledWait) {
      removeStorage(ARMED_STORAGE_KEY);
    }

    const latest = readJsonStorage(LATEST_STORAGE_KEY);
    if (latest && typeof latest.tabId === "string") {
      if (latest.tabId === TAB_ID) {
        if (isLiveSearchPage()) {
          triggerLocalTop();
          return;
        }
        clearLatestIfOwned();
      } else if (channel) {
        channel.postMessage({ type: "DO_TELEPORT", targetTabId: latest.tabId });
        return;
      }
    }

    if (allowLocalFallback) {
      triggerLocalTop("", false);
    } else {
      notifyVisible(
        cancelledWait
          ? "Wait cancelled; no live-search Travel to Hideout result found"
          : "No live-search Travel to Hideout result found"
      );
    }
  }

  // ---------------------------------------------------------------------------
  // Top-row watcher (detects newly arriving live/refreshed listings)
  // ---------------------------------------------------------------------------

  function syncTopRow() {
    syncQueued = false;
    const isLive = isLiveSearchPage();
    const row = getFirstResultRow();
    const topId = row?.getAttribute("data-id") || null;

    if (isLive !== wasLiveSearch) {
      wasLiveSearch = isLive;
      if (isLive) {
        // Keep the existing top row as baseline so only results arriving after live search activates count as new
        lastTopListingId = topId;
        return;
      }
      clearLatestIfOwned();
    }

    if (!isLive) {
      lastTopListingId = topId;
      return;
    }

    if (!topId) {
      lastTopListingId = null;
      return;
    }

    if (topId === lastTopListingId) return;
    lastTopListingId = topId;

    if (consumedListingIds.has(topId)) return;

    if (readJsonStorage(ARMED_STORAGE_KEY)) {
      // Disarm immediately so only one listing fires even if multiple tabs refresh together.
      removeStorage(ARMED_STORAGE_KEY);
      triggerArmedRow(row, topId);
      return;
    }

    debugLog("new top listing", { topId });
    writeJsonStorage(LATEST_STORAGE_KEY, {
      tabId: TAB_ID,
      listingId: topId,
      at: Date.now(),
    });
  }

  function scheduleSyncTopRow() {
    if (syncQueued) return;
    syncQueued = true;
    queueMicrotask(syncTopRow);
  }

  const pageObserver = new MutationObserver(() => scheduleSyncTopRow());
  // Only watch childList (not attributes) to avoid firing on hover/tooltip changes.
  pageObserver.observe(document.body, { childList: true, subtree: true });
  wasLiveSearch = isLiveSearchPage();
  syncTopRow();

  if (channel) {
    channel.addEventListener("message", (event) => {
      const msg = event.data;
      if (!msg || typeof msg !== "object") return;

      if (msg.type === "DO_TELEPORT" && msg.targetTabId === TAB_ID) {
        triggerLocalTop(" (other tab)");
      } else if (msg.type === "TOAST" && document.visibilityState === "visible") {
        showToast(msg.message);
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Single-leader local HTTP long-poll bridge (for global hotkey while unfocused)
  // ---------------------------------------------------------------------------

  function stopBridgePolling() {
    bridgeStopped = true;
    if (bridgeRetryTimer) {
      clearTimeout(bridgeRetryTimer);
      bridgeRetryTimer = null;
    }
    if (bridgeRequestHandle && typeof bridgeRequestHandle.abort === "function") {
      try {
        bridgeRequestHandle.abort();
      } catch {
        // ignore
      }
    }
    bridgeRequestHandle = null;
  }

  function pollBridgeOnce() {
    if (!CONFIG.BRIDGE_ENABLED || bridgeStopped || typeof GM_xmlhttpRequest !== "function") {
      return;
    }

    // init=1 fetches the current sequence without firing a stale trigger on startup.
    const query = bridgeSeq === null ? "init=1" : `since=${encodeURIComponent(bridgeSeq)}`;
    const url = `${CONFIG.BRIDGE_URL.replace(/\/+$/, "")}/poll?${query}`;

    // GM_xmlhttpRequest bypasses page CSP and HTTPS->localhost mixed-content blocks.
    bridgeRequestHandle = GM_xmlhttpRequest({
      method: "GET",
      url,
      timeout: POLL_TIMEOUT_MS,
      onload(response) {
        bridgeRequestHandle = null;
        if (bridgeStopped) return;

        if (response.status === 200) {
          try {
            const data = JSON.parse(response.responseText || "{}");
            if (typeof data.seq === "number") {
              const triggered = bridgeSeq !== null && data.seq > bridgeSeq;
              bridgeSeq = data.seq;
              if (triggered) {
                const action = data.action === "wait" ? "wait" : "travel";
                debugLog("bridge trigger", { seq: data.seq, action });
                if (claimTriggerCooldown(action)) {
                  handleAction(action, false);
                }
              }
            }
          } catch {
            // ignore malformed JSON
          }
          pollBridgeOnce();
          return;
        }

        bridgeRetryTimer = setTimeout(pollBridgeOnce, POLL_RETRY_MS);
      },
      onerror() {
        bridgeRequestHandle = null;
        if (!bridgeStopped) {
          bridgeRetryTimer = setTimeout(pollBridgeOnce, POLL_RETRY_MS);
        }
      },
      ontimeout() {
        bridgeRequestHandle = null;
        if (!bridgeStopped) {
          pollBridgeOnce();
        }
      },
    });
  }

  if (CONFIG.BRIDGE_ENABLED && typeof GM_xmlhttpRequest === "function") {
    if (navigator.locks && typeof navigator.locks.request === "function") {
      // Hold one long-poll connection across all tabs to stay under the 6-connection host limit.
      // The never-resolving promise keeps the lock until this tab closes, then another tab takes over.
      navigator.locks.request(LOCK_NAME, () => {
        pollBridgeOnce();
        return new Promise(() => {});
      });
    } else {
      pollBridgeOnce();
    }
  }

  window.addEventListener("pagehide", () => {
    stopBridgePolling();
    clearLatestIfOwned();
  });

  // ---------------------------------------------------------------------------
  // UI toast + in-browser hotkey + manual click auto-confirm
  // ---------------------------------------------------------------------------

  function isEditableFocused(target) {
    if (!(target instanceof HTMLElement)) return false;
    const tag = target.tagName;
    return (
      tag === "INPUT" ||
      tag === "TEXTAREA" ||
      tag === "SELECT" ||
      target.isContentEditable
    );
  }

  function isFunctionKey(key) {
    return /^F([1-9]|1[0-2])$/i.test(key);
  }

  let toastEl = null;
  let toastTimer = null;

  function showToast(message) {
    if (!toastEl) {
      toastEl = document.createElement("div");
      toastEl.style.cssText = [
        "position: fixed",
        "bottom: 16px",
        "right: 16px",
        "z-index: 2147483647",
        "padding: 8px 12px",
        "border-radius: 6px",
        "background: rgba(20, 22, 26, 0.92)",
        "color: #f3e5c3",
        "border: 1px solid rgba(255, 255, 255, 0.16)",
        "font: 12px/1.4 system-ui, -apple-system, sans-serif",
        "pointer-events: none",
        "opacity: 0",
        "transition: opacity 0.15s ease",
      ].join(";");
      document.body.appendChild(toastEl);
    }

    toastEl.textContent = `[PoE2 TP] ${message}`;
    toastEl.style.opacity = "1";
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      if (toastEl) toastEl.style.opacity = "0";
    }, 1800);
  }

  window.addEventListener(
    "keydown",
    (event) => {
      if (event.repeat || event.ctrlKey || event.altKey || event.metaKey) return;
      const pressed = event.key.toLowerCase();
      let action = null;
      let matchedKey = "";
      if (pressed === CONFIG.TRAVEL_HOTKEY.toLowerCase()) {
        action = "travel";
        matchedKey = CONFIG.TRAVEL_HOTKEY;
      } else if (pressed === CONFIG.WAIT_HOTKEY.toLowerCase()) {
        action = "wait";
        matchedKey = CONFIG.WAIT_HOTKEY;
      } else {
        return;
      }

      if (!isFunctionKey(matchedKey) && isEditableFocused(event.target)) return;
      if (!claimTriggerCooldown(action)) return;

      event.preventDefault();
      handleAction(action, true);
    },
    true
  );

  if (CONFIG.AUTO_CONFIRM_MANUAL_CLICK) {
    document.addEventListener(
      "click",
      (event) => {
        // Only react to real mouse clicks so our own btn.click() doesn't re-enter this handler.
        if (!event.isTrusted) return;
        const btn =
          event.target instanceof Element
            ? event.target.closest("button.direct-btn")
            : null;
        if (!btn) return;
        const row = btn.closest(".row[data-id]");
        if (!row) return;
        markConsumed(row.getAttribute("data-id") || "");
        if (isInitialTravelText(normText(btn))) {
          watchAndConfirmInDemand(row);
        }
      },
      true
    );
  }
})();
