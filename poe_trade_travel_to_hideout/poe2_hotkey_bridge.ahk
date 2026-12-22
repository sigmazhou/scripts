#Requires AutoHotkey v2.0
#SingleInstance Force

; Global hotkey bridge for poe2-one-key-teleport.user.js (Windows).
; Sends POST http://127.0.0.1:47821/trigger?action=<travel|wait> to poe2_hotkey_bridge.py --http-only.
; Zero pip dependencies required (uses Python stdlib only).

TRAVEL_HOTKEY := "~F2"
WAIT_HOTKEY := "~F3"
BRIDGE_URL := "http://127.0.0.1:47821/trigger"
AUTO_START_BRIDGE := true

bridgePid := 0

if (AUTO_START_BRIDGE) {
    bridgeScript := A_ScriptDir "\poe2_hotkey_bridge.py"
    if FileExist(bridgeScript) {
        try {
            Run('pythonw "' bridgeScript '" --http-only', A_ScriptDir, "Hide", &bridgePid)
        } catch {
            try {
                Run('python "' bridgeScript '" --http-only', A_ScriptDir, "Hide", &bridgePid)
            }
        }
    }
}

OnExit(CleanupBridge)

CleanupBridge(*) {
    global bridgePid
    if (bridgePid) {
        try ProcessClose(bridgePid)
    }
}

Hotkey(TRAVEL_HOTKEY, (*) => TriggerBridge("travel"))
Hotkey(WAIT_HOTKEY, (*) => TriggerBridge("wait"))

TriggerBridge(action) {
    try {
        req := ComObject("WinHttp.WinHttpRequest.5.1")
        req.SetTimeouts(500, 500, 500, 500)
        ; Synchronous (false) so COM does not discard the request when this function returns.
        req.Open("POST", BRIDGE_URL "?action=" action, false)
        req.Send()
    }
}
