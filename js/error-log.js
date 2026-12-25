/*==============================================================================
#-------------- Start Code for : ERROR LOG CAPTURE (error-log.js) --------------
#
#  PURPOSE   : Captures browser-side failures and POSTs them to /api/errors so
#              they appear in the Error Log tab. Every report is filed under
#              Actor Role "System Log" by the backend; this client never sends
#              a role, passwords or tokens.
#
#  RULES     :
#    - Fire-and-forget; never throws, never blocks the caller.
#    - Deduplicates identical category+message within 5 seconds.
#    - Caps at 20 reports per page load.
#    - Never reports failures of /api/errors itself (no recursion).
#    - Strips password/token keys from any detail before sending.
#------------------------------------------------------------------------------*/

(function () {
    if (window.__amsErrorLogLoaded) return;
    window.__amsErrorLogLoaded = true;

    const MAX_PER_PAGE = 20;
    const DEDUPE_MS = 5000;
    let sentCount = 0;
    const recent = new Map();

    function sanitizeDetail(value) {
        if (value === undefined || value === null) return null;
        let text;
        if (typeof value === "string") {
            text = value;
        } else {
            try {
                text = JSON.stringify(value, function (key, val) {
                    if (/^(password|token|newPassword|currentPassword|authorization|secret)$/i.test(key)) return "[redacted]";
                    return val;
                });
            } catch (e) {
                text = String(value);
            }
        }
        if (/password|bearer\s+[a-z0-9._-]+/i.test(text)) {
            text = text.replace(/(password\s*["':=]+\s*)("[^"]*"|'[^']*'|[^\s,}]+)/gi, "$1[redacted]")
                       .replace(/(bearer\s+)[a-z0-9._-]+/gi, "$1[redacted]");
        }
        return text.length > 60000 ? text.slice(0, 60000) : text;
    }

    function currentActor() {
        try {
            const sess = (typeof amsGetSession === "function") ? amsGetSession() : null;
            return (sess && sess.username) || "";
        } catch (e) {
            return "";
        }
    }

    function currentPage() {
        try {
            const p = (window.location && window.location.pathname) || "";
            return p.slice(0, 200);
        } catch (e) {
            return "";
        }
    }

    function amsReportError(info) {
        try {
            info = info || {};
            const category = String(info.category || "client_other").slice(0, 50);
            const message = String(info.message || "Browser error").slice(0, 1000);
            const endpoint = String(info.endpoint || "").slice(0, 200);
            if (/^\/api\/errors(?:\?|$)/.test(endpoint) || /\/api\/errors(?:\?|$)/.test(String(info.url || ""))) {
                return;
            }
            if (sentCount >= MAX_PER_PAGE) return;
            const key = category + "|" + message;
            const now = Date.now();
            const last = recent.get(key);
            if (last && (now - last) < DEDUPE_MS) return;
            recent.set(key, now);
            sentCount += 1;

            const body = {
                category: category,
                message: message,
                detail: sanitizeDetail(info.detail),
                page: info.page || currentPage(),
                endpoint: endpoint,
                level: info.level === "warning" ? "warning" : "error"
            };
            const actor = currentActor();
            if (actor) body.actorUsername = actor;
            const payload = JSON.stringify(body);
            const headers = { "Content-Type": "application/json" };
            try {
                const sess = (typeof amsGetSession === "function") ? amsGetSession() : null;
                if (sess && sess.token) headers["Authorization"] = "Bearer " + sess.token;
            } catch (e) { /* no session */ }
            const base = (typeof AMS_API_BASE === "string") ? AMS_API_BASE : "";
            if (typeof fetch !== "function") return;
            fetch(base + "/api/errors", {
                method: "POST",
                headers: headers,
                body: payload,
                keepalive: true
            }).catch(function () { /* reporting must never surface */ });
        } catch (e) {
            /* never throw */
        }
    }

    window.amsReportError = amsReportError;

    window.addEventListener("error", function (ev) {
        try {
            const err = ev.error || {};
            const msg = (ev.message || (err && err.message) || "Uncaught error").slice(0, 1000);
            const loc = (ev.filename || "") + (ev.lineno ? (":" + ev.lineno + ":" + (ev.colno || 0)) : "");
            amsReportError({
                category: "client_js",
                message: msg,
                detail: (err && err.stack) ? err.stack : loc,
                page: currentPage(),
                endpoint: loc.slice(0, 200)
            });
        } catch (e) { /* ignore */ }
    });

    window.addEventListener("unhandledrejection", function (ev) {
        try {
            const reason = ev.reason;
            const msg = (reason && (reason.message || String(reason))) || "Unhandled promise rejection";
            amsReportError({
                category: "client_js",
                message: String(msg).slice(0, 1000),
                detail: (reason && reason.stack) ? reason.stack : String(reason),
                page: currentPage(),
                endpoint: "unhandledrejection"
            });
        } catch (e) { /* ignore */ }
    });
})();
/*==============================================================================
#-------------- End of the code : ERROR LOG CAPTURE ----------------------------
#------------------------------------------------------------------------------*/
