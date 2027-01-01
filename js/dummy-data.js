/*==============================================================================
#-------------- Start Code for : DUMMY DATA (dummy-data.js) -------------------
#
#  PURPOSE   : In-memory cache of every SQL collection for the portal.
#              SQL Server (via /api/collection/...) is the source of truth.
#
#  FILE MAP :
#    1. SHARED HELPERS  - date formatting, toast, CSV helpers (from v3-3)
#    2. NOTIFICATIONS   - toast + bell + activity log (from v3-3)
#    3. IDENTITY        - "Viewing As" role simulator (from v3-3)
#    4. ACCESSORIES     - accessory master (from v3-3)
#    5. LOOKUP MASTERS  - categories, makes, types, sites, departments
#    6. ASSETS          - full lifecycle model with Smart Asset IDs (from v3-3)
#    7. CONSUMABLES     - stock with restock/used log (from v3-3)
#    8. SPARE PARTS     - stock with restock/used log (from v3-3)
#    9. EMPLOYEE MASTER - employees, departments & assignment helpers
#   10. ROLES & USERS   - roles, user accounts, page registry, role access
#   11. COMPANY         - single company record for print letterheads
#   12. EXIT RECORDS    - snapshot of employee exits
#   13. ACTIVITY LOG    - recent events for the dashboard timeline
#   14. STATUS COLORS   - maps status text to a CSS badge class
#   15. SUMMARY HELPERS - simple count/total functions used by pages
#------------------------------------------------------------------------------*/

/* =============================================================================
   1) SHARED HELPERS  (used by every page)
   ===========================================================================*/

/* =============================================================================
   DATABASE / API LAYER  (AMS-v4-0)
   -----------------------------------------------------------------------------
   The AMS-v4-0 portal is backed by the SQL Server database "AMS-v4-0" reached
   through the Django API (server/ams_django). Business data lives in
   per-entity SQL tables (plus data_json on each row). This layer loads every
   collection into the global arrays below at startup and PUTs a collection
   back to the API whenever the in-memory data changes. SQL Server is the
   single source of truth - the arrays are just a live cache of the documents.

   AUTH : the portal is gated by login.html. A successful login returns a JWT
   stored under "ams_session" in localStorage; every API call sends it as a
   Bearer token. layout.js redirects to login.html when the session is missing
   or expired.
   ===========================================================================*/

const AMS_API_BASE = "";
const AMS_SESSION_KEY = "ams_session";

/* ---- session --------------------------------------------------------------- */
function amsGetSession() {
    try { return JSON.parse(localStorage.getItem(AMS_SESSION_KEY) || "null"); }
    catch (e) { return null; }
}
function amsSetSession(s) {
    try { localStorage.setItem(AMS_SESSION_KEY, JSON.stringify(s)); } catch (e) { /* storage unavailable */ }
}
function amsClearSession() {
    try {
        const cur = amsGetSession();
        if (cur && cur.username) {
            const who = String(cur.username).toLowerCase();
            sessionStorage.removeItem("ams_collections_cache_v1:" + who);
            sessionStorage.removeItem("ams_collections_cache_v2:" + who);
        }
    } catch (e) { /* storage unavailable */ }
    try { localStorage.removeItem(AMS_SESSION_KEY); } catch (e) { /* storage unavailable */ }
    try { localStorage.removeItem("ams_idle_last_activity"); } catch (e) { /* storage unavailable */ }
    AMS_PREFS_FETCH = null;
    AMS_PREFS_FETCH_USER = "";
}

/* Merge a partial update (e.g. new profile fields) into the stored session. */
function amsUpdateSession(partial) {
    const sess = amsGetSession() || {};
    Object.assign(sess, partial);
    amsSetSession(sess);
    return sess;
}

/* Legacy localStorage keys (one-time migration input only). Runtime theme and
   sidebar-pin state now lives in SQL Server via /api/auth/preferences. */
const AMS_LEGACY_THEME_STORAGE_KEY = "ams-theme";
const AMS_LEGACY_THEME_BY_USER_KEY = "ams-theme-by-user";
const AMS_LEGACY_SIDEBAR_SHOW_KEY = "ams-sidebar-show";
const AMS_LEGACY_SIDEBAR_SHOW_BY_USER_KEY = "ams-sidebar-show-by-user";

/* Persist UI preferences (theme + desktop sidebar pin) for the signed-in user.
   SQL Server (GET/PUT /api/auth/preferences) is the source of truth. */
function amsSaveUserPreferences(patch) {
    const sess = amsGetSession();
    if (!sess || !sess.token) return Promise.resolve(false);
    const payload = {};
    if (patch && typeof patch.theme === "string") payload.theme = patch.theme;
    if (patch && typeof patch.sidebarPinned === "boolean") payload.sidebarPinned = patch.sidebarPinned;
    if (!Object.keys(payload).length) return Promise.resolve(false);
    /* Optimistic session update so the choice survives an immediate navigation. */
    amsUpdateSession(payload);
    return amsApiPut("/api/auth/preferences", payload).then(prefs => {
        if (prefs && typeof prefs === "object") amsUpdateSession(prefs);
        return true;
    }).catch(() => false);
}

/* Apply preferences returned by login / /api/auth/me / preferences endpoints. */
function amsApplyPreferencesToSession(prefs) {
    if (!prefs || typeof prefs !== "object") return;
    const sess = amsGetSession();
    if (!sess || !sess.token) return;
    const patch = {};
    if (typeof prefs.theme === "string") patch.theme = prefs.theme;
    if (typeof prefs.sidebarPinned === "boolean") patch.sidebarPinned = prefs.sidebarPinned;
    if (Object.keys(patch).length) amsUpdateSession(patch);
    if (typeof amsPreviewApplyUserPreferences === "function") amsPreviewApplyUserPreferences();
}

/* Fetch the signed-in user's SQL preferences once per page load, then apply
   theme + sidebar pin. Called from initLayout() and again after SQL load; the
   promise is memoised so only one GET happens per page. */
let AMS_PREFS_FETCH = null;
let AMS_PREFS_FETCH_USER = "";
function amsLoadUserPreferences() {
    const sess = amsGetSession();
    if (!sess || !sess.token) return Promise.resolve(false);
    const user = String(sess.username || "").trim().toLowerCase();
    if (AMS_PREFS_FETCH && AMS_PREFS_FETCH_USER === user) return AMS_PREFS_FETCH;
    AMS_PREFS_FETCH_USER = user;
    AMS_PREFS_FETCH = amsApiGet("/api/auth/preferences").then(function (prefs) {
        if (!prefs || typeof prefs !== "object") return false;
        const current = amsGetSession();
        if (!current || !current.token || current.username !== sess.username) return false;
        amsApplyPreferencesToSession(prefs);
        return amsMigrateLegacyPreferences(sess, prefs);
    }).catch(function () { return false; }).then(function (changed) {
        if (typeof amsPreviewApplyUserPreferences === "function") amsPreviewApplyUserPreferences();
        return changed;
    });
    return AMS_PREFS_FETCH;
}

function amsLegacyThemeFor(sess) {
    try {
        let map = {};
        try { map = JSON.parse(localStorage.getItem(AMS_LEGACY_THEME_BY_USER_KEY) || "{}") || {}; } catch (e) { map = {}; }
        const user = String(sess.username || "").trim().toLowerCase();
        const raw = (map && typeof map === "object" && Object.prototype.hasOwnProperty.call(map, user))
            ? map[user] : "";
        return raw && typeof amsNormalizeTheme === "function" ? amsNormalizeTheme(raw) : "";
    } catch (e) { return ""; }
}

function amsLegacySidebarPinnedFor(sess) {
    try {
        let map = {};
        try { map = JSON.parse(localStorage.getItem(AMS_LEGACY_SIDEBAR_SHOW_BY_USER_KEY) || "{}") || {}; } catch (e) { map = {}; }
        const user = String(sess.username || "").trim().toLowerCase();
        if (!map || typeof map !== "object" || !Object.prototype.hasOwnProperty.call(map, user)) return null;
        const val = map[user];
        if (val === "1" || val === true) return true;
        if (val === "0" || val === false) return false;
        return null;
    } catch (e) { return null; }
}

function amsClearLegacyPreferenceKeys() {
    try {
        localStorage.removeItem(AMS_LEGACY_THEME_STORAGE_KEY);
        localStorage.removeItem(AMS_LEGACY_THEME_BY_USER_KEY);
        localStorage.removeItem(AMS_LEGACY_SIDEBAR_SHOW_KEY);
        localStorage.removeItem(AMS_LEGACY_SIDEBAR_SHOW_BY_USER_KEY);
    } catch (e) { /* storage unavailable */ }
}

/* One-time seed of preferences from the legacy per-user localStorage keys.
   The SQL row is the source of truth; legacy keys are removed after success. */
function amsMigrateLegacyPreferences(sess, serverPrefs) {
    if (!sess || !sess.token || !sess.username) return Promise.resolve(false);
    let legacyTheme = null;
    let legacyPinned = null;
    if (!serverPrefs || typeof serverPrefs !== "object") return Promise.resolve(false);
    const serverTheme = (typeof serverPrefs.theme === "string") ? serverPrefs.theme : "obsidian";
    const serverPinned = (typeof serverPrefs.sidebarPinned === "boolean") ? serverPrefs.sidebarPinned : false;
    try {
        /* Only seed a legacy value when the SQL row still holds the default;
           an existing non-default server preference is authoritative. */
        const rawTheme = amsLegacyThemeFor(sess);
        if (rawTheme && rawTheme !== "obsidian" && serverTheme === "obsidian") {
            legacyTheme = rawTheme;
        }
        const pinned = amsLegacySidebarPinnedFor(sess);
        if (pinned === true && serverPinned === false) {
            legacyPinned = pinned;
        }
    } catch (e) { /* storage unavailable */ }
    if (legacyTheme === null && legacyPinned === null) {
        amsClearLegacyPreferenceKeys();
        return Promise.resolve(false);
    }
    const payload = {};
    if (legacyTheme) payload.theme = legacyTheme;
    if (legacyPinned !== null) payload.sidebarPinned = legacyPinned;
    return amsApiPut("/api/auth/preferences", payload).then(function (saved) {
        amsApplyPreferencesToSession(saved);
        amsClearLegacyPreferenceKeys();
        return true;
    }).catch(function () { return false; });
}

/* Log the current user out and return to the login page. The server call is
   best-effort: it revokes the token, but the local session is always cleared
   even when the API is unreachable. */
function amsLogout() {
    if (typeof amsIdleClearTimer === "function") amsIdleClearTimer();
    let done = false;
    const finish = function () {
        if (done) return;
        done = true;
        try { localStorage.removeItem(AMS_VIEWING_AS_STORAGE_KEY); } catch (e) { /* storage unavailable */ }
        amsClearSession();
        amsLoginRedirect();
    };
    try {
        const req = amsApiFetch("/api/auth/logout", { method: "POST", skipAuthRedirect: true });
        const timer = setTimeout(finish, 1500);
        req.then(function () { clearTimeout(timer); finish(); })
           .catch(function () { clearTimeout(timer); finish(); });
    } catch (e) {
        finish();
    }
}
function amsInPagesFolder() {
    return /\/pages\//.test(window.location.pathname || "");
}
function amsHref(rootPath) {
    const p = String(rootPath || "").replace(/^\//, "");
    return (amsInPagesFolder() ? "../" : "") + p;
}
let AMS_NAVIGATING_AWAY = false;
function amsLoginRedirect() {
    /* Intentional navigation (e.g. logout / session expired): don't let the
       in-flight-save unload guard block it with a "leave site?" prompt. */
    AMS_NAVIGATING_AWAY = true;
    window.location.replace(amsHref("login.html"));
}

/* ---- token lifetime / silent refresh --------------------------------------
   The JWT carries an "exp" claim. Rather than let an active session die mid-
   edit (the old behaviour: a 401 during a save cleared the session and threw
   the user's change away), we refresh shortly before expiry and retry a single
   time on 401. Logout now revokes only the caller's own token, so refreshing
   here never disturbs the user's other tabs/devices. --------------------------- */
function amsDecodeJwtPayload(token) {
    try {
        const part = String(token || "").split(".")[1];
        if (!part) return null;
        const b64 = part.replace(/-/g, "+").replace(/_/g, "/");
        const padded = b64 + "===".slice((b64.length + 3) % 4);
        const json = decodeURIComponent(escape(atob(padded)));
        return JSON.parse(json);
    } catch (e) {
        return null;
    }
}

/* Milliseconds until the current session token expires (0 when unknown). */
function amsSessionMsUntilExpiry() {
    const sess = amsGetSession();
    if (!sess || !sess.token) return 0;
    const claims = amsDecodeJwtPayload(sess.token);
    if (!claims || !claims.exp) return 0;
    return (claims.exp * 1000) - Date.now();
}

let AMS_TOKEN_REFRESH_PROMISE = null;
/* Exchange the current token for a fresh one. Concurrent callers share one
   in-flight request. Uses raw fetch to avoid recursing through amsApiFetch. */
function amsRefreshSessionToken() {
    if (AMS_TOKEN_REFRESH_PROMISE) return AMS_TOKEN_REFRESH_PROMISE;
    const sess = amsGetSession();
    if (!sess || !sess.token) return Promise.resolve(false);
    AMS_TOKEN_REFRESH_PROMISE = fetch(AMS_API_BASE + "/api/auth/refresh", {
        method: "POST",
        headers: { "Authorization": "Bearer " + sess.token }
    }).then(async function (res) {
        if (res.status === 403) {
            try {
                const j = await res.json();
                if (j && j.code === "password_change_required") {
                    const curSess = amsGetSession();
                    if (!curSess || curSess.mustChangePassword !== false) {
                        amsUpdateSession({ mustChangePassword: true });
                        if (typeof amsShowPwGate === "function") amsShowPwGate();
                    }
                }
            } catch (e) { /* ignore */ }
            return false;
        }
        if (!res.ok) return false;
        let body = null;
        try { body = await res.json(); } catch (e) { body = null; }
        if (body && body.token) {
            amsUpdateSession({ token: body.token });
            return true;
        }
        return false;
    }).catch(function () { return false; })
      .then(function (ok) { AMS_TOKEN_REFRESH_PROMISE = null; return ok; });
    return AMS_TOKEN_REFRESH_PROMISE;
}

/* Refresh proactively when the token is within REFRESH_LEAD_MS of expiry, then
   reschedule. Keeps a long-open, actively-used tab logged in indefinitely. */
const AMS_REFRESH_LEAD_MS = 5 * 60 * 1000; /* 5 minutes */
let AMS_TOKEN_REFRESH_TIMER = null;
function amsScheduleTokenRefresh() {
    if (AMS_TOKEN_REFRESH_TIMER) { clearTimeout(AMS_TOKEN_REFRESH_TIMER); AMS_TOKEN_REFRESH_TIMER = null; }
    const msLeft = amsSessionMsUntilExpiry();
    if (msLeft <= 0) return;
    const due = Math.max(30 * 1000, msLeft - AMS_REFRESH_LEAD_MS);
    AMS_TOKEN_REFRESH_TIMER = setTimeout(async function () {
        AMS_TOKEN_REFRESH_TIMER = null;
        const ok = await amsRefreshSessionToken();
        if (ok) amsScheduleTokenRefresh();
        else amsScheduleTokenRefresh(); /* retry later; a real expiry still logs out */
    }, due);
}

/* ---- core API client ------------------------------------------------------- */
async function amsApiFetch(path, opts) {
    opts = opts || {};
    const isAuthCall = /\/api\/auth\/(?:login|refresh)(?:\?|$)/.test(String(path || ""));
    /* Refresh shortly before expiry so the common case never even sees a 401. */
    if (!isAuthCall && amsSessionMsUntilExpiry() > 0 && amsSessionMsUntilExpiry() < 60 * 1000) {
        await amsRefreshSessionToken();
    }
    opts.headers = Object.assign({}, opts.headers || {});
    const sess = amsGetSession();
    if (sess && sess.token) opts.headers["Authorization"] = "Bearer " + sess.token;
    if (opts.body !== undefined && typeof opts.body !== "string") {
        opts.headers["Content-Type"] = "application/json";
        opts.body = JSON.stringify(opts.body);
    }
    let res;
    try {
        res = await fetch(AMS_API_BASE + path, opts);
    } catch (e) {
        if (typeof amsReportError === "function") {
            amsReportError({
                category: "client_api",
                message: "Cannot reach the AMS-v4-0 API (" + String(path || "") + ")",
                detail: (e && e.message) ? e.message : String(e),
                endpoint: String(path || "").slice(0, 200)
            });
        }
        throw new Error("Cannot reach the AMS-v4-0 API. Start the Django server (python manage.py runserver) and refresh.");
    }
    /* One transparent retry after a silent refresh: an expired-but-refreshable
       token recovers instead of aborting (and discarding) the caller's write. */
    if (res.status === 401 && !isAuthCall && !opts.skipAuthRedirect && !opts._retriedAuth) {
        const refreshed = await amsRefreshSessionToken();
        if (refreshed) {
            const retryOpts = Object.assign({}, opts, { _retriedAuth: true });
            const s2 = amsGetSession();
            retryOpts.headers = Object.assign({}, opts.headers);
            if (s2 && s2.token) retryOpts.headers["Authorization"] = "Bearer " + s2.token;
            return amsApiFetch(path, retryOpts);
        }
    }
    if (res.status === 401) {
        const skipRedirect = !!(opts.skipAuthRedirect || /\/api\/auth\/login(?:\?|$)/.test(String(path || "")));
        let msg = skipRedirect ? "Invalid User ID or Password." : "Session expired. Redirecting to login.";
        try {
            const j = await res.json();
            if (!skipRedirect && j && (j.error || j.detail || j.title || j.message)) {
                msg = j.error || j.detail || j.title || j.message;
            }
        } catch (e) { /* non-JSON error */ }
        if (!skipRedirect) {
            amsClearSession();
            amsLoginRedirect();
        }
        throw new Error(msg);
    }
    /* Forced password change: every endpoint except me/logout answers 403 with
       code "password_change_required". Surface that to the layout gate. */
    if (res.status === 403) {
        let j403 = null;
        try { j403 = await res.json(); } catch (e) { j403 = null; }
        if (j403 && j403.code === "password_change_required") {
            const curSess = amsGetSession();
            if (!curSess || curSess.mustChangePassword !== false) {
                amsUpdateSession({ mustChangePassword: true });
                if (typeof amsShowPwGate === "function") amsShowPwGate();
            }
            throw new Error(j403.error || "Password change required.");
        }
        if (!res.ok) {
            const msg = (j403 && (j403.error || j403.detail || j403.title || j403.message))
                || ("API error " + res.status);
            const isErrorLogCall = /^\/api\/errors(?:\?|$)/.test(String(path || ""));
            if (!isErrorLogCall && typeof amsReportError === "function") {
                amsReportError({
                    category: "client_api",
                    message: "HTTP " + res.status + " on " + String(path || ""),
                    detail: msg,
                    endpoint: String(path || "").slice(0, 200),
                    level: res.status >= 500 ? "error" : "warning"
                });
            }
            throw new Error(msg);
        }
        const text403 = await res.text();
        try { return text403 ? JSON.parse(text403) : null; } catch (e) { return text403; }
    }
    const isErrorLogCall = /^\/api\/errors(?:\?|$)/.test(String(path || ""));
    if (!res.ok) {
        let msg = "API error " + res.status;
        try {
            const j = await res.json();
            if (j && (j.error || j.detail || j.title || j.message)) {
                msg = j.error || j.detail || j.title || j.message;
            }
        } catch (e) { /* non-JSON error */ }
        if (!isErrorLogCall && typeof amsReportError === "function") {
            amsReportError({
                category: "client_api",
                message: "HTTP " + res.status + " on " + String(path || ""),
                detail: msg,
                endpoint: String(path || "").slice(0, 200),
                level: res.status >= 500 ? "error" : "warning"
            });
        }
        throw new Error(msg);
    }
    const text = await res.text();
    try { return text ? JSON.parse(text) : null; } catch (e) { return text; }
}
function amsApiGet(path)   { return amsApiFetch(path, { method: "GET" }); }
function amsApiPut(path, body)   { return amsApiFetch(path, { method: "PUT", body }); }
function amsApiDelete(path) { return amsApiFetch(path, { method: "DELETE" }); }

/* ---- runtime copies of the DB documents (loaded from the API at startup) ---- */
let AMS_ROLE_ACCESS_DEFAULTS = {};
let AMS_REPORT_HEADER_PREFS  = {};
let AMS_PORTAL_PREFS         = {};

/* ---- collection registry: DB key -> the in-memory global that holds it ------ */
const AMS_COLLECTIONS = {
    assets:          () => DUMMY_ASSETS,
    employees:       () => DUMMY_EMPLOYEES,
    assetTypes:      () => AMS_DUMMY_ASSET_TYPES,
    assetMakes:      () => AMS_DUMMY_ASSET_MAKES,
    assetCategories: () => AMS_DUMMY_ASSET_CATEGORIES,
    sites:           () => AMS_DUMMY_SITES,
    departments:     () => AMS_DUMMY_DEPARTMENTS,
    designations:    () => AMS_DESIGNATION_OPTIONS,
    vendors:         () => AMS_DUMMY_VENDORS,
    consumables:     () => AMS_DUMMY_CONSUMABLES,
    consumableLog:   () => AMS_DUMMY_CONSUMABLE_LOG,
    spareParts:      () => AMS_DUMMY_SPARE_PARTS,
    sparePartLog:    () => AMS_DUMMY_SPAREPART_LOG,
    accessories:     () => AMS_DUMMY_ACCESSORIES,
    mobiles:         () => DUMMY_MOBILES,
    simCards:        () => AMS_DUMMY_SIM_CARDS,
    simOperators:    () => AMS_DUMMY_SIM_OPERATORS,
    simPlans:        () => AMS_DUMMY_SIM_PLANS,
    consumableCategories: () => AMS_DUMMY_CONSUMABLE_CATEGORIES,
    consumableUnits: () => AMS_DUMMY_CONSUMABLE_UNITS,
    sparePartCategories: () => AMS_DUMMY_SPAREPART_CATEGORIES,
    vendorCategories: () => AMS_DUMMY_VENDOR_CATEGORIES,
    printTerms:      () => AMS_DUMMY_PRINT_TERMS,
    users:           () => AMS_DUMMY_USERS,
    exitRecords:     () => AMS_DUMMY_EXIT_RECORDS,
    assignmentEvents: () => AMS_DUMMY_ASSIGNMENT_EVENTS,
    mobileHistory:   () => AMS_MOBILE_HISTORY,
    activityLog:     () => AMS_DUMMY_ACTIVITY_LOG,
    notifications:   () => AMS_DUMMY_NOTIFICATIONS,
};

/* ---- document (object) collections: stored as a single JSON object ---------- */
const AMS_DOC_COLLECTIONS = {
    company:     () => AMS_DUMMY_COMPANY_DETAILS,
    roleAccess:  () => AMS_ROLE_ACCESS_DEFAULTS,
    reportPrefs: () => AMS_REPORT_HEADER_PREFS,
    portalPrefs: () => AMS_PORTAL_PREFS,
};

let AMS_DB_LOADING = null;   /* idempotent load promise */
let AMS_DB_READY   = false;
let AMS_DB_INITIAL_SYNCED = false; /* first network load finished */

function amsCollectionsPayloadUsable(payload) {
    if (!payload || typeof payload !== "object") return false;
    return Object.keys(AMS_COLLECTIONS).some(key => Array.isArray(payload[key]));
}

function amsCollectionsPayloadHasRows(payload) {
    if (!amsCollectionsPayloadUsable(payload)) return false;
    return Object.keys(AMS_COLLECTIONS).some(key => Array.isArray(payload[key]) && payload[key].length > 0);
}

function amsDbApplyPayload(payload) {
    if (!amsCollectionsPayloadUsable(payload)) return false;
    Object.keys(AMS_COLLECTIONS).forEach(key => {
        const arr = AMS_COLLECTIONS[key]();
        arr.length = 0;
        if (Array.isArray(payload[key])) arr.push.apply(arr, payload[key]);
        if ((key === "activityLog" || key === "notifications") && typeof amsIsSystemErrorMessage === "function") {
            arr.forEach(e => {
                if (e && amsIsSystemErrorMessage(e.message)) e.actorRole = "System Log";
            });
        }
    });
    Object.keys(AMS_DOC_COLLECTIONS).forEach(key => {
        const doc = payload[key];
        const target = AMS_DOC_COLLECTIONS[key]();
        if (doc && typeof doc === "object" && !Array.isArray(doc)) Object.assign(target, doc);
    });
    amsInvalidateLookupCaches();
    return true;
}

/* ---- collections payload cache (survives page navigation) ------------------ */
function amsCollectionsCacheKey() {
    const sess = amsGetSession();
    const who = sess && sess.username ? String(sess.username).toLowerCase() : "anon";
    return "ams_collections_cache_v2:" + who;
}

function amsReadCollectionsCache() {
    try {
        const raw = sessionStorage.getItem(amsCollectionsCacheKey());
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        if (!parsed || !parsed.etag || !amsCollectionsPayloadUsable(parsed.data)) return null;
        return parsed;
    } catch (e) {
        return null;
    }
}

function amsWriteCollectionsCache(etag, data) {
    if (!etag || !amsCollectionsPayloadHasRows(data)) return;
    try {
        sessionStorage.setItem(amsCollectionsCacheKey(),
            JSON.stringify({ etag: etag, data: data, at: Date.now() }));
    } catch (e) {
        /* storage unavailable / quota exceeded - caching is optional */
    }
}

function amsInvalidateCollectionsCache() {
    try { sessionStorage.removeItem(amsCollectionsCacheKey()); } catch (e) { /* storage unavailable */ }
}

function amsCollectionsAuthHeaders(extra) {
    const headers = Object.assign({}, extra || {});
    const sess = amsGetSession();
    if (sess && sess.token) headers["Authorization"] = "Bearer " + sess.token;
    return headers;
}

function amsCollectionsRequestError() {
    return new Error("Cannot reach the AMS-v4-0 API. Start the Django server (python manage.py runserver) and refresh.");
}

/* Fetch a fresh collections payload WITHOUT touching the session cache.
   Callers write the cache only once the payload is actually applied, so a
   deferred/skipped render (modal or save in flight) can never turn the next
   GET into a 304 that hides the skipped data. */
async function amsFetchAllCollectionsFresh() {
    const cache = amsReadCollectionsCache();
    const headers = amsCollectionsAuthHeaders(cache ? { "If-None-Match": cache.etag } : {});

    let res;
    try {
        res = await fetch(AMS_API_BASE + "/api/collections", { method: "GET", headers: headers });
    } catch (e) {
        throw amsCollectionsRequestError();
    }
    if (res.status === 304) {
        if (cache && amsCollectionsPayloadUsable(cache.data)) {
            return { notModified: true, etag: cache.etag || res.headers.get("ETag") || "", data: cache.data };
        }
        try {
            res = await fetch(AMS_API_BASE + "/api/collections", {
                method: "GET",
                headers: amsCollectionsAuthHeaders()
            });
        } catch (e) {
            throw amsCollectionsRequestError();
        }
    }
    if (!res.ok) {
        /* Let the shared client handle 401 redirects and error messages. */
        const data = await amsApiGet("/api/collections");
        if (!amsCollectionsPayloadUsable(data)) {
            throw new Error("AMS collections response was empty or invalid.");
        }
        return { notModified: false, etag: "", data: data };
    }
    const etag = res.headers.get("ETag") || "";
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (e) { data = null; }
    if (!amsCollectionsPayloadUsable(data)) {
        throw new Error("AMS collections response was empty or invalid.");
    }
    return { notModified: false, etag: etag, data: data };
}

/* Conditional GET used by the initial load: keeps the 304-vs-200 distinction
   and caches the payload (the initial load always applies it). Live refresh
   uses amsFetchAllCollectionsFresh() and caches only after applying. */
async function amsFetchAllCollectionsMeta() {
    const meta = await amsFetchAllCollectionsFresh();
    if (!meta.notModified) amsWriteCollectionsCache(meta.etag, meta.data);
    return meta;
}

/* Fetch /api/collections with a conditional request. Returns the parsed payload
   even when the API answers 304 (from the session cache). */
async function amsFetchAllCollections() {
    const meta = await amsFetchAllCollectionsMeta();
    return meta.data;
}

function amsDbShouldRetry(err) {
    const msg = String(err && err.message ? err.message : err);
    if (/session expired/i.test(msg)) return false;
    if (/invalid user id or password/i.test(msg)) return false;
    return true;
}

async function amsDbLoadCollectionsIndividually() {
    let anyOk = false;
    await Promise.all(Object.keys(AMS_COLLECTIONS).map(async key => {
        try {
            const items = await amsApiGet("/api/collection/" + key);
            const arr = AMS_COLLECTIONS[key]();
            arr.length = 0;
            if (Array.isArray(items)) arr.push.apply(arr, items);
            anyOk = true;
        } catch (e) {
            console.warn("[amsDb] load " + key + " failed: " + e.message);
        }
    }));
    await Promise.all(Object.keys(AMS_DOC_COLLECTIONS).map(async key => {
        try {
            const doc = await amsApiGet("/api/collection/" + key);
            const target = AMS_DOC_COLLECTIONS[key]();
            if (doc && typeof doc === "object") Object.assign(target, doc);
            anyOk = true;
        } catch (e) {
            console.warn("[amsDb] load " + key + " failed: " + e.message);
        }
    }));
    if (anyOk) amsInvalidateLookupCaches();
    return anyOk;
}

async function amsDbLoadAllAttempt() {
    const loginUsersPromise = amsFetchLoginUsers();
    let loaded = false;
    try {
        loaded = amsDbApplyPayload(await amsFetchAllCollections());
    } catch (e) {
        console.warn("[amsDb] bulk load failed, falling back: " + (e && e.message ? e.message : e));
    }
    if (!loaded) loaded = await amsDbLoadCollectionsIndividually();
    if (!loaded) throw new Error("Could not load AMS data from the API.");
    const accMax = AMS_DUMMY_ACCESSORIES.reduce((m, a) =>
        Math.max(m, parseInt(String(a.accCode || "0").replace(/\D/g, ""), 10) || 0), 0);
    if (accMax >= AMS_ACC_SEQ) AMS_ACC_SEQ = accMax + 1;
    const venMax = AMS_DUMMY_VENDORS.reduce((m, v) =>
        Math.max(m, parseInt(String(v.vendorId || "0").replace(/\D/g, ""), 10) || 0), 0);
    if (venMax >= AMS_VENDOR_SEQ) AMS_VENDOR_SEQ = venMax + 1;
    const makesBackfilled = amsBackfillAssetMakeCodes();
    amsMigrateEmployeeNames();
    amsEnsureSessionUserProfile();
    const loginUsers = await loginUsersPromise;
    if (loginUsers) amsMergeLoginUsers(loginUsers);
    amsInvalidateLookupCaches();
    if (typeof amsMigrateRoleAccessDocument === "function") await amsMigrateRoleAccessDocument();
    if (typeof amsMigrateActivityLogFromLocal === "function") await amsMigrateActivityLogFromLocal();
    if (typeof amsMigrateNotificationsFromLocal === "function") await amsMigrateNotificationsFromLocal();
    if (typeof amsPreviewApplyUserPreferences === "function") amsPreviewApplyUserPreferences();
    if (typeof amsLoadUserPreferences === "function") await amsLoadUserPreferences();
    if (typeof amsBackfillAssignmentEvents === "function" && amsBackfillAssignmentEvents()) {
        amsDbSaveAsync("assignmentEvents");
    }
    if (typeof amsBackfillMobileHistory === "function" && amsBackfillMobileHistory()) {
        amsDbSaveAsync("mobileHistory");
    }

    if (typeof amsBackfillReplacementRemarks === "function") amsBackfillReplacementRemarks();
    if (makesBackfilled) amsDbSaveAsync("assetMakes");
    if (typeof amsBackfillPrintTermIds === "function" && amsBackfillPrintTermIds()) {
        amsDbSaveAsync("printTerms");
    }
    if (typeof amsMigrateCompanyFromLocal === "function") await amsMigrateCompanyFromLocal();
    if (typeof amsMigrateReportPrefsFromLocal === "function") await amsMigrateReportPrefsFromLocal();
    if (typeof amsMigratePortalPrefsFromLocal === "function") await amsMigratePortalPrefsFromLocal();
    await amsYieldToBrowser();
    if (typeof amsNormalizeEmployeeExitStatus === "function") {
        try { amsNormalizeEmployeeExitStatus(); } catch (e) { /* ignore */ }
    }
    if (typeof amsRepairExitedEmployeeHoldings === "function") {
        const repair = () => { try { amsRepairExitedEmployeeHoldings(); } catch (e) { /* ignore */ } };
        if (typeof requestIdleCallback === "function") requestIdleCallback(repair, { timeout: 1500 });
        else setTimeout(repair, 0);
    }
}

function amsDbApplyCachedPayload(payload) {
    if (!amsDbApplyPayload(payload)) return false;
    const accMax = AMS_DUMMY_ACCESSORIES.reduce((m, a) =>
        Math.max(m, parseInt(String(a.accCode || "0").replace(/\D/g, ""), 10) || 0), 0);
    if (accMax >= AMS_ACC_SEQ) AMS_ACC_SEQ = accMax + 1;
    const venMax = AMS_DUMMY_VENDORS.reduce((m, v) =>
        Math.max(m, parseInt(String(v.vendorId || "0").replace(/\D/g, ""), 10) || 0), 0);
    if (venMax >= AMS_VENDOR_SEQ) AMS_VENDOR_SEQ = venMax + 1;
    amsMigrateEmployeeNames();
    amsEnsureSessionUserProfile();
    return true;
}

async function amsDbLoadAllFromNetwork() {
    let lastErr = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
        try {
            await amsDbLoadAllAttempt();
            AMS_DB_READY = true;
            AMS_DB_INITIAL_SYNCED = true;
            amsReconcileAndSaveSimMobileHolders();
            return;
        } catch (e) {
            lastErr = e;
            console.warn("[amsDb] load attempt " + attempt + " failed: " + (e && e.message ? e.message : e));
            if (AMS_DB_READY) return;
            if (!amsDbShouldRetry(e) || attempt >= 3) break;
            await amsSleep(150 * attempt);
        }
    }
    if (AMS_DB_READY) return;
    throw lastErr || new Error("Could not load AMS data from the API.");
}

async function amsDbLoadAll() {
    if (AMS_DB_READY) return;
    if (AMS_DB_LOADING) return AMS_DB_LOADING;
    const cache = amsReadCollectionsCache();
    let paintedFromCache = false;
    if (cache && amsCollectionsPayloadUsable(cache.data) && amsDbApplyCachedPayload(cache.data)) {
        paintedFromCache = true;
        AMS_DB_READY = true;
        /* Fix the in-memory view from cache; the network load below persists. */
        amsReconcileSimMobileAssignmentHolders();
    }
    AMS_DB_LOADING = amsDbLoadAllFromNetwork().then(function () {
        /* The first network sync has finished (successfully, or while running
           on cached data). Start live refresh and repaint pages that already
           rendered from the cache before the network payload landed. */
        if (AMS_DB_READY && !AMS_DB_INITIAL_SYNCED) AMS_DB_INITIAL_SYNCED = true;
        if (AMS_DB_READY) {
            if (paintedFromCache) amsRefreshCurrentPage();
            amsStartLiveRefresh();
        }
    });
    AMS_DB_LOADING.catch(() => { AMS_DB_LOADING = null; });
    return AMS_DB_LOADING;
}
function amsSleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}
function amsYieldToBrowser() {
    return new Promise(resolve => {
        const done = () => setTimeout(resolve, 0);
        if (typeof requestAnimationFrame === "function") requestAnimationFrame(done);
        else done();
    });
}
function amsDbEnsureLoaded() { return amsDbLoadAll(); }
function amsDbIsReady() { return AMS_DB_READY; }

/* ---- live data refresh ------------------------------------------------------
   Every workstation shares one SQL Server database. When another system or
   browser tab saves a collection, this tab's ETag-conditional GET of
   /api/collections answers 304 (cheap no-op) until something changes, then 200
   with the fresh payload. A successful refresh updates the shared arrays in
   place (array identity is preserved) and asks the page to repaint itself via
   the callbacks registered with amsOnDataRefresh().

   The refresh is deliberately defensive about local edits:
     - it refuses to run before the initial load / while a save is in flight
       or saves are suspended (a wholesale PUT would otherwise clobber rows);
     - it defers while a modal is open (the user may be mid-edit) and flushes
       the deferred refresh once the last modal closes;
     - it pauses while the tab is hidden;
     - if a pending-write stash exists for the signed-in user it replays those
       writes first and aborts the refresh if the replay still fails. --------- */
const AMS_LIVE_REFRESH_MS = 30000;

let AMS_REFRESH_CALLBACKS = [];
let AMS_REFRESH_PROMISE = null;
let AMS_REFRESH_RERUN = false;
let AMS_REFRESH_DEFERRED = false;
let AMS_REFRESH_DEFERRED_REASON = null;
let AMS_REFRESH_LAST_SYNC = 0;
let AMS_REFRESH_TIMER = null;
let AMS_REFRESH_WIRED = false;

function amsOnDataRefresh(fn) {
    if (typeof fn !== "function") return;
    if (AMS_REFRESH_CALLBACKS.indexOf(fn) === -1) AMS_REFRESH_CALLBACKS.push(fn);
}

function amsRefreshHasOpenModal() {
    try {
        return !!document.querySelector(".modal-overlay.open");
    } catch (e) {
        return false;
    }
}

/* Paint the currently-open page from the fresh in-memory collections. Each
   callback is isolated so one page's failure never stops the others. */
function amsRefreshCurrentPage() {
    const callbacks = AMS_REFRESH_CALLBACKS.slice();
    for (let i = 0; i < callbacks.length; i++) {
        try { callbacks[i](); } catch (e) {
            console.warn("[amsRefresh] page redraw failed: " + (e && e.message ? e.message : e));
        }
    }
    if (typeof amsRenderBell === "function") {
        try { amsRenderBell(); } catch (e) { /* bell is optional */ }
    }
    if (typeof amsRefreshFreezePanes === "function") {
        try { amsRefreshFreezePanes(); } catch (e) { /* layout only */ }
    }
}

function amsRefreshSetSyncStamp(ok) {
    if (!ok) return;
    AMS_REFRESH_LAST_SYNC = Date.now();
    const btn = document.getElementById("liveRefreshBtn");
    if (btn) {
        const at = new Date(AMS_REFRESH_LAST_SYNC);
        const hh = String(at.getHours()).padStart(2, "0");
        const mm = String(at.getMinutes()).padStart(2, "0");
        btn.setAttribute("title", "Refresh data from the database - last synced " + hh + ":" + mm);
    }
}

function amsRefreshSetBusy(busy) {
    const btn = document.getElementById("liveRefreshBtn");
    if (!btn) return;
    btn.classList.toggle("is-busy", !!busy);
}

/* Returns the reason the refresh should be postponed right now, or "". */
function amsRefreshDeferReason(buf) {
    if (!AMS_DB_READY || !AMS_DB_INITIAL_SYNCED) return "not-ready";
    if (typeof document !== "undefined" && document.hidden) return "hidden";
    if (AMS_DB_INFLIGHT_SAVES > 0) return "saving";
    if (AMS_DB_SAVE_SUSPEND > 0) return "saving";
    if (amsRefreshHasOpenModal()) return "modal";
    if (typeof amsPendingWriteKeysFor === "function") {
        const sess = amsGetSession();
        if (sess && sess.username && amsPendingWriteKeysFor(sess.username).length) return "pending";
    }
    return "";
}

function amsRefreshDefer(reason) {
    if (reason === "not-ready" || reason === "hidden") return;
    AMS_REFRESH_DEFERRED = true;
    AMS_REFRESH_DEFERRED_REASON = reason || AMS_REFRESH_DEFERRED_REASON;
}

/* Flush a deferred refresh once the blocker clears (modal close / saves done). */
function amsRefreshFlushDeferred(reason) {
    if (!AMS_REFRESH_DEFERRED) return;
    if (amsRefreshDeferReason({ reason: "deferred" })) return;
    AMS_REFRESH_DEFERRED = false;
    const why = reason || AMS_REFRESH_DEFERRED_REASON || "deferred";
    AMS_REFRESH_DEFERRED_REASON = null;
    amsDbRefresh({ reason: why });
}

/* Refresh collections from SQL Server. Coalesced: concurrent callers share one
   in-flight request and a request made while it runs triggers one follow-up. */
function amsDbRefresh(opts) {
    opts = opts || {};
    const reason = opts.reason || "manual";
    if (!AMS_DB_READY || !AMS_DB_INITIAL_SYNCED) {
        /* Initial load still running (or failed) - it will paint fresh data. */
        return Promise.resolve(false);
    }
    const defer = amsRefreshDeferReason(opts);
    if (defer) {
        if (defer === "pending") {
            /* Try to replay the stashed edit; abort the refresh if it fails. */
            return Promise.resolve()
                .then(() => amsReplayPendingWrites())
                .then(() => {
                    if (amsRefreshDeferReason({ reason: "deferred" })) { amsRefreshDefer("pending"); return false; }
                    return amsDbRefresh({ reason: reason, force: opts.force });
                })
                .catch(() => { amsRefreshDefer("pending"); return false; });
        }
        amsRefreshDefer(defer);
        return Promise.resolve(false);
    }
    if (AMS_REFRESH_PROMISE) {
        AMS_REFRESH_RERUN = true;
        return AMS_REFRESH_PROMISE;
    }

    const run = async function () {
        amsRefreshSetBusy(true);
        try {
            const meta = await amsFetchAllCollectionsFresh();
            if (meta.notModified) {
                amsRefreshSetSyncStamp(true);
                return false;
            }
            if (AMS_DB_INFLIGHT_SAVES > 0 || AMS_DB_SAVE_SUSPEND > 0) {
                amsRefreshDefer("saving");
                return false;
            }
            if (amsRefreshHasOpenModal()) {
                amsRefreshDefer("modal");
                return false;
            }
            const applied = amsDbApplyPayload(meta.data);
            if (applied && meta.etag) amsWriteCollectionsCache(meta.etag, meta.data);
            AMS_ACC_SEQ = Math.max(AMS_ACC_SEQ, amsNextCodeSeq(AMS_DUMMY_ACCESSORIES, "accCode", "ACC-"));
            AMS_VENDOR_SEQ = Math.max(AMS_VENDOR_SEQ, amsNextCodeSeq(AMS_DUMMY_VENDORS, "vendorId", "VEN-"));
            if (applied) {
                amsRefreshSetSyncStamp(true);
                if (typeof amsApplyPortalPrefs === "function") amsApplyPortalPrefs();
                amsRefreshCurrentPage();
            }
            return !!applied;
        } catch (e) {
            console.warn("[amsRefresh] " + reason + " refresh failed: " + (e && e.message ? e.message : e));
            return false;
        } finally {
            amsRefreshSetBusy(false);
            AMS_REFRESH_PROMISE = null;
            if (AMS_REFRESH_RERUN) {
                AMS_REFRESH_RERUN = false;
                amsDbRefresh({ reason: reason });
            } else if (!AMS_REFRESH_DEFERRED && amsRefreshDeferReason({ reason: "deferred" }) === "modal") {
                amsRefreshDefer("modal");
            }
        }
    };

    AMS_REFRESH_PROMISE = run();
    return AMS_REFRESH_PROMISE;
}

function amsNextCodeSeq(list, field, prefix) {
    if (!Array.isArray(list)) return 0;
    let max = 0;
    list.forEach(function (item) {
        const n = parseInt(String(item && item[field] || "").replace(/\D/g, ""), 10) || 0;
        if (n > max) max = n;
    });
    return max + 1;
}

/* Wire the page-level triggers once (after the first network sync). */
function amsStartLiveRefresh() {
    if (AMS_REFRESH_WIRED) return;
    AMS_REFRESH_WIRED = true;
    AMS_REFRESH_LAST_SYNC = Date.now();
    if (AMS_REFRESH_TIMER) clearInterval(AMS_REFRESH_TIMER);
    AMS_REFRESH_TIMER = setInterval(function () {
        amsDbRefresh({ reason: "interval" });
    }, AMS_LIVE_REFRESH_MS);
    if (typeof document !== "undefined" && document.addEventListener) {
        document.addEventListener("visibilitychange", function () {
            if (!document.hidden) amsDbRefresh({ reason: "visible" });
        });
    }
    if (typeof window !== "undefined" && window.addEventListener) {
        window.addEventListener("focus", function () {
            amsDbRefresh({ reason: "focus" });
        });
    }
    /* Any modal closing (however it was closed) may release a deferred
       refresh. A class change on an overlay is enough - no per-page wiring. */
    if (typeof MutationObserver === "function" && document.body) {
        const observer = new MutationObserver(function (mutations) {
            for (let i = 0; i < mutations.length; i++) {
                const el = mutations[i].target;
                if (el && el.classList && el.classList.contains("modal-overlay")) {
                    if (!amsRefreshHasOpenModal()) amsRefreshFlushDeferred("modal");
                    return;
                }
            }
        });
        observer.observe(document.body, { attributes: true, attributeFilter: ["class"], subtree: true });
    }
}

/* The user clicked the topbar Refresh button. */
function amsManualRefresh() {
    if (typeof amsDbRefresh !== "function") return;
    amsDbRefresh({ reason: "manual", force: true });
}

function amsWritesBlocked() {
    if (typeof amsUserCanWriteCurrentPage !== "function") return false;
    return !amsUserCanWriteCurrentPage();
}

/* Persist an array collection back to SQL Server (wholesale replace). */
/* Wholesale-replace save with a durability safety net.

   The snapshot is stashed to localStorage BEFORE the PUT and cleared only on
   success. If the PUT fails - or the tab navigates / refreshes mid-flight -
   the edit survives and is replayed after the next successful login, so it can
   never be silently lost. The owner is captured up front because a hard 401
   clears the session inside amsApiFetch before the catch block runs. */
async function amsPersistCollection(putPath, owner, storageKey, snapshot, key) {
    AMS_DB_INFLIGHT_SAVES += 1;
    try {
        await amsApiPut(putPath, snapshot);
    } catch (e) {
        amsStashPendingWrite(owner, key, snapshot);
        if (typeof amsReportError === "function") {
            amsReportError({
                category: "client_save",
                message: "Save failed for " + String(key || ""),
                detail: (e && e.message) ? e.message : String(e),
                endpoint: String(putPath || "").slice(0, 200)
            });
        }
        if (typeof amsToast === "function") {
            amsToast("Save failed: " + e.message + " Your change is kept and will retry automatically.", "danger");
        }
        throw e;
    } finally {
        AMS_DB_INFLIGHT_SAVES = Math.max(0, AMS_DB_INFLIGHT_SAVES - 1);
    }
    /* Only drop the stash if it still holds the payload we just persisted - a
       newer concurrent save may have replaced it, and that must survive. */
    try {
        const cur = JSON.parse(localStorage.getItem(storageKey) || "null");
        const same = cur && JSON.stringify(cur.payload) === JSON.stringify(snapshot);
        if (same) amsClearPendingWrite(storageKey);
    } catch (e) { amsClearPendingWrite(storageKey); }
    amsInvalidateCollectionsCache();
    /* Pull the saved state back (cheap 200 -> apply -> repaint) so this tab
       and other open tabs converge on the same rows, then flush anything a
       modal/save deferral parked earlier. */
    amsRefreshFlushDeferred("save");
    amsDbRefresh({ reason: "save" });
}

async function amsDbSave(key) {
    if (amsWritesBlocked()) return;
    if (key !== "mobileHistory" && typeof amsFlushMobileHistorySave === "function") amsFlushMobileHistorySave();
    const getter = AMS_COLLECTIONS[key];
    if (!getter) return;
    const snapshot = getter();
    const sess = amsGetSession();
    const owner = sess && sess.username;
    const storageKey = amsPendingWriteKey(owner, key);
    /* Write-ahead: record the intended payload before sending so a mid-flight
       navigation cannot drop it. Removed again on success. */
    amsStashPendingWrite(owner, key, snapshot);
    await amsPersistCollection("/api/collection/" + key, owner, storageKey, snapshot, key);
}

/* Persist a document collection (object) back to SQL Server. */
async function amsDbSaveDoc(key) {
    if (amsWritesBlocked() && key !== "roleAccess") return;
    const getter = AMS_DOC_COLLECTIONS[key];
    if (!getter) return;
    const snapshot = getter();
    const sess = amsGetSession();
    const owner = sess && sess.username;
    const storageKey = amsPendingWriteKey(owner, key);
    amsStashPendingWrite(owner, key, snapshot);
    await amsPersistCollection("/api/collection/" + key, owner, storageKey, snapshot, key);
}

/* Persist whichever collection owns the given array reference (used by the
   master-table engine and other generic mutators that don't know the key). */
function amsDbKeyForArray(arr) {
    if (!arr) return null;
    for (const key of Object.keys(AMS_COLLECTIONS)) {
        if (AMS_COLLECTIONS[key]() === arr) return key;
    }
    return null;
}
async function amsDbSaveArray(arr) {
    const key = amsDbKeyForArray(arr);
    if (key) await amsDbSave(key);
}

/* Convenience: fire-and-forget save (keeps the UI responsive; errors still
   surface through amsDbSave's toast). */
/* Bulk import (and similar batch mutators) suspend fire-and-forget PUTs so
   overlapping wholesale replaces cannot wipe rows added earlier in the same
   pass. Callers MUST persist once after resume. */
let AMS_DB_SAVE_SUSPEND = 0;
function amsDbSuspendSaves() { AMS_DB_SAVE_SUSPEND += 1; }
function amsDbResumeSaves() { if (AMS_DB_SAVE_SUSPEND > 0) AMS_DB_SAVE_SUSPEND -= 1; }
function amsDbSavesSuspended() { return AMS_DB_SAVE_SUSPEND > 0; }

function amsDbSaveAsync(key) {
    amsInvalidateLookupCaches();
    if (!amsDbIsReady() || AMS_DB_SAVE_SUSPEND > 0) return;
    amsDbSave(key).catch(function () { /* amsDbSave already stashed + toasted */ });
}
function amsDbSaveDocAsync(key) {
    if (!amsDbIsReady() || AMS_DB_SAVE_SUSPEND > 0) return;
    amsDbSaveDoc(key).catch(function () { /* amsDbSaveDoc already stashed + toasted */ });
}

/* ---- durable pending-write stash -----------------------------------------
   A wholesale PUT can fail because the session truly died (token past its
   refresh window, e.g. the laptop slept for hours) or the API is briefly
   unreachable. Rather than silently discard the user's edit, snapshot the
   collection to localStorage so the next successful load (after re-login)
   replays it. This is the safety net behind the proactive token refresh. ---- */
const AMS_PENDING_WRITE_PREFIX = "ams_pending_write_v1:";

function amsPendingWriteKey(username, key) {
    return AMS_PENDING_WRITE_PREFIX + String(username || "anon").toLowerCase() + ":" + key;
}

function amsStashPendingWrite(username, key, payload) {
    try {
        localStorage.setItem(amsPendingWriteKey(username, key),
            JSON.stringify({ at: Date.now(), payload: payload }));
    } catch (e) { /* storage full / unavailable - best effort */ }
}

function amsPendingWriteKeysFor(username) {
    const prefix = AMS_PENDING_WRITE_PREFIX + String(username || "anon").toLowerCase() + ":";
    const keys = [];
    try {
        for (let i = 0; i < localStorage.length; i++) {
            const k = localStorage.key(i);
            if (k && k.indexOf(prefix) === 0) keys.push(k);
        }
    } catch (e) { /* storage unavailable */ }
    return keys;
}

function amsClearPendingWrite(storageKey) {
    try { localStorage.removeItem(storageKey); } catch (e) { /* ignore */ }
}

/* Re-send any stashed writes for the signed-in user, then clear each on success.
   Runs once after the collections load so a recovered session keeps edits that
   failed while it was logged out. */
async function amsReplayPendingWrites() {
    const sess = amsGetSession();
    if (!sess || !sess.username) return;
    const keys = amsPendingWriteKeysFor(sess.username);
    for (const storageKey of keys) {
        const key = storageKey.split(":").pop();
        if (!AMS_COLLECTIONS[key] && !AMS_DOC_COLLECTIONS[key]) { amsClearPendingWrite(storageKey); continue; }
        let payload = null;
        try { payload = JSON.parse(localStorage.getItem(storageKey) || "null"); } catch (e) { payload = null; }
        if (!payload || payload.payload === undefined) { amsClearPendingWrite(storageKey); continue; }
        try {
            await amsApiPut("/api/collection/" + key, payload.payload);
            amsClearPendingWrite(storageKey);
            if (typeof amsToast === "function") amsToast("Recovered unsaved change to " + key + ".", "success");
        } catch (e) {
            if (typeof amsReportError === "function") {
                amsReportError({
                    category: "client_save",
                    message: "Pending write replay failed for " + String(key || ""),
                    detail: (e && e.message) ? e.message : String(e),
                    endpoint: "/api/collection/" + key
                });
            }
            /* Still failing (offline / still unauthorized) - keep it for next time. */
            return;
        }
    }
}

/* ---- unload guard --------------------------------------------------------
   Warn before leaving while a save is still in flight, so a fast refresh
   cannot abort the PUT that carries the user's edit. ------------------------- */
let AMS_DB_INFLIGHT_SAVES = 0;
(function amsInstallUnloadGuard() {
    if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;
    window.addEventListener("beforeunload", function (e) {
        if (AMS_NAVIGATING_AWAY) return;
        if (AMS_DB_INFLIGHT_SAVES > 0) {
            e.preventDefault();
            e.returnValue = "Saving... please wait a moment before leaving.";
            return e.returnValue;
        }
    });
})();

/* Converts stored ISO date (yyyy-mm-dd) to dd-mm-yyyy for display in the UI.
   Non-ISO stored values (Excel import leftovers) are normalised first. */
function amsFormatDate(iso) {
    const canonical = amsParseDMY(iso);
    if (!canonical) return iso ? String(iso) : "";
    const [y, m, d] = canonical.split("-");
    return `${d}-${m}-${y}`;
}

/* Last assignment / issue date stored on an asset, mobile, or SIM. Prefers
   assignedDate / issueDate, then the newest history row whose action is an
   assignment. Used by printed Issue Forms so Date of Issue is the real
   handover date, not the day the form is generated. */
function amsItemLastIssueDate(item) {
    if (!item) return "";
    if (item.assignedDate) return item.assignedDate;
    if (item.issueDate) return item.issueDate;
    const hist = item.history;
    if (!Array.isArray(hist) || !hist.length) return "";
    for (let i = hist.length - 1; i >= 0; i--) {
        const act = String(hist[i].action || "");
        if (act.indexOf("Assigned") === 0 || act.indexOf("Reassigned") === 0 || act.indexOf("Assignment updated") === 0) {
            return hist[i].date || "";
        }
    }
    return "";
}

function amsPrintItemIssueDate(item) {
    const formatted = amsFormatDate(amsItemLastIssueDate(item));
    return formatted || "-";
}

function amsAppendItemRemark(item, note) {
    if (!item || !note) return;
    const existing = (item.remarks || "").trim();
    item.remarks = existing ? `${existing} | ${note}` : note;
}

function amsIsLifecycleRemarkPart(part) {
    const t = String(part || "").trim();
    if (!t) return false;
    if (t.indexOf("User has exited") !== -1) return true;
    if (t.indexOf("Replacement for ") !== -1) return true;
    if (t.indexOf("Returned with linked mobile") !== -1) return true;
    if (t.indexOf("Returned with mobile swap") !== -1) return true;
    if (t.indexOf("Given to ") !== -1 && t.indexOf("User has exited") !== -1) return true;
    return false;
}

function amsSplitRemarkParts(text) {
    const live = [];
    const lifecycle = [];
    String(text || "").split(" | ").forEach(part => {
        const t = String(part || "").trim();
        if (!t) return;
        if (amsIsLifecycleRemarkPart(t)) lifecycle.push(t);
        else live.push(t);
    });
    return { live: live.join(" | "), lifecycle };
}

function amsLiveRemarksOnly(text) {
    return amsSplitRemarkParts(text).live;
}

function amsAppendLifecycleNote(item, note, kind) {
    if (!item || !note) return;
    const text = String(note).trim();
    if (!text) return;
    if (!Array.isArray(item.lifecycleNotes)) item.lifecycleNotes = [];
    const already = item.lifecycleNotes.some(n => n && String(n.text || "") === text);
    if (!already) {
        item.lifecycleNotes.push({
            date: new Date().toISOString().slice(0, 10),
            kind: kind || "note",
            text,
        });
    }
}

function amsItemLifecycleText(item) {
    if (!item) return "";
    const parts = [];
    (Array.isArray(item.lifecycleNotes) ? item.lifecycleNotes : []).forEach(n => {
        const t = n && (n.text || n.note);
        if (t && parts.indexOf(t) === -1) parts.push(t);
    });
    if (item.exitNote && parts.indexOf(item.exitNote) === -1) parts.push(item.exitNote);
    amsSplitRemarkParts(item.remarks).lifecycle.forEach(t => {
        if (parts.indexOf(t) === -1) parts.push(t);
    });
    const replacement = amsItemReplacementRemarkText(item);
    if (replacement && parts.indexOf(replacement) === -1
        && !parts.some(p => p.indexOf("Replacement for ") !== -1)) {
        parts.push(replacement);
    }
    return parts.join(" | ");
}

function amsReplacementRemark(oldItem, date, reason, extraNote) {
    const oldId = typeof amsBaseDisplayId === "function"
        ? (amsBaseDisplayId(oldItem) || "")
        : ((oldItem && (oldItem.id || oldItem.simId)) || "");
    const dateText = amsFormatDate(date) || date || "";
    const reasonBits = [reason, extraNote].filter(Boolean).join(" - ");
    return `Replacement for ${oldId} on ${dateText}. Reason: ${reasonBits}`;
}

/* Marks an item as the replacement record for an old asset/mobile that has no
   record in the system. The item itself stays the record; no old row is created
   or linked. Shared by the Replace flow and the Assign modal checkmark. */
function amsApplyNoOldRecordReplacement(item, opts) {
    if (!item) return null;
    const data = opts || {};
    const date = data.date || new Date().toISOString().slice(0, 10);
    const reason = String(data.reason || "").trim();
    const note = String(data.note || "").trim();
    item.replacesAssetId = "";
    item.replacesPurchaseDate = "";
    item.replacesReason = reason;
    item.replacesNote = note;
    item.noOldRecord = true;
    amsAppendLifecycleNote(item, amsReplacementRemark({ id: "" }, date, reason, note), "replace");
    const event = data.event;
    if (event && typeof amsPushItemHistory === "function") {
        const kind = data.kind || "asset";
        amsPushItemHistory(item, kind, {
            date: date,
            action: "Replaced old asset (NO OLD RECORD) - replacement recorded",
            note: `Reason: ${reason}${note ? ` - ${note}` : ""}`,
            empId: event.empId || "",
            empName: event.empName || "",
            empDept: event.empDept || "",
            assetIdFull: event.assetIdFull || "",
            statusLabel: event.statusLabel || "",
            accessories: event.accessories || "",
            assignedToSubordinate: event.assignedToSubordinate !== undefined ? event.assignedToSubordinate : (item.assignedToSubordinate || null),
            assignedSubText: event.assignedSubText !== undefined ? event.assignedSubText : (item.assignedSubText || null),
        });
    }
    return { date: date, reason: reason, note: note };
}

function amsClearNoOldRecordReplacement(item) {
    if (!item) return;
    item.noOldRecord = false;
    item.replacesAssetId = "";
    item.replacesPurchaseDate = "";
    item.replacesReason = "";
    item.replacesNote = "";
}

function amsItemReplacementDate(item) {
    if (!item) return "";
    if (item.assignedDate) return item.assignedDate;
    const hist = Array.isArray(item.history) ? item.history : [];
    for (let i = hist.length - 1; i >= 0; i--) {
        const act = String((hist[i] && hist[i].action) || "");
        if (act.indexOf("Replacement") !== -1 || act.indexOf("Replaced") !== -1) {
            if (hist[i].date) return hist[i].date;
        }
    }
    return "";
}

function amsItemReplacementRemarkText(item) {
    if (!item) return "";
    const oldId = item.replacesAssetId || "";
    const reasonBits = [item.replacesReason, item.replacesNote].filter(Boolean).join(" - ");
    if (!oldId && !reasonBits) return "";
    const dateText = amsFormatDate(amsItemReplacementDate(item)) || amsItemReplacementDate(item) || "";
    const idBit = oldId || "previous item";
    const dateBit = dateText ? ` on ${dateText}` : "";
    const reasonBit = reasonBits ? ` Reason: ${reasonBits}` : "";
    return `Replacement for ${idBit}${dateBit}.${reasonBit}`;
}

function amsItemPrintRemarksText(item) {
    if (!item) return "";
    return amsLiveRemarksOnly(item.remarks);
}

function amsItemPrintLifecycleText(item) {
    if (!item) return "";
    return amsItemLifecycleText(item);
}

function amsFormatRemarksHtml(text) {
    if (!text) return "";
    return String(text).split(" | ").map(part => amsEsc(part)).join(" <strong>|</strong> ");
}

function amsStripLifecycleFromLiveRemarks(item) {
    if (!item) return false;
    const split = amsSplitRemarkParts(item.remarks);
    let changed = false;
    if (split.lifecycle.length) {
        split.lifecycle.forEach(t => amsAppendLifecycleNote(item, t, t.indexOf("Replacement for ") !== -1 ? "replace" : (t.indexOf("User has exited") !== -1 ? "exit" : "return")));
        const next = split.live;
        if (String(item.remarks || "").trim() !== next) {
            item.remarks = next;
            changed = true;
        }
    }
    if (item.replacesAssetId || item.replacesReason) {
        const note = amsItemReplacementRemarkText(item);
        if (note) amsAppendLifecycleNote(item, note, "replace");
    }
    return changed;
}

function amsBackfillReplacementRemarks() {
    const packs = [
        { arr: typeof DUMMY_ASSETS !== "undefined" ? DUMMY_ASSETS : [], key: "assets" },
        { arr: typeof DUMMY_MOBILES !== "undefined" ? DUMMY_MOBILES : [], key: "mobiles" },
        { arr: typeof AMS_DUMMY_SIM_CARDS !== "undefined" ? AMS_DUMMY_SIM_CARDS : [], key: "simCards" },
    ];
    packs.forEach(pack => {
        let changed = false;
        pack.arr.forEach(item => {
            if (amsStripLifecycleFromLiveRemarks(item)) changed = true;
        });
        if (changed) amsDbSaveAsync(pack.key);
    });
    return false;
}

/* Normalises any imported / stored date to ISO yyyy-mm-dd for <input type="date">.
   Accepts: yyyy-mm-dd (already ISO, must not be swapped), dd-mm-yyyy (template),
   slash/dot variants, US m/d/yyyy when the day is > 12, named months, Excel
   serials, and Date objects. Unrecognised values return "". */
function amsParseDMY(dmy) {
    if (dmy == null || dmy === "") return "";
    const pad = n => String(n).padStart(2, "0");
    const isoFromParts = (y, mo, d) => {
        const year = Number(y);
        const month = Number(mo);
        const day = Number(d);
        if (!year || month < 1 || month > 12 || day < 1 || day > 31) return "";
        return `${String(year).padStart(4, "0")}-${pad(month)}-${pad(day)}`;
    };
    const expandYear = y => {
        const s = String(y);
        if (s.length !== 2) return s;
        const n = parseInt(s, 10);
        return String(n >= 70 ? 1900 + n : 2000 + n);
    };
    if (dmy instanceof Date && !isNaN(dmy.getTime())) {
        return isoFromParts(dmy.getFullYear(), dmy.getMonth() + 1, dmy.getDate());
    }
    let s = String(dmy).trim();
    if (!s) return "";
    s = s.replace(/[T\s]\d{1,2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/i, "");

    if (/^\d+(\.\d+)?$/.test(s)) {
        const n = Number(s);
        if (n >= 20000 && n < 80000) {
            const utc = Date.UTC(1899, 11, 30) + Math.round(n) * 86400000;
            const dt = new Date(utc);
            return isoFromParts(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
        }
    }

    let m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/);
    if (m) return isoFromParts(m[1], m[2], m[3]);

    m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})$/);
    if (m) {
        let day = parseInt(m[1], 10);
        let month = parseInt(m[2], 10);
        const year = expandYear(m[3]);
        if (day <= 12 && month > 12) {
            const tmp = day; day = month; month = tmp;
        }
        return isoFromParts(year, month, day);
    }

    const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12 };
    m = s.match(/^(\d{1,2})[-/. ]([A-Za-z]+)[-/. ,]+(\d{2,4})$/);
    if (m) {
        const month = MONTHS[m[2].slice(0, 3).toLowerCase()];
        if (month) return isoFromParts(expandYear(m[3]), month, m[1]);
    }
    m = s.match(/^([A-Za-z]+)[-/. ]+(\d{1,2}),?[-/. ]+(\d{2,4})$/);
    if (m) {
        const month = MONTHS[m[1].slice(0, 3).toLowerCase()];
        if (month) return isoFromParts(expandYear(m[3]), month, m[2]);
    }
    return "";
}

/* Toast notification - types: info | success | warning | danger */
function amsToast(message, type) {
    type = type || "info";
    /* Settings > Notifications can turn popups off (history still records) */
    if (!amsGetToastEnabled()) return;
    let container = document.getElementById("amsToastContainer");
    if (!container) {
        container = document.createElement("div");
        container.id = "amsToastContainer";
        container.className = "ams-toast-container";
        document.body.appendChild(container);
    }
    const toast = document.createElement("div");
    toast.className = `ams-toast ams-toast-${type}`;
    toast.textContent = message;
    toast.addEventListener("click", () => {
        toast.classList.remove("show");
        setTimeout(() => toast.remove(), 250);
    });
    container.appendChild(toast);
    const raf = typeof requestAnimationFrame === "function" ? requestAnimationFrame : (cb) => setTimeout(cb, 0);
    raf(() => toast.classList.add("show"));
    setTimeout(() => {
        toast.classList.remove("show");
        setTimeout(() => toast.remove(), 250);
    }, 3500);
}

/* ---- Password rules + live checklist ---------------------------------------
   Mirrors server/ams_django/ams/passwords.py (MIN_LENGTH 8, MAX_LENGTH 128,
   upper, lower, digit, symbol). Every new-password input shows this checklist
   live: each condition is red until it is met, then turns green. */
const AMS_PW_MIN_LENGTH = 8;
const AMS_PW_MAX_LENGTH = 128;
const AMS_PW_MESSAGE = "Password must be 8-128 characters and include an uppercase letter, a lowercase letter, a digit and a symbol.";
const AMS_PW_RULE_KEYS = ["length", "upper", "lower", "digit", "symbol"];
const AMS_PW_RULE_LABELS = {
    length: "8-128 characters",
    upper: "At least one uppercase letter (A-Z)",
    lower: "At least one lowercase letter (a-z)",
    digit: "At least one number (0-9)",
    symbol: "At least one special character (e.g. ! @ # $ %)"
};

function amsPasswordChecks(pw, confirm) {
    const v = String(pw == null ? "" : pw);
    const c = { length: v.length >= AMS_PW_MIN_LENGTH && v.length <= AMS_PW_MAX_LENGTH };
    let upper = false, lower = false, digit = false, symbol = false;
    for (const ch of v) {
        if (ch >= "A" && ch <= "Z") upper = true;
        else if (ch >= "a" && ch <= "z") lower = true;
        else if (ch >= "0" && ch <= "9") digit = true;
        else symbol = true;
    }
    c.upper = upper;
    c.lower = lower;
    c.digit = digit;
    c.symbol = symbol;
    if (confirm !== undefined) c.match = v.length > 0 && v === String(confirm == null ? "" : confirm);
    return c;
}

function amsIsValidPassword(pw) {
    if (!pw) return false;
    const checks = amsPasswordChecks(pw);
    return AMS_PW_RULE_KEYS.every(function (k) { return checks[k]; });
}

function amsPasswordChecklistHtml(id) {
    return '<ul class="ams-pw-checks" id="' + id + '" aria-live="polite">'
        + AMS_PW_RULE_KEYS.map(function (k) {
            return '<li class="ams-pw-check" data-rule="' + k + '">' + AMS_PW_RULE_LABELS[k] + '</li>';
        }).join("")
        + '<li class="ams-pw-check" data-rule="match">Passwords match</li>'
        + '</ul>';
}

function amsPasswordChecklistUpdate(id, pw, confirm) {
    const list = document.getElementById(id);
    if (!list) return null;
    const checks = amsPasswordChecks(pw, confirm);
    Array.prototype.forEach.call(list.querySelectorAll(".ams-pw-check"), function (li) {
        const rule = li.getAttribute("data-rule");
        if (!(rule in checks)) return;
        const ok = !!checks[rule];
        li.classList.toggle("is-ok", ok);
        li.classList.toggle("is-bad", !ok);
    });
    return checks;
}

function amsPasswordChecklistBind(inputId, listId, confirmId) {
    const input = document.getElementById(inputId);
    if (!input) return null;
    const list = document.getElementById(listId);
    if (list && !confirmId) {
        const matchRow = list.querySelector('.ams-pw-check[data-rule="match"]');
        if (matchRow) matchRow.parentNode.removeChild(matchRow);
    }
    const sync = function () {
        const confirmEl = confirmId ? document.getElementById(confirmId) : null;
        return amsPasswordChecklistUpdate(listId, input.value,
            confirmEl ? confirmEl.value : undefined);
    };
    input.addEventListener("input", sync);
    if (confirmId) {
        const confirmEl = document.getElementById(confirmId);
        if (confirmEl) confirmEl.addEventListener("input", sync);
    }
    return sync();
}

/* Escapes a value for safe CSV output */
function amsCsvRow(arr) {
    return arr.map(v => {
        v = v === null || v === undefined ? "" : String(v);
        return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v;
    }).join(",");
}

/* Parses CSV text into an array of arrays (handles quoted fields) */
function amsParseCsv(text) {
    const rows = []; let row = [], field = "", inQuotes = false;
    text = text.replace(/\r\n/g, "\n");
    for (let i = 0; i < text.length; i++) {
        const c = text[i];
        if (inQuotes) {
            if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else inQuotes = false; }
            else field += c;
        } else {
            if (c === '"') inQuotes = true;
            else if (c === ",") { row.push(field); field = ""; }
            else if (c === "\n") { row.push(field); rows.push(row); row = []; field = ""; }
            else field += c;
        }
    }
    if (field.length || row.length) { row.push(field); rows.push(row); }
    return rows.filter(r => r.length > 1 || (r[0] !== undefined && r[0] !== ""));
}

/* Triggers a browser download for text content (CSV / TXT export) */
function amsDownloadFile(content, filename, mime) {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click(); document.body.removeChild(a);
    URL.revokeObjectURL(url);
}

/* Shows the shared "Import report" modal after a bulk CSV import.
   results: [ { row, record, result, reason } ] where result is one of
   "added" | "updated" | "skipped" | "error". Rows skipped because of a missing
   Department / Designation carry `missingDept` / `missingDesig` tags so a
   Supreme Root user can add those lookups right from the report. The modal is
   built on the fly (no page markup needed) using only theme-variable styles. */
function amsShowImportReport(results) {
    document.getElementById("amsImportReportOverlay")?.remove();

    const count = r => results.filter(x => x.result === r).length;
    const added = count("added"), updated = count("updated");
    const skipped = count("skipped"), errors = count("error");
    const total = results.length;

    const chip = (label, value, cls) => `
        <span class="badge ${cls}" style="font-size:12px; padding:6px 10px; display:inline-flex; align-items:center; gap:6px;">
            ${label}: <strong>${value}</strong>
        </span>`;

    const rowsHtml = results.length
        ? results.map(r => `
            <tr>
                <td class="mono">${amsEsc(r.row)}</td>
                <td>${amsEsc(r.record || "-")}</td>
                <td>
                    ${r.result === "added" ? `<span class="badge badge-green">Added</span>`
                        : r.result === "updated" ? `<span class="badge badge-blue">Updated</span>`
                        : r.result === "skipped" ? `<span class="badge badge-amber">Skipped</span>`
                        : `<span class="badge badge-red">Error</span>`}
                </td>
                <td>${amsEsc(r.reason || "")}</td>
            </tr>`).join("")
        : `<tr><td colspan="4" style="text-align:center; color:var(--text-secondary);">No rows were read from the file.</td></tr>`;

    /* ---- Missing lookups quick-add (Supreme Root only) ---- */
    const isSupreme = typeof amsGetViewingAsRole === "function" && amsGetViewingAsRole() === "Supreme Root";
    const missingDepts = [...new Set(results.filter(r => r.missingDept).map(r => r.missingDept).filter(Boolean))];
    const missingDesigs = [...new Set(results.filter(r => r.missingDesig).map(r => r.missingDesig).filter(Boolean))];
    let lookupsHtml = "";
    if (isSupreme && (missingDepts.length || missingDesigs.length)) {
        const deptChips = missingDepts.map(d => `
            <span class="badge badge-amber lookup-chip" style="padding:5px 10px; display:inline-flex; align-items:center; gap:8px;"
                  data-missing-dept="${amsEsc(d)}">
                Department: <strong>${amsEsc(d)}</strong>
                <button class="btn btn-primary" style="padding:3px 10px; font-size:12px;" data-add-dept="${amsEsc(d)}">Add</button>
            </span>`).join("");
        const desigChips = missingDesigs.map(d => `
            <span class="badge badge-amber lookup-chip" style="padding:5px 10px; display:inline-flex; align-items:center; gap:8px;"
                  data-missing-desig="${amsEsc(d)}">
                Designation: <strong>${amsEsc(d)}</strong>
                <button class="btn btn-primary" style="padding:3px 10px; font-size:12px;" data-add-desig="${amsEsc(d)}">Add</button>
            </span>`).join("");
        lookupsHtml = `
            <div style="border:1px solid var(--border); border-radius:8px; padding:10px 12px; margin-bottom:12px; background:var(--bg-elevated);">
                <div style="font-weight:700; margin-bottom:6px;">Missing lookups from this file (Supreme Root)</div>
                <div style="color:var(--text-secondary); font-size:12px; margin-bottom:8px;">
                    The import file uses ${missingDepts.length + missingDesigs.length} lookup(s) not in the masters yet.
                    Add them here, then re-import the file to add the skipped rows.
                </div>
                <div style="display:flex; gap:8px; flex-wrap:wrap;" id="amsMissingLookups">
                    ${deptChips}${desigChips}
                </div>
            </div>`;
    }

    const overlay = document.createElement("div");
    overlay.className = "modal-overlay open";
    overlay.id = "amsImportReportOverlay";
    overlay.style.display = "flex";
    overlay.innerHTML = `
        <div class="modal" style="width:720px; max-width:92vw;">
            <div class="modal-header">
                <h3>Import Report</h3>
                <button class="modal-close" data-ams-close-import-report>&times;</button>
            </div>
            <div class="modal-body">
                <div style="display:flex; gap:8px; flex-wrap:wrap; margin-bottom:12px;">
                    ${chip("Total rows", total, "badge-grey")}
                    ${chip("Added", added, "badge-green")}
                    ${chip("Updated", updated, "badge-blue")}
                    ${chip("Skipped", skipped, "badge-amber")}
                    ${chip("Errors", errors, "badge-red")}
                </div>
                ${lookupsHtml}
                <div style="border:1px solid var(--border); border-radius:8px;">
                    <table class="table" style="margin:0;">
                        <thead>
                            <tr><th style="width:56px;">Row</th><th>Record</th><th style="width:110px;">Result</th><th>Reason</th></tr>
                        </thead>
                        <tbody>${rowsHtml}</tbody>
                    </table>
                </div>
            </div>
            <div class="modal-footer">
                <button class="btn btn-secondary" id="ams-download-import-report">Download Report</button>
                <button class="btn btn-primary" data-ams-close-import-report>Done</button>
            </div>
        </div>`;

    document.body.appendChild(overlay);

    /* ---- Wire: close + download report ---- */
    overlay.addEventListener("click", (ev) => {
        if (ev.target === overlay || ev.target.closest("[data-ams-close-import-report]")) {
            overlay.remove();
        }
    });
    const dlBtn = document.getElementById("ams-download-import-report");
    if (dlBtn) dlBtn.addEventListener("click", () => {
        const headers = ["Row", "Record", "Result", "Reason"];
        const rows = results.map(r => [r.row, r.record, r.result, r.reason]);
        amsExportXlsx("Import_Report", headers, rows);
    });

    /* ---- Wire: quick-add missing Department / Designation ---- */
    overlay.addEventListener("click", (ev) => {
        const addDeptBtn = ev.target.closest("[data-add-dept]");
        if (addDeptBtn) { amsQuickAddDeptFromReport(addDeptBtn.getAttribute("data-add-dept"), addDeptBtn); return; }
        const addDesigBtn = ev.target.closest("[data-add-desig]");
        if (addDesigBtn) { amsQuickAddDesigFromReport(addDesigBtn.getAttribute("data-add-desig"), addDesigBtn); return; }
        const saveDept = ev.target.closest("[data-save-dept]");
        if (saveDept) {
            const wrap = saveDept.closest("[data-dept-editor]");
            const short = wrap.querySelector("[data-dept-short]").value.trim().toUpperCase();
            const name = saveDept.getAttribute("data-save-dept");
            if (!short) { amsToast("Shortform is required for the department.", "warning"); return; }
            if (amsDeptKnown(name)) { amsToast("Department already exists.", "warning"); return; }
            amsEnsureDepartment(name, short); /* adds to BOTH masters + persists */
            amsToast(`Department "${name}" added to the Department Master.`, "success");
            const chip = wrap.closest(".lookup-chip");
            if (chip) chip.outerHTML = `<span class="badge badge-green" style="padding:5px 10px;">Department: <strong>${amsEsc(name)}</strong> - added</span>`;
        }
    });
}

/* Inline editor for adding a missing Department straight from the Import Report */
function amsQuickAddDeptFromReport(name, btn) {
    if (amsDeptKnown(name)) {
        btn.outerHTML = `<span class="badge badge-green">Added</span>`;
        return;
    }
    const suggestion = (name.replace(/[^a-zA-Z]/g, "").slice(0, 3) || "NEW").toUpperCase();
    btn.closest(".lookup-chip").outerHTML = `
        <span class="badge badge-amber lookup-chip" style="padding:5px 10px; display:inline-flex; align-items:center; gap:8px;" data-dept-editor="${amsEsc(name)}">
            Department: <strong>${amsEsc(name)}</strong>
            <input type="text" value="${amsEsc(suggestion)}" maxlength="4" style="width:60px; padding:3px 6px; font-size:12px;" data-dept-short title="Shortform used inside AMS Employee IDs (max 4 letters)">
            <button class="btn btn-primary" style="padding:3px 10px; font-size:12px;" data-save-dept="${amsEsc(name)}">Save</button>
        </span>`;
}

/* Adds a missing Designation straight from the Import Report (no extra data needed) */
function amsQuickAddDesigFromReport(name, btn) {
    if (amsDesigKnown(name)) {
        btn.outerHTML = `<span class="badge badge-green">Added</span>`;
        return;
    }
    amsEnsureDesignation(name); /* adds to BOTH masters + persists */
    amsToast(`Designation "${name}" added to the Designation Master.`, "success");
    btn.closest(".lookup-chip").outerHTML = `<span class="badge badge-green" style="padding:5px 10px;">Designation: <strong>${amsEsc(name)}</strong> - added</span>`;
}

/* Escapes text for safe HTML insertion */
function amsEsc(str) {
    return String(str == null ? "" : str)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

/* Unique, trimmed, case-insensitive values for toolbar filter dropdowns. */
function amsUniqueSorted(values) {
    const seen = {};
    const out = [];
    (values || []).forEach(v => {
        const s = String(v == null ? "" : v).trim();
        if (!s) return;
        const k = s.toLowerCase();
        if (seen[k]) return;
        seen[k] = true;
        out.push(s);
    });
    out.sort(amsSortAlpha);
    return out;
}

function amsSortAlpha(a, b) {
    return String(a == null ? "" : a).localeCompare(String(b == null ? "" : b), undefined, { numeric: true, sensitivity: "base" });
}

function amsSortedStrings(values) {
    return (values || []).slice().sort(amsSortAlpha);
}

function amsSortEmployeesByName(emps) {
    return (emps || []).slice().sort((a, b) => {
        const na = (a && (a.name || ((typeof getEmployeeFullName === "function") ? getEmployeeFullName(a) : ""))) || "";
        const nb = (b && (b.name || ((typeof getEmployeeFullName === "function") ? getEmployeeFullName(b) : ""))) || "";
        const c = amsSortAlpha(na, nb);
        if (c) return c;
        return amsSortAlpha((a && (a.dept || a.department)) || "", (b && (b.dept || b.department)) || "");
    });
}

function amsIsPinnedSelectOption(o) {
    const value = typeof o === "object" ? String(o.value == null ? "" : o.value) : "";
    const label = typeof o === "object" ? String(o.label == null ? "" : o.label) : String(o == null ? "" : o);
    if (!value && typeof o === "object") return true;
    if (value === "__other__" || value === "__personal__") return true;
    return /^(none|all|select)\b/i.test(label.trim()) || /not in user master/i.test(label);
}

function amsSortSelectOptions(opts) {
    const pinned = [];
    const rest = [];
    (opts || []).forEach(o => (amsIsPinnedSelectOption(o) ? pinned : rest).push(o));
    rest.sort((a, b) => {
        const la = typeof a === "object" ? a.label : a;
        const lb = typeof b === "object" ? b.label : b;
        return amsSortAlpha(la, lb);
    });
    return pinned.concat(rest);
}

function amsActiveSiteNames() {
    return amsSortedStrings((AMS_DUMMY_SITES || []).filter(s => s.active !== false).map(s => s.name));
}

function amsActiveDepartmentNames() {
    return amsSortedStrings((AMS_DUMMY_DEPARTMENTS || []).map(d => d.name).filter(Boolean));
}

function amsActiveAssetTypeNames() {
    return amsSortedStrings((AMS_DUMMY_ASSET_TYPES || []).filter(t => t.active).map(t => t.name));
}

/* Rebuilds a <select> while keeping the current value when it is still valid. */
function amsFillSelectOptions(selectEl, allLabel, values) {
    if (!selectEl) return;
    const prev = selectEl.value;
    const list = amsSortedStrings(values || []);
    selectEl.innerHTML = `<option value="">${amsEsc(allLabel)}</option>` +
        list.map(v => `<option value="${amsEsc(v)}">${amsEsc(v)}</option>`).join("");
    if (prev && (prev === "" || list.indexOf(prev) !== -1)) selectEl.value = prev;
}

/* Company Employee ID for a history / report row. Stored empId may be the
   hidden AMS ID (portal view-model) or the company ID; never show AMS IDs
   except on Supreme Root-only screens. */
function amsHistoryEmpDisplayId(h) {
    if (!h) return "";
    const raw = h.empId || h.empCode || "";
    if (!raw) return "";
    const emp = (typeof findEmployeeAny === "function" && findEmployeeAny(raw))
        || (typeof amsGetEmployeeByAmsId === "function" && amsGetEmployeeByAmsId(raw))
        || null;
    return emp ? amsGetEmployeeDisplayId(emp) : raw;
}

/* =============================================================================
   2) NOTIFICATIONS  (toast + persistent bell + append-only activity log)
   ===========================================================================*/

const AMS_NOTIF_STORAGE_KEY = "ams_notifications";
const AMS_NOTIF_MAX = 50;
const AMS_DUMMY_NOTIFICATIONS = [];

function amsGetNotifications() {
    return AMS_DUMMY_NOTIFICATIONS;
}
function amsSaveNotifications(list) {
    AMS_DUMMY_NOTIFICATIONS.length = 0;
    if (Array.isArray(list) && list.length) {
        AMS_DUMMY_NOTIFICATIONS.push.apply(
            AMS_DUMMY_NOTIFICATIONS,
            list.slice(0, AMS_NOTIF_MAX).map(n => Object.assign({}, n))
        );
    }
    amsDbSaveAsync("notifications");
    amsRenderBell();
}

async function amsMigrateNotificationsFromLocal() {
    if (AMS_DUMMY_NOTIFICATIONS.length) return false;
    let local = [];
    try { local = JSON.parse(localStorage.getItem(AMS_NOTIF_STORAGE_KEY) || "[]") || []; }
    catch (e) { local = []; }
    if (!Array.isArray(local) || !local.length) return false;
    AMS_DUMMY_NOTIFICATIONS.push.apply(AMS_DUMMY_NOTIFICATIONS, local.slice(0, AMS_NOTIF_MAX));
    try { await amsDbSave("notifications"); } catch (e) { return false; }
    try { localStorage.removeItem(AMS_NOTIF_STORAGE_KEY); } catch (e) { /* ignore */ }
    amsRenderBell();
    return true;
}

/* Separate from the bell on purpose - the bell's "Clear All" must never erase
   the permanent audit trail Log Report reads from. Append-only from amsNotify().
   SQL collection activityLog is the source of truth; localStorage is a cache. */
const AMS_LOG_STORAGE_KEY = "ams_activity_log";
const AMS_LOG_MAX = 1000;
const AMS_DUMMY_ACTIVITY_LOG = [];
const AMS_DUMMY_ASSIGNMENT_EVENTS = [];
/* Append-only mobile lifecycle ledger persisted to dbo.ams_mobile_history.
   Each row is one event from a mobile's history (or the initial purchase
   entry / a historical replace) so the Mobile Report never depends on
   history[] living only inside ams_mobiles.data_json. */
const AMS_MOBILE_HISTORY = [];
const AMS_MOBILE_HISTORY_MAX = 5000;

function amsGetActivityLog() {
    return AMS_DUMMY_ACTIVITY_LOG;
}
function amsSaveActivityLog(list) {
    AMS_DUMMY_ACTIVITY_LOG.length = 0;
    if (Array.isArray(list) && list.length) {
        AMS_DUMMY_ACTIVITY_LOG.push.apply(AMS_DUMMY_ACTIVITY_LOG, list.slice(0, AMS_LOG_MAX));
    }
    try { localStorage.setItem(AMS_LOG_STORAGE_KEY, JSON.stringify(AMS_DUMMY_ACTIVITY_LOG)); } catch (e) { /* storage full */ }
    amsDbSaveAsync("activityLog");
}

function amsActorMeta() {
    const sess = typeof amsGetSession === "function" ? amsGetSession() : null;
    return {
        actorUsername: sess && sess.username ? String(sess.username) : "",
        actorRole: (typeof amsGetViewingAsRole === "function") ? amsGetViewingAsRole() : "Standard User",
    };
}

function amsItemKindOf(item) {
    if (!item) return "asset";
    if (item.simId && !item.serialNumber && !item.imei1) return "sim";
    if (typeof DUMMY_MOBILES !== "undefined" && DUMMY_MOBILES.indexOf(item) !== -1) return "mobile";
    if (typeof AMS_DUMMY_SIM_CARDS !== "undefined" && AMS_DUMMY_SIM_CARDS.indexOf(item) !== -1) return "sim";
    if (typeof DUMMY_ASSETS !== "undefined" && DUMMY_ASSETS.indexOf(item) !== -1) return "asset";
    if (item.simId) return "sim";
    if (item.imei1 || item.imei2 || item.simMobileNo) return "mobile";
    return "asset";
}

function amsItemKeyOf(item, kind) {
    if (!item) return "";
    if (kind === "sim") return item.simId || "";
    if (typeof amsBaseDisplayId === "function") return amsBaseDisplayId(item) || item.id || "";
    return item.id || item.amsAssetId || "";
}

function amsAccessoriesText(value) {
    if (Array.isArray(value)) return value.filter(Boolean).join(", ");
    return value ? String(value) : "";
}

function amsRecordAssignmentEvent(item, kind, hist) {
    if (!hist) return;
    kind = kind || amsItemKindOf(item);
    const actor = amsActorMeta();
    const event = {
        date: hist.date || new Date().toISOString().slice(0, 10),
        action: hist.action || "",
        itemKind: kind,
        itemKey: amsItemKeyOf(item, kind),
        assignedTo: (item && item.assignedTo) || hist.assignedTo || "",
        empId: hist.empId || "",
        empName: hist.empName || "",
        empDept: hist.empDept || "",
        assignedToSubordinate: (item && item.assignedToSubordinate) || hist.assignedToSubordinate || null,
        assignedSubText: (item && item.assignedSubText) || hist.assignedSubText || null,
        accessories: amsAccessoriesText(hist.accessories),
        statusLabel: hist.statusLabel || (item && item.status) || "",
        assetIdFull: hist.assetIdFull || (item && item.id) || "",
        remarks: hist.remarks || hist.note || "",
        actorUsername: actor.actorUsername,
        actorRole: actor.actorRole,
    };
    AMS_DUMMY_ASSIGNMENT_EVENTS.unshift(event);
    amsSaveAssignmentEventsSoon();
}

let AMS_ASSIGNMENT_SAVE_TIMER = null;
function amsSaveAssignmentEventsSoon() {
    if (AMS_ASSIGNMENT_SAVE_TIMER) clearTimeout(AMS_ASSIGNMENT_SAVE_TIMER);
    AMS_ASSIGNMENT_SAVE_TIMER = setTimeout(() => {
        AMS_ASSIGNMENT_SAVE_TIMER = null;
        amsDbSaveAsync("assignmentEvents");
    }, 50);
}

function amsMobileHistoryBaseId(item) {
    if (!item) return "";
    if (typeof amsBaseDisplayId === "function") {
        const base = amsBaseDisplayId(item);
        if (base) return String(base);
    }
    return String(item.displayId || item.id || item.amsAssetId || "");
}

function amsMobileHistoryReason(note, remarks) {
    const raw = String(note || remarks || "").trim();
    if (!raw) return null;
    const m = raw.match(/Reason\s*:\s*(.*)$/i);
    const val = (m ? m[1] : raw).trim();
    if (!val || /^[-|.\s]*$/.test(val) || /^Reason\s*:/i.test(val)) return null;
    return val;
}

/* Build one history-table row in the exact shape dbo.ams_mobile_history
   stores (mirrors build_mobile_history_record in server/ams_django/ams/db.py). */
function amsMobileHistoryRecord(mobile, hist, opts) {
    mobile = mobile || {};
    hist = hist || {};
    const data = opts || {};
    const baseId = amsMobileHistoryBaseId(mobile);
    const actor = data.actor || null;
    const note = String(hist.note || "");
    const remarks = String(hist.remarks || "");
    const actorMeta = actor || (typeof amsActorMeta === "function" ? amsActorMeta() : {});
    return {
        mobileId: baseId,
        displayId: String(mobile.displayId || baseId || ""),
        amsAssetId: String(mobile.amsAssetId || ""),
        date: String(hist.date || ""),
        action: String(hist.action || ""),
        assignedTo: String((mobile.assignedTo || hist.assignedTo) || ""),
        empId: String(hist.empId || ""),
        empName: String(hist.empName || ""),
        empDept: String(hist.empDept || ""),
        assignedToSubordinate: hist.assignedToSubordinate || null,
        assignedSubText: hist.assignedSubText || null,
        accessories: typeof amsAccessoriesText === "function" ? amsAccessoriesText(hist.accessories) : (hist.accessories || ""),
        statusLabel: String((hist.statusLabel || mobile.status) || ""),
        assetIdFull: String((hist.assetIdFull || mobile.id) || ""),
        note: note,
        remarks: remarks,
        reason: amsMobileHistoryReason(note, remarks),
        source: data.source || "history",
        actorUsername: String(actorMeta.actorUsername || ""),
        actorRole: String(actorMeta.actorRole || ""),
    };
}

function amsMobileHistoryHas(mobileId, action, date) {
    const id = String(mobileId || "").toLowerCase();
    const act = String(action || "");
    const d = String(date || "");
    return AMS_MOBILE_HISTORY.some(r => r
        && String(r.mobileId || "").toLowerCase() === id
        && String(r.action || "") === act
        && String(r.date || "") === d);
}

function amsMobileHistoryPushEvent(mobile, hist, opts) {
    if (!mobile || !hist) return null;
    const rec = amsMobileHistoryRecord(mobile, hist, opts);
    if (!rec.mobileId && !rec.action) return null;
    AMS_MOBILE_HISTORY.unshift(rec);
    if (AMS_MOBILE_HISTORY.length > AMS_MOBILE_HISTORY_MAX) AMS_MOBILE_HISTORY.length = AMS_MOBILE_HISTORY_MAX;
    return rec;
}

let AMS_MOBILE_HISTORY_SAVE_TIMER = null;
let AMS_MOBILE_HISTORY_SAVING = Promise.resolve();
function amsFlushMobileHistorySave() {
    if (AMS_MOBILE_HISTORY_SAVE_TIMER) {
        clearTimeout(AMS_MOBILE_HISTORY_SAVE_TIMER);
        AMS_MOBILE_HISTORY_SAVE_TIMER = null;
    }
    if (typeof amsDbSave !== "function" || typeof amsDbIsReady !== "function" || !amsDbIsReady()) return;
    /* Serialize ledger PUTs so an older snapshot can never land after a newer
       one, and let the refresh loop see the save as in flight. */
    AMS_MOBILE_HISTORY_SAVING = AMS_MOBILE_HISTORY_SAVING
        .catch(() => {})
        .then(() => amsDbSave("mobileHistory"))
        .catch(() => {});
}
function amsSaveMobileHistorySoon() {
    if (typeof amsDbSaveAsync !== "function") return;
    if (AMS_MOBILE_HISTORY_SAVE_TIMER) clearTimeout(AMS_MOBILE_HISTORY_SAVE_TIMER);
    AMS_MOBILE_HISTORY_SAVE_TIMER = setTimeout(() => {
        AMS_MOBILE_HISTORY_SAVE_TIMER = null;
        amsFlushMobileHistorySave();
    }, 50);
}

function amsPushItemHistory(item, kind, hist) {
    if (!item || !hist) return;
    /* Snapshot the actual holder recorded at this event so the history ledger
       keeps it even when the mobile is later returned / reassigned (the mobile
       record's own assignedToSubordinate / assignedSubText is cleared then). */
    if (kind === "mobile" && hist.assignedToSubordinate === undefined && hist.assignedSubText === undefined && item.assignedTo) {
        hist.assignedToSubordinate = item.assignedToSubordinate || null;
        hist.assignedSubText = item.assignedSubText || null;
    }
    if (!Array.isArray(item.history)) item.history = [];
    item.history.push(hist);
    amsRecordAssignmentEvent(item, kind, hist);
    if (kind === "mobile") {
        amsMobileHistoryPushEvent(item, hist, { source: "history" });
        amsSaveMobileHistorySoon();
    }
}

async function amsMigrateActivityLogFromLocal() {
    if (AMS_DUMMY_ACTIVITY_LOG.length) {
        try { localStorage.setItem(AMS_LOG_STORAGE_KEY, JSON.stringify(AMS_DUMMY_ACTIVITY_LOG.slice(0, AMS_LOG_MAX))); } catch (e) { /* storage full */ }
        return false;
    }
    let local = [];
    try { local = JSON.parse(localStorage.getItem(AMS_LOG_STORAGE_KEY) || "[]") || []; } catch (e) { local = []; }
    if (!Array.isArray(local) || !local.length) return false;
    AMS_DUMMY_ACTIVITY_LOG.push.apply(AMS_DUMMY_ACTIVITY_LOG, local.slice(0, AMS_LOG_MAX));
    try { await amsDbSave("activityLog"); } catch (e) { return false; }
    return true;
}

function amsBackfillAssignmentEvents() {
    if (AMS_DUMMY_ASSIGNMENT_EVENTS.length) return false;
    const packs = [
        { arr: typeof DUMMY_ASSETS !== "undefined" ? DUMMY_ASSETS : [], kind: "asset" },
        { arr: typeof DUMMY_MOBILES !== "undefined" ? DUMMY_MOBILES : [], kind: "mobile" },
        { arr: typeof AMS_DUMMY_SIM_CARDS !== "undefined" ? AMS_DUMMY_SIM_CARDS : [], kind: "sim" },
    ];
    packs.forEach(pack => {
        pack.arr.forEach(item => {
            (Array.isArray(item.history) ? item.history : []).forEach(h => {
                if (!h) return;
                AMS_DUMMY_ASSIGNMENT_EVENTS.push({
                    date: h.date || "",
                    action: h.action || "",
                    itemKind: pack.kind,
                    itemKey: amsItemKeyOf(item, pack.kind),
                    assignedTo: h.assignedTo || "",
                    empId: h.empId || "",
                    empName: h.empName || "",
                    empDept: h.empDept || "",
                    assignedToSubordinate: h.assignedToSubordinate || null,
                    assignedSubText: h.assignedSubText || null,
                    accessories: amsAccessoriesText(h.accessories),
                    statusLabel: h.statusLabel || "",
                    assetIdFull: h.assetIdFull || item.id || item.simId || "",
                    remarks: h.remarks || h.note || "",
                    actorUsername: "",
                    actorRole: "",
                });
            });
        });
    });
    AMS_DUMMY_ASSIGNMENT_EVENTS.sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")));
    return AMS_DUMMY_ASSIGNMENT_EVENTS.length > 0;
}

/* One-time client backfill of the mobile history ledger for databases whose
   history[] lived only inside ams_mobiles.data_json (the server-side
   backfill_mobile_history() in db.py normally covers this on startup). */
function amsBackfillMobileHistory() {
    if (AMS_MOBILE_HISTORY.length) return false;
    const list = (typeof DUMMY_MOBILES !== "undefined" && Array.isArray(DUMMY_MOBILES)) ? DUMMY_MOBILES : [];
    const rows = [];
    const blankActor = { actorUsername: "", actorRole: "" };
    list.forEach(a => {
        (Array.isArray(a.history) ? a.history : []).forEach(h => {
            if (!h || typeof h !== "object") return;
            const rec = amsMobileHistoryRecord(a, h, { source: "history", actor: blankActor });
            if (rec.mobileId || rec.action) rows.push(rec);
        });
    });
    rows.sort((x, y) => String(y.date || "").localeCompare(String(x.date || "")));
    AMS_MOBILE_HISTORY.push.apply(AMS_MOBILE_HISTORY, rows);
    return AMS_MOBILE_HISTORY.length > 0;
}

function amsTimeAgo(iso) {
    const diffMs = Date.now() - new Date(iso).getTime();
    const mins = Math.floor(diffMs / 60000);
    if (mins < 1) return "just now";
    if (mins < 60) return `${mins}m ago`;
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return `${hrs}h ago`;
    return `${Math.floor(hrs / 24)}d ago`;
}

function amsIsSystemErrorMessage(message) {
    const m = String(message || "");
    return /^Database unavailable/i.test(m)
        || /^Cannot reach the AMS-/i.test(m)
        || /^API error 5\d\d/i.test(m)
        || /^HTTP 5\d\d/i.test(m)
        || /^SQL backup failed/i.test(m);
}

/* Call this from ANY page to notify: amsNotify("message", "success") */
function amsNotify(message, type) {
    type = type || "info";
    const actor = amsActorMeta();
    const system = amsIsSystemErrorMessage(message);
    const entry = {
        message, type, time: new Date().toISOString(),
        actorRole: system ? "System Log" : actor.actorRole,
        actorUsername: actor.actorUsername,
        page: document.title.replace(/^.* - /, "") || location.pathname,
    };
    AMS_DUMMY_NOTIFICATIONS.unshift(entry);
    if (AMS_DUMMY_NOTIFICATIONS.length > AMS_NOTIF_MAX) AMS_DUMMY_NOTIFICATIONS.length = AMS_NOTIF_MAX;
    amsDbSaveAsync("notifications");
    AMS_DUMMY_ACTIVITY_LOG.unshift(entry);
    if (AMS_DUMMY_ACTIVITY_LOG.length > AMS_LOG_MAX) AMS_DUMMY_ACTIVITY_LOG.length = AMS_LOG_MAX;
    try { localStorage.setItem(AMS_LOG_STORAGE_KEY, JSON.stringify(AMS_DUMMY_ACTIVITY_LOG)); } catch (e) { /* storage full */ }
    amsDbSaveAsync("activityLog");
    amsToast(message, type);
    amsRenderBell();
}

function amsRenderBell() {
    const list = amsGetNotifications();
    const badge = document.getElementById("notifBellBadge");
    if (badge) {
        if (list.length) { badge.textContent = list.length > 9 ? "9+" : list.length; badge.style.display = "flex"; }
        else badge.style.display = "none";
    }
    const panel = document.getElementById("notifBellList");
    if (!panel) return;
    panel.innerHTML = list.length
        ? list.map(n => `
            <div class="notif-item">
              <span class="notif-dot notif-${n.type}"></span>
              <div>
                <div class="notif-msg">${amsEsc(n.message)}</div>
                <div class="notif-time">${amsTimeAgo(n.time)}</div>
              </div>
            </div>`).join("")
        : `<div class="notif-empty">No notifications yet</div>`;
}

function amsInitBell() {
    const trigger = document.getElementById("notifBellTrigger");
    const panel = document.getElementById("notifBellPanel");
    if (!trigger || !panel) return;
    amsRenderBell();
    trigger.addEventListener("click", (e) => {
        e.stopPropagation();
        panel.classList.toggle("open");
    });
    document.addEventListener("click", (e) => {
        if (!e.target.closest("#notifBellPanel") && !e.target.closest("#notifBellTrigger")) panel.classList.remove("open");
    });
    const clearBtn = document.getElementById("notifClearAll");
    if (clearBtn) clearBtn.addEventListener("click", () => { amsSaveNotifications([]); amsRenderBell(); });
    window.addEventListener("storage", (e) => {
        if (e.key === "ams_session" && typeof amsPreviewApplyUserPreferences === "function") {
            amsPreviewApplyUserPreferences();
        }
    });
}

/* =============================================================================
   3) IDENTITY  ("Viewing As" role simulator - localStorage-backed so the role
      stays consistent across pages, like theme choice)
   ===========================================================================*/

const AMS_VIEWING_AS_STORAGE_KEY = "ams_viewing_as_role";

/* The "Viewing As" role simulator was removed in favour of the logged-in
   account. amsGetViewingAsRole() now resolves to the real session role so
   existing page code (role guards, hints) keeps working unchanged. */
function amsGetViewingAsRole() {
    try {
        const session = amsGetSession();
        if (session && session.role) return session.role;
        return "Standard User";
    }
    catch (e) { return "Standard User"; }
}
function amsSetViewingAsRole(role) {
    /* Compatibility stub - role is always the real session role now. */
    if (role) { try { localStorage.removeItem(AMS_VIEWING_AS_STORAGE_KEY); } catch (e) { /* ignore */ } }
}

/* =============================================================================
   4) ACCESSORIES  (common / supportive accessories, linked to an Asset Type)
   ===========================================================================*/

let AMS_ACC_SEQ = 24;
const AMS_DUMMY_ACCESSORIES = [];


/* Options for the Assign/Reassign/Replace checklist - active accessories for an Asset Type */
function amsGetAccessoryOptions(assetType) {
    return amsSortedStrings(AMS_DUMMY_ACCESSORIES.filter(a => a.assetType === assetType && a.active).map(a => a.name));
}

/* Quick-add from the checklist "+" - adds straight to the shared master list */
function amsQuickAddAccessory(name, assetType) {
    const trimmed = (name || "").trim();
    if (!trimmed) return null;
    if (AMS_DUMMY_ACCESSORIES.some(a => a.assetType === assetType && a.name.toLowerCase() === trimmed.toLowerCase())) {
        return null;
    }
    AMS_ACC_SEQ += 1;
    AMS_DUMMY_ACCESSORIES.push({ accCode: `ACC-${String(AMS_ACC_SEQ).padStart(6, "0")}`, name: trimmed, assetType, site: "", active: true });
    amsDbSaveAsync("accessories");
    return trimmed;
}

let AMS_MAKE_SEQ = 0;

function amsNextMakeCode() {
    AMS_MAKE_SEQ += 1;
    return `MAKE-${String(AMS_MAKE_SEQ).padStart(6, "0")}`;
}

function amsBackfillAssetMakeCodes() {
    const makeMax = AMS_DUMMY_ASSET_MAKES.reduce((m, item) =>
        Math.max(m, parseInt(String(item.makeCode || "0").replace(/\D/g, ""), 10) || 0), 0);
    if (makeMax >= AMS_MAKE_SEQ) AMS_MAKE_SEQ = makeMax;
    let assigned = false;
    AMS_DUMMY_ASSET_MAKES.forEach(item => {
        if (!item.makeCode) {
            item.makeCode = amsNextMakeCode();
            assigned = true;
        }
        if (item.assetType == null) item.assetType = "";
    });
    return assigned;
}

function amsGetMakeOptions(assetType) {
    if (!assetType) return [];
    return amsSortedStrings(AMS_DUMMY_ASSET_MAKES.filter(m => m.assetType === assetType && m.active).map(m => m.name));
}

function amsFillMakeSelect(selectEl, assetType, selected) {
    if (!selectEl) return;
    const options = amsGetMakeOptions(assetType);
    const keep = (selected || "").trim();
    const names = options.slice();
    if (keep && !names.some(n => n === keep)) names.unshift(keep);
    selectEl.innerHTML = names.map(n => `<option value="${amsEsc(n)}">${amsEsc(n)}</option>`).join("");
    if (keep) selectEl.value = keep;
}

function amsQuickAddMake(name, assetType) {
    const trimmed = (name || "").trim();
    const type = (assetType || "").trim();
    if (!trimmed || !type) return null;
    if (AMS_DUMMY_ASSET_MAKES.some(m =>
        String(m.assetType || "").toLowerCase() === type.toLowerCase()
        && String(m.name || "").toLowerCase() === trimmed.toLowerCase()
    )) {
        return null;
    }
    AMS_DUMMY_ASSET_MAKES.push({ makeCode: amsNextMakeCode(), name: trimmed, assetType: type, active: true });
    amsDbSaveAsync("assetMakes");
    return trimmed;
}

const AMS_CATEGORY_USED_ON = ["Assets", "Mobiles", "Both"];

function amsCategoryUsedOn(categoryName) {
    const c = AMS_DUMMY_ASSET_CATEGORIES.find(x => x.name === categoryName);
    return (c && c.usedOn) ? c.usedOn : "";
}

function amsCategoryMatchesPage(categoryName, pageKind) {
    const used = amsCategoryUsedOn(categoryName);
    if (!used) return false;
    if (used === "Both") return true;
    return used === pageKind;
}

function amsGetCategoryOptions(pageKind) {
    return amsSortedStrings(AMS_DUMMY_ASSET_CATEGORIES.filter(c => c.active && amsCategoryMatchesPage(c.name, pageKind)).map(c => c.name));
}

function amsGetTypeOptions(pageKind, categoryName) {
    return amsSortedStrings(AMS_DUMMY_ASSET_TYPES.filter(t => {
        if (!t.active || !t.category) return false;
        if (!amsCategoryMatchesPage(t.category, pageKind)) return false;
        if (categoryName && t.category !== categoryName) return false;
        return true;
    }).map(t => t.name));
}

function amsTypeBelongsToPage(typeName, pageKind) {
    const t = AMS_DUMMY_ASSET_TYPES.find(x => x.name === typeName);
    if (!t || !t.category) return false;
    return amsCategoryMatchesPage(t.category, pageKind);
}

function amsFillNamedSelect(selectEl, names, selected) {
    if (!selectEl) return;
    const keep = (selected || "").trim();
    const list = amsSortedStrings(names);
    if (keep && !list.some(n => n === keep)) list.unshift(keep);
    selectEl.innerHTML = list.map(n => `<option value="${amsEsc(n)}">${amsEsc(n)}</option>`).join("");
    if (keep) selectEl.value = keep;
}

function amsFillCategorySelect(selectEl, pageKind, selected) {
    amsFillNamedSelect(selectEl, amsGetCategoryOptions(pageKind), selected);
}

function amsFillTypeSelect(selectEl, pageKind, categoryName, selected) {
    amsFillNamedSelect(selectEl, amsGetTypeOptions(pageKind, categoryName), selected);
}

function amsQuickAddCategory(name, usedOn) {
    const trimmed = (name || "").trim();
    const used = (usedOn || "").trim();
    if (!trimmed || !used) return null;
    if (AMS_DUMMY_ASSET_CATEGORIES.some(c => c.name.toLowerCase() === trimmed.toLowerCase())) return null;
    AMS_DUMMY_ASSET_CATEGORIES.push({ name: trimmed, usedOn: used, active: true });
    amsDbSaveAsync("assetCategories");
    return trimmed;
}

function amsQuickAddAssetType(name, shortform, category) {
    const trimmed = (name || "").trim();
    const short = (shortform || "").trim().toUpperCase();
    const cat = (category || "").trim();
    if (!trimmed || !short || !cat) return null;
    if (AMS_DUMMY_ASSET_TYPES.some(t => t.name.toLowerCase() === trimmed.toLowerCase())) return null;
    AMS_DUMMY_ASSET_TYPES.push({ name: trimmed, shortform: short, category: cat, active: true });
    amsDbSaveAsync("assetTypes");
    return trimmed;
}

/* Quick-add department from "Assign to Department +" */
function amsQuickAddDepartment(name, shortform) {
    const trimmedName = (name || "").trim();
    const trimmedShort = (shortform || "").trim().toUpperCase();
    if (!trimmedName || !trimmedShort) return null;
    if (AMS_DUMMY_DEPARTMENTS.some(d => d.name.toLowerCase() === trimmedName.toLowerCase())) return null;
    AMS_DUMMY_DEPARTMENTS.push({ name: trimmedName, shortform: trimmedShort, active: true });
    amsDbSaveAsync("departments");
    return trimmedName;
}

/* Quick-add designation (used by the "+" button next to the Designation field) */
function amsQuickAddDesignation(name) {
    const trimmedName = (name || "").trim();
    if (!trimmedName) return null;
    if (AMS_DESIGNATION_OPTIONS.some(d => d.name.toLowerCase() === trimmedName.toLowerCase())) return null;
    AMS_DESIGNATION_OPTIONS.push({ name: trimmedName, active: true });
    amsDbSaveAsync("designations");
    return trimmedName;
}

/* =============================================================================
   5) LOOKUP MASTERS  (fed to the generic master-table engine)
   ===========================================================================*/
const AMS_DUMMY_ASSET_CATEGORIES = [];
const AMS_DUMMY_ASSET_MAKES = [];


/* shortform matches the prefix used in Smart Asset IDs (e.g. LT00007HOIT -> LT = Laptop) */
const AMS_DUMMY_ASSET_TYPES = [];


/* shortform matches the site-code segment in Smart Asset IDs (e.g. LT00007HOIT -> HO = Mumbai HO) */
const AMS_DUMMY_SITES = [];


/* shortform is used inside the auto-generated AMS Employee ID: EMP-<shortform>-000001 */
const AMS_DUMMY_DEPARTMENTS = [];
const AMS_DESIGNATION_OPTIONS = [];


/* =============================================================================
   5a-2) DEPARTMENT / DESIGNATION LOOKUP HELPERS
   -----------------------------------------------------------------------------
   SQL is the source of truth (ams_departments / ams_designations). Runtime
   arrays AMS_DUMMY_DEPARTMENTS and AMS_DESIGNATION_OPTIONS are filled from
   /api/collections. Seeded on run/rerun by AMS-v4-0.sql and EnsureSeedLookupsAsync.
   ===========================================================================*/

function amsDeptKnown(name) {
    const n = (name || "").trim().toLowerCase();
    if (!n) return false;
    return AMS_DUMMY_DEPARTMENTS.some(d => d.name.toLowerCase() === n);
}

function amsDesigKnown(name) {
    const n = (name || "").trim().toLowerCase();
    if (!n) return true;
    return AMS_DESIGNATION_OPTIONS.some(d => (d.name || "").toLowerCase() === n);
}

function amsEnsureDepartment(name, shortform) {
    const trimmedName = (name || "").trim();
    if (!trimmedName) return "";
    const trimmedShort = (shortform || "").trim().toUpperCase();
    const dbRec = AMS_DUMMY_DEPARTMENTS.find(d => d.name.toLowerCase() === trimmedName.toLowerCase());
    const short = trimmedShort
        || (dbRec && (dbRec.shortform || dbRec.short))
        || (trimmedName.replace(/[^a-zA-Z]/g, "").slice(0, 3) || "NEW").toUpperCase();
    if (!dbRec) {
        AMS_DUMMY_DEPARTMENTS.push({ name: trimmedName, shortform: short, active: true });
        amsDbSaveAsync("departments");
    }
    return short;
}

function amsEnsureDesignation(name) {
    const trimmedName = (name || "").trim();
    if (!trimmedName) return false;
    if (AMS_DESIGNATION_OPTIONS.some(d => (d.name || "").toLowerCase() === trimmedName.toLowerCase())) return false;
    AMS_DESIGNATION_OPTIONS.push({ name: trimmedName, active: true });
    amsDbSaveAsync("designations");
    return true;
}


/* =============================================================================
   5b) ASSET ID HELPERS  (Smart Asset ID model - shared by Asset Master, Employee
   Master and Reports. Lookup shortforms come from the masters above.)
   ===========================================================================*/

let AMS_EMP_BY_AMS_ID = null;
let AMS_TYPE_SHORT_MAP = null;
let AMS_SITE_SHORT_MAP = null;
let AMS_DEPT_SHORT_MAP = null;
let AMS_ASSETS_BY_TO = null;
let AMS_MOBILES_BY_TO = null;
let AMS_SIMS_BY_TO = null;
let AMS_SUBS_BY_MGR = null;
let AMS_EXIT_BY_AMS = null;

function amsInvalidateLookupCaches() {
    AMS_EMP_BY_AMS_ID = null;
    AMS_TYPE_SHORT_MAP = null;
    AMS_SITE_SHORT_MAP = null;
    AMS_DEPT_SHORT_MAP = null;
    AMS_ASSETS_BY_TO = null;
    AMS_MOBILES_BY_TO = null;
    AMS_SIMS_BY_TO = null;
    AMS_SUBS_BY_MGR = null;
    AMS_EXIT_BY_AMS = null;
}

function amsNameShortMap(list) {
    const map = Object.create(null);
    (list || []).forEach(item => {
        if (!item || !item.name) return;
        const short = item.shortform || item.short || "";
        map[item.name] = short;
        map[String(item.name).trim().toLowerCase()] = short;
    });
    return map;
}

function amsLookupShort(map, name) {
    if (!name) return "";
    const raw = String(name).trim();
    return map[raw] || map[raw.toLowerCase()] || "";
}

/* shortform segment for an Asset Type (e.g. "Laptop" -> "LT") */
function amsTypeShort(typeName) {
    if (!AMS_TYPE_SHORT_MAP) AMS_TYPE_SHORT_MAP = amsNameShortMap(AMS_DUMMY_ASSET_TYPES);
    return amsLookupShort(AMS_TYPE_SHORT_MAP, typeName);
}

/* shortform segment for a Site (e.g. "Mumbai HO" -> "HO") */
function amsSiteShort(siteName) {
    if (!AMS_SITE_SHORT_MAP) AMS_SITE_SHORT_MAP = amsNameShortMap(AMS_DUMMY_SITES);
    return amsLookupShort(AMS_SITE_SHORT_MAP, siteName);
}

/* shortform segment for a Department (e.g. "IT" -> "IT") */
function amsDeptShort(deptName) {
    if (!AMS_DEPT_SHORT_MAP) AMS_DEPT_SHORT_MAP = amsNameShortMap(AMS_DUMMY_DEPARTMENTS);
    return amsLookupShort(AMS_DEPT_SHORT_MAP, deptName);
}

/* Base Display ID - the permanent type+sequence part (e.g. "LT00007") that does
   NOT change when the asset is assigned/transferred. Works even for records that
   have no explicit displayId field (older dummy entries). */
function amsBaseDisplayId(asset) {
    if (asset.displayId) return asset.displayId;
    const m = String(asset.id || "").match(/^[A-Za-z]+\d+/);
    return m ? m[0] : asset.id;
}

/* Employee view-model used by pages that work with asset assignments. Asset
   records link to employees via their AMS ID (empId mirror below), so the Smart
   Asset ID suffix resolves to the assignee's department. */
function amsGetEmployeeByAmsId(amsId) {
    const e = findEmployee(amsId);
    if (!e) return null;
    return {
        amsId: e.amsId,
        empId: e.amsId,            /* view: mirrors the AMS ID that assets store in assignedTo */
        empIdCompany: e.empId,     /* the company-issued ID, kept for reference */
        name: getEmployeeFullName(e),
        dept: e.department,
        designation: e.designation,
        contact: e.contact,
        email: e.email,
        status: e.status,
        reportsTo: e.managerAmsId,
        site: e.site || "",
    };
}

/* All employees in the view-model shape (includes exited/inactive, as the
   Asset Master must still resolve history rows that reference them) */
function amsGetEmployeesForPortal() {
    return DUMMY_EMPLOYEES.map(e => amsGetEmployeeByAmsId(e.amsId));
}

/* FULL Smart Asset ID = Base Display ID + CurrentSite + Assignee's Dept, only
   once the asset is Assigned. Unassigned assets stay on their base/short form.
   LEGACY assets (manually-typed / imported display IDs, isLegacyId) keep their
   original ID exactly - no site/department suffix is ever appended to them. */
function amsDeptShortFromEmp(emp) {
    if (!emp) return "";
    const fromMaster = amsDeptShort(emp.dept || emp.department);
    if (fromMaster) return fromMaster;
    const m = String(emp.amsId || "").match(/^EMP-([A-Za-z0-9]+)-/i);
    return m ? m[1].toUpperCase() : "";
}

function amsComputeFullId(asset) {
    const base = amsBaseDisplayId(asset);
    if (asset.isLegacyId) return base; /* legacy/custom IDs stay unchanged */
    if (!asset.assignedTo) return base; /* unassigned - base/short form only */
    const emp = amsGetEmployeeByAmsId(asset.assignedTo);
    const siteShort = amsSiteShort(asset.currentSite || asset.site || (emp && emp.site));
    /* Assign to Department (optional) overrides the employee's own department for
       this suffix - e.g. a shared printer physically sitting in Sales, even if the
       Direct Employee responsible for it is from IT, should show as belonging to
       Sales, not IT. */
    const deptShort = amsDeptShort(asset.assignedDepartment || asset.dept)
        || amsDeptShortFromEmp(emp);
    return `${base}${siteShort}${deptShort}`;
}

/* Asset ID to display on a printed form. Uses the COMPUTED full ID so an
   assigned asset always prints with its department suffix (base + site + dept),
   even if the stored id is an older base+site form. For snapshot records (exit
   reports) that have no live assignment, falls back to the stored id. */
function amsPrintAssetId(oa) {
    if (!oa) return "";
    if (oa.simId && !oa.displayId && !oa.amsAssetId) return oa.simId;
    const stored = oa.id || oa.assetId || "";
    if (oa.isLegacyId) return oa.displayId || amsBaseDisplayId(oa) || stored;
    if (oa.assignedTo || (typeof oa.id === "string" && oa.id && (oa.displayId || oa.currentSite || oa.site))) {
        const full = amsComputeFullId(oa);
        if (full) return full;
    }
    return stored;
}

function amsPrintRemarkId(oa) {
    if (!oa) return "";
    if (oa.simId && !oa.displayId && !oa.amsAssetId) return oa.simId;
    if (oa.isLegacyId) {
        return oa.displayId || (typeof amsBaseDisplayId === "function" ? amsBaseDisplayId(oa) : "") || oa.id || oa.assetId || "";
    }
    if (typeof amsPrintAssetId === "function") {
        const full = amsPrintAssetId(oa);
        if (full) return full;
    }
    if (typeof amsComputeFullId === "function") {
        const computed = amsComputeFullId(oa);
        if (computed) return computed;
    }
    return oa.displayId || oa.id || oa.assetId || "";
}

/* =============================================================================
   6) ASSETS  (full lifecycle model with Smart Asset IDs - from v3-3)
   ===========================================================================*/

/* Status options. "Transfer" = in-transit between sites. "Not Working" = needs repair.
   "Retired / Scrapped" = permanently out of service. */
const AMS_ASSET_STATUS_OPTIONS = [
    "In Store", "Assigned", "In Repair", "Transfer", "Not Working", "Retired / Scrapped", "Replaced",
];
const DUMMY_ASSETS = [];
const DUMMY_MOBILES = [];

/* =============================================================================
   6a) WARRANTY + REPLACEMENT-NOT-WORKING CLASSIFICATION (shared by Assets and
   Mobiles tables, stock summary and View modals). Pure helpers: no DOM, no
   state, and they never mutate the record.
   ===========================================================================*/

/* Today as ISO yyyy-mm-dd in the browser's local timezone (NOT UTC - a UTC
   "today" is a day ahead for IST users in the evening and would wrongly call a
   warranty ending today expired). */
function amsTodayIsoDate() {
    const d = new Date();
    const pad = n => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/* Warranty state for an asset/mobile:
   - "expired" : warrantyEnd is set and the day after it has begun
   - "active"  : warrantyEnd is set and is today or later
   - "none"    : no usable warranty date on record
   Returns { key, label, badge } - badge is a css class from css/assets.css. */
function amsWarrantyInfo(item) {
    const raw = item ? (item.warrantyEnd || "") : "";
    const end = (typeof amsParseDMY === "function") ? amsParseDMY(raw) : "";
    if (!end) return { key: "none", label: "No Warranty Date", badge: "badge-grey" };
    if (end < amsTodayIsoDate()) return { key: "expired", label: "Warranty Expired", badge: "badge-red" };
    return { key: "active", label: "Warranty Active", badge: "badge-green" };
}

/* Small inline pill for the Warranty End cell. */
function amsWarrantyBadgeHtml(item) {
    const info = amsWarrantyInfo(item);
    return `<span class="badge ${info.badge} ams-warranty-badge" title="${amsEsc(info.label)}">${amsEsc(info.label)}</span>`;
}

/* Interprets a replacement reason or a history note ("Reason: Damaged / Faulty
   - screen cracked"). Both the Replace modal and the Assign modal store the
   shared label "Damaged / Faulty". */
function amsIsNotWorkingReason(reason) {
    const r = String(reason || "").trim().toLowerCase();
    if (!r) return false;
    return r === "damaged / faulty" || r === "damaged/faulty" || r === "not working"
        || r.indexOf("damaged") !== -1 || r.indexOf("faulty") !== -1;
}

/* Extracts the replacement reason of a Replaced item. The reason lives either
   on the item itself (replacesReason) or on its latest "Replaced by ..."
   history event note ("Reason: <label> - <free text>"). */
function amsReplacedReasonOf(item) {
    if (!item) return "";
    if (item.replacesReason) return String(item.replacesReason);
    const hist = Array.isArray(item.history) ? item.history : [];
    for (let i = hist.length - 1; i >= 0; i--) {
        const h = hist[i] || {};
        const act = String(h.action || "");
        if (act.indexOf("Replaced by") !== 0) continue;
        const note = String(h.note || "");
        const m = note.match(/Reason:\s*([^\n\r]+)/i);
        if (m && m[1]) {
            const label = m[1].split(" - ")[0].trim();
            if (label) return label;
        }
        return note;
    }
    return "";
}

/* Reliable "was Not Working before being replaced" flag: captured as
   previousStatus by the Replace flow when the old unit was already marked
   Not Working at the moment it was replaced. */
function amsWasNotWorkingBeforeReplace(item) {
    if (!item) return false;
    return String(item.previousStatus || "").trim().toLowerCase() === "not working";
}

/* True when a Replaced item must carry the extra "Not Working" badge and count
   in the Retired/Scrapped + Not Working tile: reason is Damaged / Faulty (or
   Not Working), or it was marked Not Working before the replacement. */
function amsIsReplacedNotWorking(item) {
    if (!item || String(item.status || "").trim() !== "Replaced") return false;
    if (amsWasNotWorkingBeforeReplace(item)) return true;
    return amsIsNotWorkingReason(amsReplacedReasonOf(item));
}

/* Extra status badges to render beside the main status badge. Currently a
   Replaced-not-working item gets a red "Not Working" pill next to "Replaced". */
function amsExtraStatusBadgesHtml(item) {
    if (!item) return "";
    if (amsIsReplacedNotWorking(item)) {
        return ` <span class="badge badge-red ams-extra-status-badge" title="Replaced because it was not working / damaged / faulty">Not Working</span>`;
    }
    return "";
}

/* Row class hook: replaced-not-working rows get a subtle red tint, warranty
   expired rows get a subtle amber tint (rows flagged in both keep the red
   one since it wins in the CSS cascade). */
function amsAssetRowClass(item) {
    const parts = [];
    if (item && String(item.status || "") === "Replaced" && amsIsReplacedNotWorking(item)) parts.push("ams-row-replaced-nw");
    else if (item && amsWarrantyInfo(item).key === "expired") parts.push("ams-row-warranty-expired");
    return parts.length ? ` class="${parts.join(" ")}"` : "";
}

/* Stock summary classifiers (shared by the per-tile totals and the by-type
   table so the two can never disagree). */
function amsIsWrittenOffAsset(item) {
    const s = String((item && item.status) || "").trim();
    if (s === "Retired / Scrapped" || s === "Not Working") return true;
    return amsIsReplacedNotWorking(item);
}

function amsIsInStockAssetItem(item) {
    if (!item) return false;
    if (item.assignedTo) return false;
    const s = String(item.status || "").trim();
    if (s === "Retired / Scrapped" || s === "Not Working") return false;
    /* A Replaced-not-working unit is written off, never stock. Other Replaced
       units are already back-to-stock eligible (see the Assign picker). */
    if (amsIsReplacedNotWorking(item)) return false;
    return true;
}


/* =============================================================================
   7) CONSUMABLES  (per-site stock with Restock/Used movement log)
   ===========================================================================*/

/* Consumable Category Master - DB-backed (consumableCategories collection).
   Seeded in SQL (AMS-v4-0.sql / EnsureSeedLookupsAsync); loaded via /api/collections. */
const AMS_DUMMY_CONSUMABLE_CATEGORIES = [];

/* Unit of Measure Master - DB-backed (consumableUnits collection). */
const AMS_DUMMY_CONSUMABLE_UNITS = [];

function amsGetActiveConsumableCategoryNames() {
    return amsSortedStrings(AMS_DUMMY_CONSUMABLE_CATEGORIES.filter(c => c.active).map(c => c.name));
}
function amsGetActiveConsumableUnitNames() {
    return amsSortedStrings(AMS_DUMMY_CONSUMABLE_UNITS.filter(u => u.active).map(u => u.name));
}

/* Quick-add helpers used by the Consumable Master "+" buttons. Return the new
   name on success, or null when it already exists (caller alerts). */
function amsQuickAddConsumableCategory(name, description) {
    const trimmed = (name || "").trim();
    if (!trimmed) return null;
    if (AMS_DUMMY_CONSUMABLE_CATEGORIES.some(c => c.name.toLowerCase() === trimmed.toLowerCase())) return null;
    AMS_DUMMY_CONSUMABLE_CATEGORIES.push({ name: trimmed, description: (description || "").trim(), active: true });
    amsDbSaveAsync("consumableCategories");
    return trimmed;
}
function amsQuickAddConsumableUnit(name, description) {
    const trimmed = (name || "").trim();
    if (!trimmed) return null;
    if (AMS_DUMMY_CONSUMABLE_UNITS.some(u => u.name.toLowerCase() === trimmed.toLowerCase())) return null;
    AMS_DUMMY_CONSUMABLE_UNITS.push({ name: trimmed, description: (description || "").trim(), active: true });
    amsDbSaveAsync("consumableUnits");
    return trimmed;
}

const AMS_DUMMY_CONSUMABLES = [];
const AMS_DUMMY_CONSUMABLE_LOG = [];


/* =============================================================================
   8) SPARE PARTS  (per-site stock with Restock/Used movement log)
   ===========================================================================*/

/* Spare Part Category Master - DB-backed (sparePartCategories collection).
   Seeded in SQL; loaded via /api/collections. */
const AMS_DUMMY_SPAREPART_CATEGORIES = [];

function amsGetActiveSparePartCategoryNames() {
    return amsSortedStrings(AMS_DUMMY_SPAREPART_CATEGORIES.filter(c => c.active).map(c => c.name));
}
function amsQuickAddSparePartCategory(name, description) {
    const trimmed = (name || "").trim();
    if (!trimmed) return null;
    if (AMS_DUMMY_SPAREPART_CATEGORIES.some(c => c.name.toLowerCase() === trimmed.toLowerCase())) return null;
    AMS_DUMMY_SPAREPART_CATEGORIES.push({ name: trimmed, description: (description || "").trim(), active: true });
    amsDbSaveAsync("sparePartCategories");
    return trimmed;
}

const AMS_DUMMY_SPARE_PARTS = [];
const AMS_DUMMY_SPAREPART_LOG = [];


/* =============================================================================
   8a) SIM CARD MASTER  (mobile SIM cards issued to employees)
   ----------------------------------------------------------------------------
   A SIM card and a mobile phone are issued together to some users. The phone
   is tracked in Mobile Master (`DUMMY_MOBILES`); this collection stores the
   separate SIM record. Assigning either side keeps both in sync: the SIM's
   `linkedMobileId` is the phone's stable `amsAssetId`, and the phone's
   `simMobileNo` is the SIM mobile number. Rendered by pages/sim-cards.html
   + js/sim-cards.js in the same style as the Asset Master.
   ===========================================================================*/

const AMS_SIM_STATUS_OPTIONS = ["In Store", "Issued", "Blocked", "Retired"];

/* SIM Operator Master - DB-backed (simOperators collection). Seeded in SQL. */
const AMS_DUMMY_SIM_OPERATORS = [];

/* SIM Plan Master - DB-backed (simPlans collection). Feeds the Plan datalist on
   the SIM Card form. Seeded in SQL. */
const AMS_DUMMY_SIM_PLANS = [];

const AMS_DUMMY_SIM_CARDS = [];

/* Active operator / plan names for the SIM Card form datalists */
function amsGetActiveSimOperatorNames() {
    return amsSortedStrings(AMS_DUMMY_SIM_OPERATORS.filter(o => o.active).map(o => o.name));
}
function amsGetActiveSimPlanNames() {
    return amsSortedStrings(AMS_DUMMY_SIM_PLANS.filter(p => p.active).map(p => p.name));
}

/* Ensures an operator exists in the SIM Operator Master (+ persists to SQL).
   Called when a SIM card is saved with an operator typed on the form that is not
   in the master yet - the new operator is registered automatically so it shows
   up in the master and as a suggestion next time. */
function amsEnsureSimOperator(name, helpline, website) {
    const trimmed = (name || "").trim();
    if (!trimmed) return null;
    if (AMS_DUMMY_SIM_OPERATORS.some(o => o.name.toLowerCase() === trimmed.toLowerCase())) return trimmed;
    AMS_DUMMY_SIM_OPERATORS.push({ name: trimmed, helpline: (helpline || "").trim(), website: (website || "").trim(), active: true });
    amsDbSaveAsync("simOperators");
    return trimmed;
}

/* Ensures a plan exists in the SIM Plan Master (+ persists to SQL). */
function amsEnsureSimPlan(name, planType, description) {
    const trimmed = (name || "").trim();
    if (!trimmed) return null;
    if (AMS_DUMMY_SIM_PLANS.some(p => p.name.toLowerCase() === trimmed.toLowerCase())) return trimmed;
    AMS_DUMMY_SIM_PLANS.push({ name: trimmed, planType: (planType || "").trim(), description: (description || "").trim(), active: true });
    amsDbSaveAsync("simPlans");
    return trimmed;
}

/* Quick-add from the SIM Card form "+" buttons - adds an operator / plan to its
   master (with details) and returns the name to fill into the form, or null if
   it already exists (validation handled by the caller's alert). */
function amsQuickAddSimOperator(name, helpline, website) {
    const trimmed = (name || "").trim();
    if (!trimmed) return null;
    if (AMS_DUMMY_SIM_OPERATORS.some(o => o.name.toLowerCase() === trimmed.toLowerCase())) return null;
    AMS_DUMMY_SIM_OPERATORS.push({ name: trimmed, helpline: (helpline || "").trim(), website: (website || "").trim(), active: true });
    amsDbSaveAsync("simOperators");
    return trimmed;
}
function amsQuickAddSimPlan(name, planType, description) {
    const trimmed = (name || "").trim();
    if (!trimmed) return null;
    if (AMS_DUMMY_SIM_PLANS.some(p => p.name.toLowerCase() === trimmed.toLowerCase())) return null;
    AMS_DUMMY_SIM_PLANS.push({ name: trimmed, planType: (planType || "").trim(), description: (description || "").trim(), active: true });
    amsDbSaveAsync("simPlans");
    return trimmed;
}

/* Next auto-generated SIM display ID (SIM-000001, SIM-000002, ...) */
function amsNextSimId() {
    const maxSeq = AMS_DUMMY_SIM_CARDS.reduce((m, s) => {
        const n = parseInt(String(s.simId || "0").replace(/\D/g, ""), 10);
        return isNaN(n) ? m : Math.max(m, n);
    }, 0);
    return "SIM-" + String(maxSeq + 1).padStart(6, "0");
}

/* Stable key for a mobile record. Display `id` changes on assign/transfer
   (Smart Asset ID suffix), so SIM.linkedMobileId must store amsAssetId. */
function amsMobileStableId(m) {
    if (!m) return "";
    return m.amsAssetId || m.id || "";
}

function amsFindMobileByRef(ref) {
    if (!ref) return null;
    const list = (typeof DUMMY_MOBILES !== "undefined" && Array.isArray(DUMMY_MOBILES)) ? DUMMY_MOBILES : [];
    return list.find(m => m.amsAssetId === ref)
        || list.find(m => m.id === ref)
        || list.find(m => m.displayId === ref)
        || null;
}

function amsFindSimByMobileNumber(num) {
    const n = String(num || "").trim();
    if (!n || n === "0" || n === "__personal__") return null;
    return AMS_DUMMY_SIM_CARDS.find(s => String(s.mobileNumber || "").trim() === n) || null;
}

function amsIsPersonalSimChoice(val) {
    return String(val || "").trim() === "__personal__";
}

function amsFormatMobileSimNo(val) {
    const n = String(val == null ? "0" : val).trim() || "0";
    if (n === "__personal__") return "Personal SIM Card";
    return n;
}

function amsSimMatchesMobile(s, m) {
    if (!s || !m || s.personalMobile) return false;
    const sid = s.linkedMobileId;
    if (!sid) return false;
    return sid === m.amsAssetId || sid === m.id || sid === m.displayId;
}

function amsSimTakenByOtherMobile(s, exceptMobile) {
    if (!s || s.personalMobile) return false;
    const num = String(s.mobileNumber || "").trim();
    if (!num || num === "0") return false;
    if (exceptMobile && amsSimMatchesMobile(s, exceptMobile)) return false;
    if (s.linkedMobileId) {
        const linked = amsFindMobileByRef(s.linkedMobileId);
        if (linked && linked !== exceptMobile) {
            const exceptKey = exceptMobile ? amsMobileStableId(exceptMobile) : "";
            if (!exceptKey || (linked.amsAssetId !== exceptKey && linked.id !== exceptKey && linked.displayId !== exceptKey)) return true;
        }
    }
    const mobiles = (typeof DUMMY_MOBILES !== "undefined" && Array.isArray(DUMMY_MOBILES)) ? DUMMY_MOBILES : [];
    const exceptKey = exceptMobile ? amsMobileStableId(exceptMobile) : "";
    return mobiles.some(m => {
        if (!m || m === exceptMobile) return false;
        if (exceptKey && (m.amsAssetId === exceptKey || m.id === exceptKey || m.displayId === exceptKey)) return false;
        return String(m.simMobileNo || "0").trim() === num;
    });
}

function amsUnlinkSimFromMobile(s) {
    if (!s) return false;
    let changed = false;
    if (s.linkedMobileId && !s.personalMobile) {
        const m = amsFindMobileByRef(s.linkedMobileId);
        if (m && String(m.simMobileNo || "0") === String(s.mobileNumber || "")) {
            m.simMobileNo = "0";
            changed = true;
        }
    }
    s.linkedMobileId = null;
    s.personalMobile = false;
    return changed;
}

function amsLinkSimToMobile(s, m) {
    if (!s || !m) return false;
    amsUnlinkSimFromMobile(s);
    AMS_DUMMY_SIM_CARDS.forEach(other => {
        if (other === s || other.personalMobile) return;
        if (amsSimMatchesMobile(other, m)) {
            other.linkedMobileId = null;
            other.personalMobile = false;
        }
    });
    s.personalMobile = false;
    s.linkedMobileId = amsMobileStableId(m);
    m.simMobileNo = s.mobileNumber || "0";
    return true;
}

function amsIssueSimToEmployee(s, empId, assignDate, remarks, subId, subText) {
    if (!s || !empId || s.status === "Retired") return false;
    const already = s.assignedTo === empId && s.status === "Issued";
    const emp = typeof amsGetEmployeeByAmsId === "function" ? amsGetEmployeeByAmsId(empId) : null;
    s.assignedTo = empId;
    s.assignedDate = assignDate || s.assignedDate || new Date().toISOString().slice(0, 10);
    s.status = "Issued";
    /* Mirror the actual holder (subordinate / free-text user) when the caller
       knows it. Four-argument callers (e.g. swap) leave existing holder data
       untouched. */
    if (arguments.length > 4) {
        s.assignedToSubordinate = subId || null;
        s.assignedSubText = subText || null;
    }
    if (!already) {
        amsPushItemHistory(s, "sim", {
            date: s.assignedDate,
            action: "Assigned",
            empId: emp ? emp.empId : "",
            empName: emp ? emp.name : "",
            empDept: emp ? emp.dept : "",
            remarks: remarks || "Linked from Mobile Master",
            statusLabel: "Issued",
        });
    }
    return true;
}

function amsIssueMobileToEmployee(m, empId, assignDate, remarks, subId, subText) {
    if (!m || !empId) return false;
    if (["Retired / Scrapped", "Not Working", "Replaced"].includes(m.status)) return false;
    if (m.assignedTo && m.assignedTo !== empId) return false;
    const already = m.assignedTo === empId && m.status === "Assigned";
    const emp = typeof amsGetEmployeeByAmsId === "function" ? amsGetEmployeeByAmsId(empId) : null;
    m.assignedTo = empId;
    m.assignedDate = assignDate || m.assignedDate || new Date().toISOString().slice(0, 10);
    m.status = "Assigned";
    m.dept = emp ? emp.dept : (m.dept || "");
    if (arguments.length > 4) {
        m.assignedToSubordinate = subId || null;
        m.assignedSubText = subText || null;
    }
    if (typeof amsComputeFullId === "function") m.id = amsComputeFullId(m);
    if (!already) {
        amsPushItemHistory(m, "mobile", {
            date: m.assignedDate,
            action: "Assigned - New",
            empId: emp ? emp.empId : "",
            empName: emp ? emp.name : "",
            empDept: emp ? emp.dept : "",
            assetIdFull: m.id,
            statusLabel: "Assigned",
            note: remarks || "Linked from SIM Card Master",
            assignedToSubordinate: m.assignedToSubordinate || null,
            assignedSubText: m.assignedSubText || null,
        });
    }
    return true;
}

/* Mobile Master picked a SIM number (Add/Edit or Assign). Mirrors the link
   onto the SIM card and issues it to the same employee when the phone is assigned. */
function amsSyncMobileToSimNumber(mobile, simNumber, empId, assignDate) {
    if (!mobile) return false;
    const num = String(simNumber == null ? (mobile.simMobileNo || "0") : simNumber).trim() || "0";
    let simsChanged = false;
    AMS_DUMMY_SIM_CARDS.forEach(s => {
        if (s.personalMobile) return;
        if (amsSimMatchesMobile(s, mobile) && String(s.mobileNumber || "").trim() !== num) {
            s.linkedMobileId = null;
            simsChanged = true;
        }
    });
    if (num === "0" || num === "__personal__") {
        mobile.simMobileNo = num === "__personal__" ? "__personal__" : "0";
        return simsChanged;
    }
    const s = amsFindSimByMobileNumber(num);
    if (!s || s.status === "Retired") {
        mobile.simMobileNo = num;
        return simsChanged;
    }
    if (amsSimTakenByOtherMobile(s, mobile)) {
        mobile.simMobileNo = "0";
        return simsChanged;
    }
    mobile.simMobileNo = num;
    s.linkedMobileId = amsMobileStableId(mobile);
    s.personalMobile = false;
    simsChanged = true;
    const emp = empId || mobile.assignedTo;
    if (emp && s.status !== "Blocked" && (!s.assignedTo || s.assignedTo === emp)) {
        amsIssueSimToEmployee(s, emp, assignDate, "Linked from Mobile Master",
            mobile.assignedToSubordinate || null, mobile.assignedSubText || null);
    }
    return simsChanged;
}

/* SIM Master Assign/Reassign Used In. choice is "", "__personal__", or a
   stable mobile id. Also assigns an In-Store phone to the same employee. */
function amsSyncSimChoiceToMobile(s, choice, empId, assignDate) {
    if (!s) return false;
    if (choice === "__personal__") {
        const changed = amsUnlinkSimFromMobile(s);
        s.personalMobile = true;
        s.linkedMobileId = null;
        return changed;
    }
    if (!choice) return amsUnlinkSimFromMobile(s);
    const m = amsFindMobileByRef(choice);
    if (!m) {
        amsUnlinkSimFromMobile(s);
        return true;
    }
    amsLinkSimToMobile(s, m);
    if (empId) {
        amsIssueMobileToEmployee(m, empId, assignDate, "Linked from SIM Card Master",
            s.assignedToSubordinate || null, s.assignedSubText || null);
    }
    return true;
}

/* Linked SIM/mobile pairs must agree on the direct employee and the actual
   holder (subordinate / free-text user). Older rows only copied the direct
   employee when a phone was issued to a subordinate, so the SIM Master showed
   the manager alone (or vice versa). Fill only the side that is missing holder
   data; never overwrite a value that is already recorded. */
function amsReconcileSimMobileAssignmentHolders() {
    const mobiles = (typeof DUMMY_MOBILES !== "undefined" && Array.isArray(DUMMY_MOBILES)) ? DUMMY_MOBILES : [];
    const sims = (typeof AMS_DUMMY_SIM_CARDS !== "undefined" && Array.isArray(AMS_DUMMY_SIM_CARDS)) ? AMS_DUMMY_SIM_CARDS : [];
    let simsChanged = false;
    let mobilesChanged = false;
    sims.forEach(s => {
        if (!s || s.personalMobile || !s.linkedMobileId || !s.assignedTo) return;
        const m = typeof amsFindMobileByRef === "function" ? amsFindMobileByRef(s.linkedMobileId) : null;
        if (!m || !m.assignedTo || m.assignedTo !== s.assignedTo) return;
        const simHasHolder = !!(s.assignedToSubordinate || s.assignedSubText);
        const mobileHasHolder = !!(m.assignedToSubordinate || m.assignedSubText);
        if (!simHasHolder && mobileHasHolder) {
            s.assignedToSubordinate = m.assignedToSubordinate || null;
            s.assignedSubText = m.assignedSubText || null;
            simsChanged = true;
        } else if (simHasHolder && !mobileHasHolder) {
            m.assignedToSubordinate = s.assignedToSubordinate || null;
            m.assignedSubText = s.assignedSubText || null;
            mobilesChanged = true;
        }
    });
    return { simsChanged, mobilesChanged };
}

/* Run the holder reconciliation once data is loaded, then persist the repaired
   rows. Called only after AMS_DB_READY so amsDbSave actually writes. */
function amsReconcileAndSaveSimMobileHolders() {
    if (typeof amsReconcileSimMobileAssignmentHolders !== "function") return;
    const healed = amsReconcileSimMobileAssignmentHolders();
    if (healed.simsChanged) amsDbSave("simCards").catch(() => {});
    if (healed.mobilesChanged) amsDbSave("mobiles").catch(() => {});
}

function amsUnlinkMobileSim(mobile, returnSim) {
    if (!mobile) return false;
    const empId = mobile.assignedTo;
    const num = String(mobile.simMobileNo || "0").trim();
    let simsChanged = false;
    AMS_DUMMY_SIM_CARDS.forEach(s => {
        const sameNumber = num && num !== "0" && num !== "__personal__" && String(s.mobileNumber || "").trim() === num && !s.personalMobile;
        const matched = amsSimMatchesMobile(s, mobile)
            || (sameNumber && (!s.linkedMobileId || amsSimMatchesMobile(s, mobile)));
        if (!matched) return;
        if (returnSim && empId && s.assignedTo === empId && s.status !== "Retired") {
            const emp = typeof amsGetEmployeeByAmsId === "function" ? amsGetEmployeeByAmsId(empId) : null;
            amsPushItemHistory(s, "sim", {
                date: new Date().toISOString().slice(0, 10),
                action: "Returned",
                empId: emp ? emp.empId : "",
                empName: emp ? emp.name : "",
                empDept: emp ? emp.dept : "",
                remarks: "Returned with linked mobile",
                statusLabel: "In Store",
            });
            s.assignedTo = null;
            s.assignedDate = "";
            s.assignedToSubordinate = null;
            s.assignedSubText = null;
            s.status = "In Store";
        }
        s.linkedMobileId = null;
        s.personalMobile = false;
        simsChanged = true;
    });
    if (num && num !== "0") mobile.simMobileNo = "0";
    return simsChanged;
}


/* =============================================================================
   8b) VENDOR MASTER  (suppliers behind Assets / Consumables / Spare Parts)
   ---------------------------------------------------------------------------
   A config-only master driven by the generic engine (js/master-table.js).
   The vendor names seeded here are the ones already referenced across the
   portal data (assets, consumables, spare parts) so every existing record
   links back to a vendor. amsGetActiveVendorNames() feeds the vendor
   datalists on the Asset / Consumable / Spare Parts forms.
   ===========================================================================*/

let AMS_VENDOR_SEQ = 12;

/* Vendor Category Master - DB-backed (vendorCategories collection). Feeds the
   "Supplies" multi-select on the Vendor Master form. Seeded in SQL. */
const AMS_DUMMY_VENDOR_CATEGORIES = [];

function amsGetActiveVendorCategoryNames() {
    return amsSortedStrings(AMS_DUMMY_VENDOR_CATEGORIES.filter(c => c.active).map(c => c.name));
}

function amsSplitVendorCategories(value) {
    return String(value || "").split(/[,|;]/).map(s => s.trim()).filter(Boolean);
}

function amsJoinVendorCategories(names) {
    const parts = Array.isArray(names)
        ? names.map(n => String(n || "").trim()).filter(Boolean)
        : amsSplitVendorCategories(names);
    const seen = new Set();
    const result = [];
    AMS_DUMMY_VENDOR_CATEGORIES.forEach(c => {
        if (parts.some(p => p.toLowerCase() === c.name.toLowerCase()) && !seen.has(c.name.toLowerCase())) {
            seen.add(c.name.toLowerCase());
            result.push(c.name);
        }
    });
    parts.forEach(p => {
        if (seen.has(p.toLowerCase())) return;
        seen.add(p.toLowerCase());
        result.push(p);
    });
    return result.join(", ");
}

function amsVendorHasCategory(vendorOrValue, categoryName) {
    const raw = vendorOrValue && typeof vendorOrValue === "object" ? vendorOrValue.category : vendorOrValue;
    const want = String(categoryName || "").toLowerCase();
    if (!want) return false;
    return amsSplitVendorCategories(raw).some(n => n.toLowerCase() === want);
}
function amsQuickAddVendorCategory(name, description) {
    const trimmed = (name || "").trim();
    if (!trimmed) return null;
    if (AMS_DUMMY_VENDOR_CATEGORIES.some(c => c.name.toLowerCase() === trimmed.toLowerCase())) return null;
    AMS_DUMMY_VENDOR_CATEGORIES.push({ name: trimmed, description: (description || "").trim(), active: true });
    amsDbSaveAsync("vendorCategories");
    return trimmed;
}

const AMS_PRINT_TERMS_USED_ON = [
    "Asset Issue Form",
    "Asset Handover Form",
    "Mobile Issue Form",
    "SIM Card Issue Form",
    "All",
];
const AMS_PRINT_TERMS_FORMS = AMS_PRINT_TERMS_USED_ON.filter(v => v !== "All");
const AMS_PRINT_TERMS_MIN = 2;
const AMS_PRINT_TERMS_MAX = 50;
const AMS_DUMMY_PRINT_TERMS = [];
let AMS_PRINT_TERM_SEQ = 0;

function amsNextPrintTermId() {
    AMS_PRINT_TERM_SEQ += 1;
    return `PT-${String(AMS_PRINT_TERM_SEQ).padStart(3, "0")}`;
}

function amsBackfillPrintTermIds() {
    const max = AMS_DUMMY_PRINT_TERMS.reduce((m, item) =>
        Math.max(m, parseInt(String(item.termId || "0").replace(/\D/g, ""), 10) || 0), 0);
    if (max >= AMS_PRINT_TERM_SEQ) AMS_PRINT_TERM_SEQ = max;
    let assigned = false;
    AMS_DUMMY_PRINT_TERMS.forEach(item => {
        if (!item.termId) {
            item.termId = amsNextPrintTermId();
            assigned = true;
        }
        if (item.sortOrder == null || item.sortOrder === "") item.sortOrder = 10;
        else item.sortOrder = Number(item.sortOrder) || 0;
        if (item.active == null) item.active = true;
    });
    return assigned;
}

function amsPrintTermText(item) {
    return String(item && item.text != null ? item.text : "").trim();
}

function amsPrintTermIsCountable(item) {
    return !!(item && item.active && amsPrintTermText(item));
}

function amsPrintTermMatchesForm(item, formUsedOn) {
    if (!amsPrintTermIsCountable(item)) return false;
    return item.usedOn === "All" || item.usedOn === formUsedOn;
}

function amsCountPrintTermsForForm(formUsedOn, proposed) {
    const list = proposed || AMS_DUMMY_PRINT_TERMS;
    return list.filter(item => amsPrintTermMatchesForm(item, formUsedOn)).length;
}

function amsGetPrintTerms(formUsedOn) {
    const rows = AMS_DUMMY_PRINT_TERMS
        .filter(item => amsPrintTermMatchesForm(item, formUsedOn))
        .slice()
        .sort((a, b) => {
            const sa = Number(a.sortOrder) || 0;
            const sb = Number(b.sortOrder) || 0;
            if (sa !== sb) return sa - sb;
            return amsPrintTermText(a).localeCompare(amsPrintTermText(b));
        })
        .slice(0, AMS_PRINT_TERMS_MAX);
    if (rows.length < AMS_PRINT_TERMS_MIN) return [];
    return rows.map(item => amsPrintTermText(item));
}

function amsBuildPrintTermsHtml(formUsedOn) {
    const terms = amsGetPrintTerms(formUsedOn);
    if (!terms.length) return "";
    return `<ol class="pf-declaration">${terms.map(t => `<li>${amsEsc(t)}</li>`).join("")}</ol>`;
}

function amsPrintTermsWouldBreak(proposed) {
    for (let i = 0; i < AMS_PRINT_TERMS_FORMS.length; i++) {
        const form = AMS_PRINT_TERMS_FORMS[i];
        const nextCount = amsCountPrintTermsForForm(form, proposed);
        if (nextCount > AMS_PRINT_TERMS_MAX) {
            return `${form} would exceed ${AMS_PRINT_TERMS_MAX} rules.`;
        }
        const currentCount = amsCountPrintTermsForForm(form, AMS_DUMMY_PRINT_TERMS);
        if (currentCount >= AMS_PRINT_TERMS_MIN && nextCount < AMS_PRINT_TERMS_MIN) {
            return `${form} must keep at least ${AMS_PRINT_TERMS_MIN} active rules.`;
        }
    }
    return "";
}

function amsValidatePrintTermWrite(values, existing) {
    const text = String(values && values.text != null ? values.text : "").trim();
    if (!text) return { allowed: false, reason: "Rule Text is required." };
    if (!values.usedOn) return { allowed: false, reason: "Used On is required." };
    const sortOrder = parseInt(values.sortOrder, 10);
    if (values.sortOrder === "" || values.sortOrder == null || Number.isNaN(sortOrder)) {
        return { allowed: false, reason: "Sort Order is required." };
    }
    const nextActive = !["false", "0", "no"].includes(String(values.active).toLowerCase());
    const proposedItem = {
        ...(existing || {}),
        ...values,
        text,
        sortOrder,
        active: nextActive,
    };
    const proposed = AMS_DUMMY_PRINT_TERMS.map(item => item === existing ? proposedItem : { ...item });
    if (!existing) proposed.push(proposedItem);
    const reason = amsPrintTermsWouldBreak(proposed);
    if (reason) return { allowed: false, reason };
    values.text = text;
    values.sortOrder = sortOrder;
    return { allowed: true };
}

function amsValidatePrintTermToggle(item, newActive) {
    const proposed = AMS_DUMMY_PRINT_TERMS.map(row =>
        row === item ? { ...row, active: newActive } : { ...row });
    const reason = amsPrintTermsWouldBreak(proposed);
    if (reason) throw new Error(reason);
}

function amsValidatePrintTermDelete(item) {
    const proposed = AMS_DUMMY_PRINT_TERMS.filter(row => row !== item).map(row => ({ ...row }));
    const reason = amsPrintTermsWouldBreak(proposed);
    if (reason) return { allowed: false, reason };
    return { allowed: true };
}

const AMS_DUMMY_VENDORS = [];


/* Live vendor names for the Asset / Consumable / Spare Parts vendor fields */
function amsGetActiveVendorNames() {
    return amsSortedStrings(AMS_DUMMY_VENDORS.filter(v => v.active).map(v => v.name));
}

/* Refills every <select class="ams-vendor-select"> (the "pick a Vendor" fields
   on the Asset / Consumable / Spare Parts forms) with the active vendor list.
   Keeps the currently-selected value, and if it is no longer in the master it
   is preserved as an extra option so old records still show their vendor. */
function amsPopulateVendorSelects() {
    const names = amsGetActiveVendorNames();
    document.querySelectorAll("select.ams-vendor-select").forEach(sel => {
        const current = sel.value;
        sel.innerHTML = `<option value="">(None - optional)</option>` +
            names.map(n => `<option value="${amsEsc(n)}">${amsEsc(n)}</option>`).join("");
        if (current && !names.some(n => n === current)) {
            const opt = document.createElement("option");
            opt.value = current; opt.textContent = current;
            sel.appendChild(opt);
        }
        if (current) sel.value = current;
    });
}

/* Sets a vendor select to a given vendor name, adding it as an option first if
   it is not in the current master list (so old records never show blank). */
function amsSetVendorSelectValue(selId, value) {
    amsSetSelectValue(selId, value);
}

/* Sets any <select> to a stored value. If that value is missing from the
   option list (imported / deactivated master), it is added so Edit never
   shows blank when the record still has the value. */
function amsSetSelectValue(selOrId, value) {
    const sel = typeof selOrId === "string" ? document.getElementById(selOrId) : selOrId;
    if (!sel) return;
    const keep = value == null ? "" : String(value);
    if (keep && !Array.from(sel.options).some(o => o.value === keep)) {
        const opt = document.createElement("option");
        opt.value = keep;
        opt.textContent = keep;
        sel.appendChild(opt);
    }
    sel.value = keep;
}

/* Fills an <input type="date"> from any stored / imported date format. */
function amsSetDateInput(elOrId, value) {
    const el = typeof elOrId === "string" ? document.getElementById(elOrId) : elOrId;
    if (!el) return;
    el.value = amsParseDMY(value) || "";
}

/* ---- Vendor quick-add (+) : one shared popover, dropped next to whichever
   vendor select's "+" was clicked. Used by the Asset / Consumable / Spare
   Parts forms. ---- */
let amsVendorQaTarget = null;

function amsCloseVendorQa() {
    document.querySelectorAll("#amsQaPopoverVendor.open").forEach(p => p.classList.remove("open"));
}

function amsWireVendorQuickAdds() {
    /* Build the shared popover once */
    let popover = document.getElementById("amsQaPopoverVendor");
    if (!popover) {
        popover = document.createElement("div");
        popover.className = "quickadd-popover";
        popover.id = "amsQaPopoverVendor";
        popover.innerHTML = `
            <label class="qa-label">New Vendor Name *</label>
            <input type="text" id="amsQaVendorName" class="input" placeholder="e.g. Tech Solutions India">
            <label class="qa-label">Contact Person</label>
            <input type="text" id="amsQaVendorContact" class="input" placeholder="Optional">
            <label class="qa-label">Phone</label>
            <input type="text" id="amsQaVendorPhone" class="input" placeholder="Optional">
            <label class="qa-label">Email</label>
            <input type="text" id="amsQaVendorEmail" class="input" placeholder="Optional">
            <label class="qa-label">City</label>
            <input type="text" id="amsQaVendorCity" class="input" placeholder="Optional">
            <div class="qa-actions" style="display:flex; gap:8px; justify-content:flex-end; margin-top:10px;">
                <button type="button" class="btn btn-secondary" data-ams-qa-vendor-cancel>Cancel</button>
                <button type="button" class="btn btn-primary" id="amsQaVendorSave">Add</button>
            </div>`;
        document.body.appendChild(popover);
    }

    document.querySelectorAll("[data-quickadd-vendor]").forEach(btn => {
        btn.addEventListener("click", (e) => {
            e.stopPropagation();
            amsVendorQaTarget = btn.getAttribute("data-quickadd-vendor");
            const host = btn.closest(".select-with-add") || btn.parentElement;
            host.appendChild(popover);
            const wasOpen = popover.classList.contains("open");
            amsCloseVendorQa();
            if (!wasOpen) popover.classList.add("open");
        });
    });

    document.querySelectorAll("[data-ams-qa-vendor-cancel]").forEach(btn => btn.addEventListener("click", amsCloseVendorQa));
    document.addEventListener("click", (e) => {
        if (!e.target.closest("#amsQaPopoverVendor") && !e.target.closest("[data-quickadd-vendor]")) amsCloseVendorQa();
    });

    const saveBtn = document.getElementById("amsQaVendorSave");
    if (saveBtn) saveBtn.addEventListener("click", () => {
        const name = document.getElementById("amsQaVendorName").value.trim();
        if (!name) { alert("Enter a Vendor name."); return; }
        if (AMS_DUMMY_VENDORS.some(v => v.name.toLowerCase() === name.toLowerCase())) { alert("This Vendor already exists."); return; }
        AMS_DUMMY_VENDORS.push({
            vendorId: "VEN-" + String(++AMS_VENDOR_SEQ).padStart(6, "0"),
            name,
            contactPerson: document.getElementById("amsQaVendorContact").value.trim(),
            phone: document.getElementById("amsQaVendorPhone").value.trim(),
            email: document.getElementById("amsQaVendorEmail").value.trim(),
            city: document.getElementById("amsQaVendorCity").value.trim(),
            category: "All", gstin: "", remarks: "", active: true,
        });
        amsPopulateVendorSelects();
        if (amsVendorQaTarget && document.getElementById(amsVendorQaTarget)) {
            document.getElementById(amsVendorQaTarget).value = name;
        }
        ["amsQaVendorName", "amsQaVendorContact", "amsQaVendorPhone", "amsQaVendorEmail", "amsQaVendorCity"]
            .forEach(id => { const el = document.getElementById(id); if (el) el.value = ""; });
        amsCloseVendorQa();
        amsNotify(`Vendor "${name}" added.`, "success");
    });
}

/* =============================================================================
   9) EMPLOYEE MASTER  (people, departments, hierarchy & assignments)
   Departments / designations are SQL-backed (AMS_DUMMY_DEPARTMENTS /
   AMS_DESIGNATION_OPTIONS). Seeded on run/rerun.
   ===========================================================================*/

/* Hidden AMS IDs (employee AMS ID, AMS Asset ID) are knowledge-only for
   Supreme Root. Other roles always see company / display IDs. */
function amsIsSupremeRoot() {
    const role = (typeof amsGetViewingAsRole === "function") ? amsGetViewingAsRole() : "";
    return role === "Supreme Root";
}

/* ---- Credential levels (legacy names kept for older imports) ----- */
const CREDENTIAL_LEVELS = [
    { name: "Standard User",  amsVisible: false },
    { name: "Administrator",  amsVisible: false },
    { name: "Super Root",     amsVisible: false },
    { name: "Supreme Root",   amsVisible: true  }
];

/* ---- Facilities checked / disabled during employee exit or handover --------- */
const FACILITIES_CHECKLIST = [
    { key: "email",  label: "Email Login",            revokedOnExit: true },
    { key: "erp",    label: "ERP Login",              revokedOnExit: true },
    { key: "vpn",    label: "VPN Access",             revokedOnExit: true },
    { key: "card",   label: "Building Access Card",   revokedOnExit: true },
    { key: "phone",  label: "Phone / Extension",      revokedOnExit: true },
    { key: "share",  label: "Shared Drive / Mail Group", revokedOnExit: true }
];

/* ---- Employee records -------------------------------------------------------
 *  amsId      : AUTO-GENERATED (EMP-<DeptShort>-000001) - hidden from normal users
 *  empId      : the ID given by the company (e.g. 00609, D00001). Default EMP-000001.
 *  managerAmsId : reports-to relationship (used to compute subordinate assets)
 * ---------------------------------------------------------------------------*/
const DUMMY_EMPLOYEES = [];


/* ---- Employee helper functions ---------------------------------------------- */

/* Returns the short-form for a department name (falls back to GEN) */
function getDeptShort(departmentName) {
    const fromMap = amsDeptShort(departmentName);
    if (fromMap) return fromMap;
    const dept = AMS_DUMMY_DEPARTMENTS.find(d => d.name === departmentName);
    return dept ? (dept.shortform || dept.short || "GEN") : "GEN";
}

/* Returns the employee's COMPANY-ISSUED (display) ID - e.g. "00339" - never the
   hidden internal AMS ID ("EMP-INS-000001"). Accepts both the raw employee
   record (empId = company ID) and the portal view-model from
   amsGetEmployeeByAmsId (which mirrors the AMS ID into empId and keeps the
   company ID in empIdCompany), so printed forms always show the display ID. */
function amsGetEmployeeDisplayId(emp) {
    if (!emp) return "";
    if (emp.empIdCompany) return emp.empIdCompany;
    return emp.empId || emp.amsId || "";
}

/* Auto-generates the next AMS ID for a department, e.g. EMP-IT-000004.
   Uses the highest existing sequence number for that department so IDs stay
   unique even when records have been removed (leaving gaps). */
function generateAmsId(departmentName) {
    const short = getDeptShort(departmentName);
    const prefix = "EMP-" + short + "-";
    let maxSeq = 0;
    DUMMY_EMPLOYEES.forEach(e => {
        if (e.amsId && e.amsId.indexOf(prefix) === 0) {
            const seq = parseInt(e.amsId.slice(prefix.length), 10);
            if (!isNaN(seq) && seq > maxSeq) maxSeq = seq;
        }
    });
    return prefix + String(maxSeq + 1).padStart(6, "0");
}

/* Combines first + middle + last into a display name. Newer records store a
   single `name` field (full name, exactly as typed); older records still use
   firstName/middleName/lastName and are migrated to `name` on load. */
function getEmployeeFullName(emp) {
    if (emp && emp.name) return emp.name;
    return [emp && emp.firstName, emp && emp.middleName, emp && emp.lastName].filter(Boolean).join(" ");
}

/* Returns the initials of an employee (for the avatar). With the single full
   name format the initials come from the first and last word of the name. */
function getEmployeeInitials(emp) {
    if (emp && emp.name) {
        const parts = String(emp.name).trim().split(/\s+/);
        const first = parts[0] || "";
        const last = parts.length > 1 ? parts[parts.length - 1] : "";
        return (first[0] || "") + (last[0] || "");
    }
    return ((emp && emp.firstName[0]) || "") + ((emp && emp.lastName[0]) || "");
}

/* Migrates legacy First/Middle/Last records to the single full-name `name`
   field (idempotent - records that already have `name` are left alone). */
function amsMigrateEmployeeNames() {
    let changed = false;
    DUMMY_EMPLOYEES.forEach(e => {
        if (!e.name && (e.firstName || e.lastName)) {
            e.name = [e.firstName, e.middleName, e.lastName].filter(Boolean).join(" ");
            changed = true;
        }
    });
    if (changed) amsDbSaveAsync("employees");
}

/* All employees, optionally filtered by status */
function getEmployees(statusFilter) {
    if (!statusFilter || statusFilter === "All") return DUMMY_EMPLOYEES;
    return DUMMY_EMPLOYEES.filter(e => e.status === statusFilter);
}

function amsEmpByAmsIdMap() {
    if (AMS_EMP_BY_AMS_ID) return AMS_EMP_BY_AMS_ID;
    const map = Object.create(null);
    DUMMY_EMPLOYEES.forEach(e => { if (e && e.amsId) map[e.amsId] = e; });
    AMS_EMP_BY_AMS_ID = map;
    return map;
}

/* Finds one employee by AMS ID */
function findEmployee(amsId) {
    if (!amsId) return undefined;
    return amsEmpByAmsIdMap()[amsId];
}

/* Finds one employee by AMS ID OR company ID */
function findEmployeeAny(identifier) {
    if (!identifier) return null;
    const id = String(identifier).trim().toLowerCase().replace(/\s+/g, " ");
    return DUMMY_EMPLOYEES.find(e => {
        if (e.amsId && e.amsId.toLowerCase().replace(/\s+/g, " ") === id) return true;
        if (e.empId && e.empId.toLowerCase().replace(/\s+/g, " ") === id) return true;
        /* Match by name too (case-insensitive, whitespace-tolerant) so a CSV
           that references the reporting manager by FULL NAME still resolves,
           even though records store First / Middle / Last separately. */
        const name = getEmployeeFullName(e).toLowerCase().replace(/\s+/g, " ");
        if (name === id) return true;
        return false;
    });
}

/* Adds a new employee and returns the record with its generated AMS ID.
   Also registers the employee's department/designation in BOTH lookup masters
   (and persists) so they show up in the Department / Designation Masters even
   when the employee was bulk-imported with a lookup that only existed in one
   master source. */
function addEmployee(data) {
    amsEnsureDepartment(data.department, data.deptShort || "");
    amsEnsureDesignation(data.designation);
    const emp = {
        amsId: generateAmsId(data.department),
        empId: data.empId || "EMP-000001",
        name: data.name || "",
        firstName: data.firstName || "",
        middleName: data.middleName || "",
        lastName: data.lastName || "",
        department: data.department,
        designation: data.designation,
        contact: data.contact || "",
        email: data.email || "",
        managerAmsId: data.managerAmsId || null,
        /* As-typed reporting manager reference from a bulk import (kept verbatim
           even when the manager record does not exist yet). */
        managerName: data.managerName || "",
        managerId: data.managerId || "",
        site: data.site || "",
        status: "Active",
        exitDate: null
    };
    DUMMY_EMPLOYEES.push(emp);
    amsInvalidateLookupCaches();
    amsDbSaveAsync("employees");
    amsResolvePendingManagers();
    return emp;
}

/* Updates the editable fields of an existing employee */
function updateEmployee(amsId, data) {
    const emp = findEmployee(amsId);
    if (!emp) return null;
    emp.empId = data.empId || "EMP-000001";
    emp.name = data.name || "";
    emp.firstName = data.firstName || "";
    emp.middleName = data.middleName || "";
    emp.lastName = data.lastName || "";
    emp.department = data.department;
    emp.designation = data.designation;
    emp.contact = data.contact || "";
    emp.email = data.email || "";
    emp.managerAmsId = data.managerAmsId || null;
    emp.site = data.site || "";
    amsDbSaveAsync("employees");
    amsResolvePendingManagers();
    return emp;
}

/* Auto-links employees whose reporting manager did not exist yet when they were
   added/imported. Such employees keep a pendingManagerRef (the manager's full
   name, company Employee ID or AMS ID) until a matching employee record exists;
   once it does, managerAmsId is filled in here. Called after every employee
   mutation + on page init, so a manager that "joined later" links to their
   reports automatically. Returns true if any link was made (so callers can
   re-render/save if needed). */
function amsResolvePendingManagers() {
    let changed = false;
    DUMMY_EMPLOYEES.forEach(emp => {
        if (!emp.pendingManagerRef || emp.managerAmsId) return;
        const mgr = findEmployeeAny(emp.pendingManagerRef);
        if (mgr && mgr.amsId !== emp.amsId) {
            emp.managerAmsId = mgr.amsId;
            emp.managerName = getEmployeeFullName(mgr);
            emp.managerId = emp.managerId || mgr.empId;
            delete emp.pendingManagerRef;
            changed = true;
        }
    });
    if (changed) amsDbSaveAsync("employees");
    return changed;
}

function amsExitDispositionOf(dispositions, kind, key, exitingAmsId) {
    const list = Array.isArray(dispositions) ? dispositions : [];
    const found = list.find(d => d && d.kind === kind && String(d.key) === String(key));
    const accessories = found && Array.isArray(found.accessories) ? found.accessories.slice() : null;
    if (found && found.action === "give" && found.toAmsId && found.toAmsId !== exitingAmsId) {
        const toEmp = findEmployee(found.toAmsId);
        if (toEmp && toEmp.status === "Active") return { action: "give", toEmp, accessories };
    }
    return { action: "return", toEmp: null, accessories };
}

function amsExitGiveRemark(emp, exitDate, exitReason, toEmp) {
    const name = emp ? getEmployeeFullName(emp) : "employee";
    const toName = toEmp ? getEmployeeFullName(toEmp) : "another employee";
    const reason = (exitReason || "").trim();
    return reason
        ? `User has exited (${name}, ${exitDate || ""}). Given to ${toName}. Reason: ${reason}`
        : `User has exited (${name}, ${exitDate || ""}). Given to ${toName}.`;
}

function amsAnnotateExitSnapDisposition(snap, disp) {
    if (!snap) return snap;
    snap.exitDisposition = disp && disp.action === "give" ? "give" : "return";
    if (disp && Array.isArray(disp.accessories)) {
        snap.accessories = disp.accessories.slice();
    } else if (!Array.isArray(snap.accessories)) {
        snap.accessories = [];
    }
    if (disp && disp.action === "give" && disp.toEmp) {
        snap.givenToAmsId = disp.toEmp.amsId;
        snap.givenToName = getEmployeeFullName(disp.toEmp);
        snap.givenToEmpId = disp.toEmp.empId || "";
        snap.status = snap.simId ? "Issued" : "Assigned";
    } else {
        snap.givenToAmsId = "";
        snap.givenToName = "";
        snap.givenToEmpId = "";
        snap.status = "In Store";
    }
    return snap;
}

/* Marks an employee as exited. Each direct holding defaults to Return (In Store);
    Exit can instead give a holding to another active employee. Snapshots holdings
    + assignment accessories + facilities into AMS_DUMMY_EXIT_RECORDS so the
    printed Handover Form stays accurate after assets leave the exiting person.

    exitReason         : selected Reason of Exit (Resignation, Retirement, etc.)
    teamInchargeAmsId  : optional - the new Incharge/HOD who takes over the
                         exiting employee's direct subordinates. Their managerAmsId
                         is re-pointed to this person so the team's asset records
                         continue under the new incharge, and the transfer is
                         snapshotted for the printed Handover Form.
    holdingDispositions: optional [{ key, kind, action: "return"|"give", toAmsId }] */
function exitEmployee(amsId, exitDate, remarks, facilitiesDisabled, exitReason, teamInchargeAmsId, facilitiesNotApplicable, holdingDispositions) {
    const emp = findEmployee(amsId);
    if (!emp) return null;
    emp.status = "Exited";
    emp.exitDate = exitDate || new Date().toISOString().slice(0, 10);
    emp.exitRemarks = remarks || "";
    emp.exitReason = exitReason || "";

    const returnDate = emp.exitDate;
    const returnNote = amsExitReturnRemark(emp, returnDate, emp.exitReason);

    /* Snapshot the direct assets / mobiles / SIMs held at exit (before returning
       or giving them), including accessories so the Handover Form can list them. */
    const directAssetsHeld = DUMMY_ASSETS
        .filter(a => a.assignedTo === amsId)
        .map(a => {
            const disp = amsExitDispositionOf(holdingDispositions, "asset", a.id, amsId);
            const note = disp.action === "give" ? amsExitGiveRemark(emp, returnDate, emp.exitReason, disp.toEmp) : returnNote;
            return amsAnnotateExitSnapDisposition({
                id: a.id, assetId: a.id, type: a.type, makeModel: amsAssetMakeModel(a),
                site: a.currentSite || a.site, currentSite: a.currentSite || a.site,
                assignedDepartment: a.assignedDepartment,
                remarks: amsLiveRemarksOnly(a.remarks), usageNote: a.usageNote,
                exitNote: note, lifecycleNotes: (Array.isArray(a.lifecycleNotes) ? a.lifecycleNotes.slice() : []),
                assignedTo: a.assignedTo, displayId: a.displayId, isLegacyId: !!a.isLegacyId,
                accessories: Array.isArray(a.accessories) ? a.accessories.slice() : [],
                returnDate,
            }, disp);
        });
    const directMobilesHeld = DUMMY_MOBILES
        .filter(a => a.assignedTo === amsId)
        .map(a => {
            const disp = amsExitDispositionOf(holdingDispositions, "mobile", a.id, amsId);
            const note = disp.action === "give" ? amsExitGiveRemark(emp, returnDate, emp.exitReason, disp.toEmp) : returnNote;
            return amsAnnotateExitSnapDisposition({
                id: a.id, displayId: a.displayId, isLegacyId: !!a.isLegacyId, type: a.type, make: a.make, model: a.model,
                makeModel: amsAssetMakeModel(a),
                imei1: a.imei1, imei2: a.imei2, batteryNo: a.batteryNo, chargerNo: a.chargerNo,
                simMobileNo: a.simMobileNo || "0",
                site: a.currentSite || a.site, currentSite: a.currentSite || a.site,
                remarks: amsLiveRemarksOnly(a.remarks), status: a.status, assignedTo: a.assignedTo,
                exitNote: note, lifecycleNotes: (Array.isArray(a.lifecycleNotes) ? a.lifecycleNotes.slice() : []),
                assignedToSubordinate: a.assignedToSubordinate, assignedSubText: a.assignedSubText,
                accessories: Array.isArray(a.accessories) ? a.accessories.slice() : [],
                returnDate,
            }, disp);
        });
    const directSimCardsHeld = AMS_DUMMY_SIM_CARDS
        .filter(s => s.assignedTo === amsId)
        .map(s => {
            const disp = amsExitDispositionOf(holdingDispositions, "sim", s.simId, amsId);
            const note = disp.action === "give" ? amsExitGiveRemark(emp, returnDate, emp.exitReason, disp.toEmp) : returnNote;
            return amsAnnotateExitSnapDisposition({
                simId: s.simId, mobileNumber: s.mobileNumber, operator: s.operator,
                plan: s.plan, status: s.status, assignedTo: s.assignedTo,
                assignedToSubordinate: s.assignedToSubordinate, assignedSubText: s.assignedSubText,
                linkedMobileId: s.linkedMobileId || null, personalMobile: !!s.personalMobile,
                accessories: Array.isArray(s.accessories) ? s.accessories.slice() : [],
                remarks: amsLiveRemarksOnly(s.remarks),
                exitNote: note, lifecycleNotes: (Array.isArray(s.lifecycleNotes) ? s.lifecycleNotes.slice() : []),
                returnDate,
            }, disp);
        });

    const disabled = Array.isArray(facilitiesDisabled) ? facilitiesDisabled.map(String) : [];
    const notApplicable = Array.isArray(facilitiesNotApplicable) ? facilitiesNotApplicable.map(String) : [];

    /* ---- Subordinate / team transfer to the new Incharge / HOD ----
       Direct subordinates (still active) get their reporting line re-pointed to
       the chosen incharge so their asset records continue under them. */
    const subordinates = getSubordinates(amsId);
    const incharge = teamInchargeAmsId && teamInchargeAmsId !== amsId ? findEmployee(teamInchargeAmsId) : null;

    let teamTransferredTo = null;
    const subordinateAssetsTransferred = [];
    if (incharge) {
        subordinates.forEach(sub => { sub.managerAmsId = incharge.amsId; });
        teamTransferredTo = {
            amsId: incharge.amsId,
            empId: incharge.empId,
            name: getEmployeeFullName(incharge),
            department: incharge.department,
            designation: incharge.designation,
        };
        subordinates.forEach(sub => {
            getEmployeeAssets(sub.amsId).forEach(a => {
                subordinateAssetsTransferred.push({
                    subAmsId: sub.amsId, subName: getEmployeeFullName(sub), subEmpId: amsGetEmployeeDisplayId(sub),
                    assetId: a.id, type: a.type, makeModel: amsAssetMakeModel(a),
                    site: a.currentSite || a.site, status: a.status, kind: "asset",
                });
            });
            getEmployeeMobiles(sub.amsId).forEach(a => {
                subordinateAssetsTransferred.push({
                    subAmsId: sub.amsId, subName: getEmployeeFullName(sub), subEmpId: amsGetEmployeeDisplayId(sub),
                    assetId: a.id, type: a.type, makeModel: amsAssetMakeModel(a),
                    site: a.currentSite || a.site, status: a.status, kind: "mobile",
                    imei1: a.imei1, simMobileNo: a.simMobileNo,
                });
            });
            getEmployeeSimCards(sub.amsId).forEach(s => {
                subordinateAssetsTransferred.push({
                    subAmsId: sub.amsId, subName: getEmployeeFullName(sub), subEmpId: amsGetEmployeeDisplayId(sub),
                    assetId: s.simId, type: "SIM Card", makeModel: [s.operator, s.plan].filter(Boolean).join(" / "),
                    site: s.mobileNumber || "-", status: s.status, kind: "sim",
                });
            });
        });
    }

    const subordinateMobilesHeld = [];
    const subordinateSimCardsHeld = [];
    getSubordinates(amsId).forEach(sub => {
        /* Only what the subordinate PERSONALLY holds - skip custodian-held ones
           (real user deeper), so they do not cascade onto every senior's form. */
        getEmployeeMobiles(sub.amsId).forEach(a => {
            if (amsAssetIsDeptOrSub(a)) return;
            subordinateMobilesHeld.push({
                ...a, id: a.id, holder: getEmployeeFullName(sub), holderId: amsGetEmployeeDisplayId(sub),
                site: a.currentSite || a.site, subName: getEmployeeFullName(sub), subEmpId: amsGetEmployeeDisplayId(sub),
            });
        });
        getEmployeeSimCards(sub.amsId).forEach(s => {
            if (amsAssetIsDeptOrSub(s)) return;
            subordinateSimCardsHeld.push({
                ...s, holder: getEmployeeFullName(sub), holderId: amsGetEmployeeDisplayId(sub),
                subName: getEmployeeFullName(sub), subEmpId: amsGetEmployeeDisplayId(sub),
            });
        });
    });

    AMS_DUMMY_EXIT_RECORDS.push({
        exitId: amsGenerateExitId(),
        amsId,
        empId: emp.empId,
        empName: getEmployeeFullName(emp),
        empDept: emp.department,
        empDesignation: emp.designation,
        exitDate: emp.exitDate,
        exitReason: emp.exitReason,
        exitRemarks: emp.exitRemarks,
        facilitiesDisabled: disabled,
        facilitiesNotApplicable: notApplicable,
        directAssetsHeld,
        directMobilesHeld,
        directSimCardsHeld,
        subordinateMobilesHeld,
        subordinateSimCardsHeld,
        teamTransferredTo,
        subordinateAssetsTransferred,
    });

    /* Return (In Store) or give each holding. Team / subordinate holdings stay
       with the new incharge after the transfer above. */
    DUMMY_ASSETS.forEach(a => {
        if (a.assignedTo !== amsId) return;
        const disp = amsExitDispositionOf(holdingDispositions, "asset", a.id, amsId);
        if (disp.action === "give") amsMarkHoldingGivenOnExit(a, emp, returnDate, disp.toEmp, emp.exitReason, "asset", disp.accessories);
        else amsMarkHoldingReturnedOnExit(a, emp, returnDate, returnNote, "asset", disp.accessories);
    });
    DUMMY_MOBILES.forEach(a => {
        if (a.assignedTo !== amsId) return;
        const disp = amsExitDispositionOf(holdingDispositions, "mobile", a.id, amsId);
        if (disp.action === "give") {
            amsMarkHoldingGivenOnExit(a, emp, returnDate, disp.toEmp, emp.exitReason, "mobile", disp.accessories);
        } else {
            if (typeof amsUnlinkMobileSim === "function") amsUnlinkMobileSim(a, false);
            amsMarkHoldingReturnedOnExit(a, emp, returnDate, returnNote, "mobile", disp.accessories);
        }
    });
    AMS_DUMMY_SIM_CARDS.forEach(s => {
        if (s.assignedTo !== amsId) return;
        const disp = amsExitDispositionOf(holdingDispositions, "sim", s.simId, amsId);
        if (disp.action === "give") {
            amsMarkHoldingGivenOnExit(s, emp, returnDate, disp.toEmp, emp.exitReason, "sim", disp.accessories);
        } else {
            if (s.linkedMobileId && !s.personalMobile) {
                const m = amsFindMobileByRef(s.linkedMobileId);
                if (m && String(m.simMobileNo || "0") === String(s.mobileNumber || "")) m.simMobileNo = "0";
            }
            s.linkedMobileId = null;
            s.personalMobile = false;
            amsMarkHoldingReturnedOnExit(s, emp, returnDate, returnNote, "sim", disp.accessories);
        }
    });
    amsDbSaveAsync("employees");
    amsDbSaveAsync("assets");
    amsDbSaveAsync("mobiles");
    amsDbSaveAsync("simCards");
    amsDbSaveAsync("exitRecords");
    return emp;
}

/* Restores an exited employee to Active. The original Exit Record snapshot
   (Handover Form) and activity-log entries stay on file. Returned assets /
   mobiles / SIMs stay In Store; team incharge transfer is not reversed. */
function reactivateEmployee(amsId, remarks) {
    const emp = findEmployee(amsId);
    if (!emp) return null;
    if (emp.status === "Active" && !emp.exitDate) return emp;
    const rec = getExitRecord(amsId);
    const today = new Date().toISOString().slice(0, 10);
    const previousExitDate = emp.exitDate || (rec && rec.exitDate) || "";
    const previousReason = emp.exitReason || (rec && rec.exitReason) || "";
    emp.status = "Active";
    emp.exitDate = null;
    emp.exitRemarks = "";
    emp.exitReason = "";
    emp.reactivatedDate = today;
    emp.reactivationRemarks = remarks || "";
    if (rec) {
        rec.reactivatedAt = new Date().toISOString();
        rec.reactivatedDate = today;
        rec.reactivationRemarks = remarks || "";
        rec.employeeReactivated = true;
    }
    amsDbSaveAsync("employees");
    amsDbSaveAsync("exitRecords");
    return {
        emp,
        previousExitDate,
        previousReason,
        rec,
    };
}

function amsExitReturnRemark(emp, exitDate, exitReason) {
    const name = emp ? getEmployeeFullName(emp) : "employee";
    const reason = (exitReason || "").trim();
    return reason
        ? `User has exited (${name}, ${exitDate || ""}). Reason: ${reason}`
        : `User has exited (${name}, ${exitDate || ""}).`;
}

function amsHoldingHasExitReturnNote(item) {
    if (!item) return false;
    if (item.exitNote && String(item.exitNote).indexOf("User has exited") !== -1) return true;
    if ((Array.isArray(item.lifecycleNotes) ? item.lifecycleNotes : []).some(n =>
        n && String(n.text || n.note || "").indexOf("User has exited") !== -1)) return true;
    if (String(item.remarks || "").indexOf("User has exited") !== -1) return true;
    return (Array.isArray(item.history) ? item.history : []).some(h =>
        h && String(h.remarks || h.note || "").indexOf("User has exited") !== -1);
}

function amsExitAccessoriesNote(item, accessories) {
    const list = Array.isArray(accessories)
        ? accessories
        : (Array.isArray(item && item.accessories) ? item.accessories : []);
    if (item && Array.isArray(accessories)) item.accessories = accessories.slice();
    return amsAccessoriesText(list);
}

function amsMarkHoldingReturnedOnExit(item, emp, returnDate, note, kind, accessories) {
    if (!item || !emp || item.assignedTo !== emp.amsId) return false;
    const alreadyNoted = amsHoldingHasExitReturnNote(item);
    const accNote = amsExitAccessoriesNote(item, accessories);
    const heldSubId = item.assignedToSubordinate || null;
    const heldSubText = item.assignedSubText || null;
    if (!alreadyNoted) {
        const displayId = kind === "sim"
            ? (item.simId || "")
            : (typeof amsBaseDisplayId === "function" ? amsBaseDisplayId(item) : (item.id || ""));
        amsPushItemHistory(item, kind === "sim" ? "sim" : (kind === "mobile" ? "mobile" : "asset"), {
            date: returnDate,
            action: "Returned",
            empId: emp ? emp.empId : "",
            empName: emp ? getEmployeeFullName(emp) : "",
            empDept: emp ? (emp.department || emp.dept || "") : "",
            assetIdFull: displayId,
            statusLabel: "In Store",
            accessories: accNote,
            remarks: note,
            note: note,
            assignedToSubordinate: heldSubId,
            assignedSubText: heldSubText,
        });
        amsAppendLifecycleNote(item, note, "exit-return");
        item.exitNote = note;
        item.returnDate = returnDate;
    } else if (!item.returnDate) {
        item.returnDate = returnDate;
    }
    item.assignedTo = null;
    if (kind !== "sim") {
        item.assignedToSubordinate = null;
        item.assignedSubText = null;
        item.assignedDepartment = null;
        item.assignedDeptText = null;
        item.usageNote = null;
        item.dept = "";
        item.status = "In Store";
        if (typeof amsComputeFullId === "function") item.id = amsComputeFullId(item);
    } else {
        item.assignedToSubordinate = null;
        item.assignedSubText = null;
        item.assignedDate = "";
        item.status = "In Store";
    }
    return true;
}

function amsMarkHoldingGivenOnExit(item, emp, exitDate, toEmp, exitReason, kind, accessories) {
    if (!item || !emp || !toEmp || item.assignedTo !== emp.amsId) return false;
    const note = amsExitGiveRemark(emp, exitDate, exitReason, toEmp);
    const accNote = amsExitAccessoriesNote(item, accessories);
    const displayId = kind === "sim"
        ? (item.simId || "")
        : (typeof amsBaseDisplayId === "function" ? amsBaseDisplayId(item) : (item.id || ""));
    const histKind = kind === "sim" ? "sim" : (kind === "mobile" ? "mobile" : "asset");
    amsPushItemHistory(item, histKind, {
        date: exitDate,
        action: "Reassigned",
        empId: toEmp.empId || "",
        empName: getEmployeeFullName(toEmp),
        empDept: toEmp.department || toEmp.dept || "",
        assetIdFull: displayId,
        statusLabel: kind === "sim" ? "Issued" : "Assigned",
        accessories: accNote,
        remarks: note,
        note: note,
    });
    amsAppendLifecycleNote(item, note, "exit-give");
    item.exitNote = note;
    item.assignedTo = toEmp.amsId;
    item.assignedDate = exitDate;
    item.assignedToSubordinate = null;
    item.assignedSubText = null;
    if (kind === "sim") {
        item.status = "Issued";
    } else {
        item.assignedDepartment = null;
        item.assignedDeptText = null;
        item.usageNote = null;
        item.dept = toEmp.department || toEmp.dept || "";
        item.status = "Assigned";
        if (typeof amsComputeFullId === "function") item.id = amsComputeFullId(item);
    }
    return true;
}

function amsFindLiveHoldingForExitSnap(snap, kind) {
    if (!snap) return null;
    if (kind === "sim") {
        return AMS_DUMMY_SIM_CARDS.find(s => s.simId === snap.simId) || null;
    }
    const list = kind === "mobile" ? DUMMY_MOBILES : DUMMY_ASSETS;
    return list.find(a =>
        (snap.displayId && a.displayId && String(a.displayId) === String(snap.displayId))
        || (snap.id && (a.id === snap.id || a.displayId === snap.id))
        || (snap.assetId && (a.id === snap.assetId || a.displayId === snap.assetId))
    ) || null;
}

function amsEnrichExitSnapshotItem(snap, live, returnDate, exitNote) {
    if (!snap) return false;
    let changed = false;
    if ((!Array.isArray(snap.accessories) || !snap.accessories.length)
        && live && Array.isArray(live.accessories) && live.accessories.length) {
        snap.accessories = live.accessories.slice();
        changed = true;
    } else if (!Array.isArray(snap.accessories)) {
        snap.accessories = [];
        changed = true;
    }
    const liveRemarks = amsLiveRemarksOnly(snap.remarks);
    if (String(snap.remarks || "").trim() !== liveRemarks) {
        snap.remarks = liveRemarks;
        changed = true;
    }
    if (exitNote && !snap.exitNote) {
        snap.exitNote = exitNote;
        changed = true;
    }
    if (!Array.isArray(snap.lifecycleNotes)) {
        snap.lifecycleNotes = live && Array.isArray(live.lifecycleNotes) ? live.lifecycleNotes.slice() : [];
        changed = true;
    }
    if (!snap.returnDate) {
        snap.returnDate = returnDate;
        changed = true;
    }
    return changed;
}

/* One-time repair for employees already marked exited before auto-return landed.
   Returns leftover holdings still assigned directly to the exited employee.
   Does not touch items later assigned to someone else or already In Store. */
function amsRepairExitedEmployeeHoldings() {
    if (!Array.isArray(DUMMY_EMPLOYEES)) return false;
    let changed = false;
    DUMMY_EMPLOYEES.forEach(emp => {
        if (!emp || (emp.status !== "Exited" && emp.status !== "Inactive")) return;
        const amsId = emp.amsId;
        const returnDate = emp.exitDate || new Date().toISOString().slice(0, 10);
        const rec = typeof getExitRecord === "function" ? getExitRecord(amsId) : null;
        const returnNote = amsExitReturnRemark(emp, returnDate, (emp.exitReason || (rec && rec.exitReason) || ""));

        const process = (list, kind) => {
            (list || []).forEach(item => {
                if (!item || item.assignedTo !== amsId) return;
                if (kind === "mobile" && typeof amsUnlinkMobileSim === "function") {
                    amsUnlinkMobileSim(item, false);
                }
                if (kind === "sim") {
                    if (item.linkedMobileId && !item.personalMobile) {
                        const m = amsFindMobileByRef(item.linkedMobileId);
                        if (m && String(m.simMobileNo || "0") === String(item.mobileNumber || "")) m.simMobileNo = "0";
                    }
                    item.linkedMobileId = null;
                    item.personalMobile = false;
                }
                if (amsMarkHoldingReturnedOnExit(item, emp, returnDate, returnNote, kind)) changed = true;
            });
        };
        process(DUMMY_ASSETS, "asset");
        process(DUMMY_MOBILES, "mobile");
        process(AMS_DUMMY_SIM_CARDS, "sim");

        if (rec) {
            const liveIfStillTheirs = (snap, kind) => {
                const live = amsFindLiveHoldingForExitSnap(snap, kind);
                if (live && live.assignedTo && live.assignedTo !== amsId) return null;
                return live;
            };
            (rec.directAssetsHeld || []).forEach(snap => {
                if (amsEnrichExitSnapshotItem(snap, liveIfStillTheirs(snap, "asset"), returnDate, returnNote)) changed = true;
            });
            (rec.directMobilesHeld || []).forEach(snap => {
                if (amsEnrichExitSnapshotItem(snap, liveIfStillTheirs(snap, "mobile"), returnDate, returnNote)) changed = true;
            });
            (rec.directSimCardsHeld || []).forEach(snap => {
                if (amsEnrichExitSnapshotItem(snap, liveIfStillTheirs(snap, "sim"), returnDate, returnNote)) changed = true;
            });
        }
    });
    if (changed) {
        amsDbSaveAsync("employees");
        amsDbSaveAsync("assets");
        amsDbSaveAsync("mobiles");
        amsDbSaveAsync("simCards");
        amsDbSaveAsync("exitRecords");
    }
    return changed;
}

function amsIndexByAssigned(list) {
    const map = Object.create(null);
    (list || []).forEach(item => {
        const id = item && item.assignedTo;
        if (!id) return;
        (map[id] || (map[id] = [])).push(item);
    });
    return map;
}

function amsAssetsByAssigned() {
    if (!AMS_ASSETS_BY_TO) AMS_ASSETS_BY_TO = amsIndexByAssigned(DUMMY_ASSETS);
    return AMS_ASSETS_BY_TO;
}
function amsMobilesByAssigned() {
    if (!AMS_MOBILES_BY_TO) AMS_MOBILES_BY_TO = amsIndexByAssigned(DUMMY_MOBILES);
    return AMS_MOBILES_BY_TO;
}
function amsSimsByAssigned() {
    if (!AMS_SIMS_BY_TO) AMS_SIMS_BY_TO = amsIndexByAssigned(AMS_DUMMY_SIM_CARDS);
    return AMS_SIMS_BY_TO;
}

/* Returns the permanent exit record (snapshot) for an employee, if one exists */
function getExitRecord(amsId) {
    if (!AMS_EXIT_BY_AMS) {
        const map = Object.create(null);
        AMS_DUMMY_EXIT_RECORDS.forEach(r => {
            if (r && r.amsId) map[r.amsId] = r;
        });
        AMS_EXIT_BY_AMS = map;
    }
    return AMS_EXIT_BY_AMS[amsId] || null;
}

function getExitRecordsForEmployee(amsId) {
    return AMS_DUMMY_EXIT_RECORDS.filter(r => r && r.amsId === amsId);
}

/* Direct subordinates of an employee (via managerAmsId) */
function getSubordinates(amsId) {
    if (!AMS_SUBS_BY_MGR) {
        const map = Object.create(null);
        DUMMY_EMPLOYEES.forEach(e => {
            if (!e || e.status !== "Active" || !e.managerAmsId) return;
            (map[e.managerAmsId] || (map[e.managerAmsId] = [])).push(e);
        });
        AMS_SUBS_BY_MGR = map;
    }
    return (AMS_SUBS_BY_MGR[amsId] || []).slice();
}

/* Assets directly assigned to an employee */
function getEmployeeAssets(amsId) {
    return (amsAssetsByAssigned()[amsId] || []).slice();
}

/* Mobiles directly assigned to an employee (Mobile Master collection) */
function getEmployeeMobiles(amsId) {
    return (amsMobilesByAssigned()[amsId] || []).slice();
}

/* SIM cards currently assigned to an employee */
function getEmployeeSimCards(amsId) {
    return (amsSimsByAssigned()[amsId] || []).slice();
}

function amsSimPrintUsedIn(s) {
    if (!s) return "None";
    if (s.personalMobile) return "Personal Mobile";
    if (!s.linkedMobileId) return "None";
    const m = amsFindMobileByRef(s.linkedMobileId);
    return m && typeof amsPrintAssetId === "function" ? amsPrintAssetId(m) : s.linkedMobileId;
}

/* Assets PERSONALLY held by an employee's direct subordinates.
   Assets a subordinate is only the CUSTODIAN of - whose actual user is a deeper
   subordinate/free-text holder (amsAssetIsDeptOrSub) - are excluded. Those are
   already represented on that subordinate's own form, so including them here
   would make them cascade onto every manager further up the chain. */
function getSubordinateAssets(amsId) {
    const out = [];
    getSubordinates(amsId).forEach(s => {
        getEmployeeAssets(s.amsId).forEach(a => { if (!amsAssetIsDeptOrSub(a)) out.push(a); });
    });
    return out;
}

/* Mobiles PERSONALLY held by an employee's direct subordinates (see above). */
function getSubordinateMobiles(amsId) {
    const out = [];
    getSubordinates(amsId).forEach(s => {
        getEmployeeMobiles(s.amsId).forEach(a => { if (!amsAssetIsDeptOrSub(a)) out.push(a); });
    });
    return out;
}

/* SIM cards owned by an employee's direct subordinates */
function getSubordinateSimCards(amsId) {
    const out = [];
    getSubordinates(amsId).forEach(s => {
        getEmployeeSimCards(s.amsId).forEach(sim => { if (!amsAssetIsDeptOrSub(sim)) out.push(sim); });
    });
    return out;
}

/* Assets not assigned to anyone yet */
function getUnassignedAssets() {
    return DUMMY_ASSETS.filter(a => !a.assignedTo);
}

/* Assigns an asset to an employee */
function assignAsset(assetId, amsId) {
    const asset = DUMMY_ASSETS.find(a => a.id === assetId);
    if (!asset) return;
    const emp = typeof amsGetEmployeeByAmsId === "function" ? amsGetEmployeeByAmsId(amsId) : null;
    const today = new Date().toISOString().slice(0, 10);
    asset.assignedTo = amsId;
    asset.assignedDate = today;
    asset.status = "Assigned";
    if (emp) asset.dept = emp.dept || emp.department || "";
    amsPushItemHistory(asset, "asset", {
        date: today,
        action: "Assigned - New",
        empId: emp ? emp.empId : "",
        empName: emp ? emp.name : "",
        empDept: emp ? (emp.dept || emp.department || "") : "",
        assetIdFull: asset.id,
        statusLabel: "Assigned",
    });
    amsDbSaveAsync("assets");
}

/* Reassigns an asset from its current owner to another employee */
function reassignAsset(assetId, toAmsId) {
    assignAsset(assetId, toAmsId);
}

/* =============================================================================
   ASSET HOLDER HELPERS  (shared by Asset Master + print forms)
   An asset is always assigned to a Direct Employee (the custodian) and MAY
   additionally record the ACTUAL USER:
     - as a record from the User master (assignedToSubordinate) - a FORMAL
       sub-record of the same assignment. The asset is still directly issued to
       the employee, so the printed Asset Issue Form lists it under
       "Assets Issued".
     - as FREE TEXT typed into the Assign modal for a party NOT present in the
       User master (assignedSubText). Those assets are NOT directly issued to
       the employee - the real holder is an outsider - so the print routes them
       to the "Assets Currently Assigned to Subordinates (For Reference)"
       section instead of "Assets Issued".
   ===========================================================================*/

/* True when the asset is NOT personally held by the custodian: its actual user
   is a subordinate/team member - either a record from the User master
   (assignedToSubordinate) or free text typed into the Assign modal
   (assignedSubText, not in the User master). Such assets are counted under the
   employee's TEAM (not Owned) and are moved out of "Assets Issued" into the
   "For Reference" section of the printed Asset Issue Form. */
function amsAssetIsDeptOrSub(a) {
    return !!(a && (a.assignedToSubordinate || a.assignedSubText));
}

/* Human-readable label for the actual holder (subordinate/free-text user) of
   an asset. */
function amsAssetHolderLabel(a) {
    if (!a) return "";
    if (a.assignedToSubordinate) {
        const emp = amsGetEmployeeByAmsId(a.assignedToSubordinate);
        return emp ? `${emp.name} (${amsGetEmployeeDisplayId(emp)})` : a.assignedToSubordinate;
    }
    if (a.assignedSubText) return a.assignedSubText;
    return "";
}

/* Splits an employee's currently-held assets into (a) assets issued directly to
   them and (b) assets whose actual user is a subordinate/team member (User
   master record or free text). Only the latter feed the "For Reference" section
   of the printed Asset Issue Form; the former stay in "Assets Issued". */
function amsSplitDirectVsSubordinateAssets(assets) {
    const direct = [];
    const subordinate = [];
    (assets || []).forEach(a => {
        if (amsAssetIsDeptOrSub(a)) subordinate.push(a);
        else direct.push(a);
    });
    return { direct, subordinate };
}

/* Assets an employee PERSONALLY holds (Owned): directly assigned to them with
   no subordinate/team actual user recorded on the asset. */
function amsOwnedEmployeeAssets(amsId) {
    return getEmployeeAssets(amsId).filter(a => !amsAssetIsDeptOrSub(a));
}

/* Assets counted under the employee's TEAM: assets their direct subordinates
   hold, PLUS assets the employee is custodian of but whose actual user is a
   subordinate/team member (User master record or free-text holder). */
function amsTeamEmployeeAssets(amsId) {
    const team = getSubordinateAssets(amsId).slice();
    getEmployeeAssets(amsId).forEach(a => { if (amsAssetIsDeptOrSub(a)) team.push(a); });
    return team;
}

/* Owned / Team lists that include assigned Mobiles and SIM cards so Employee
   Master counters, distribution, and reports count every held device. */
function amsOwnedEmployeeHoldingsCount(amsId) {
    let n = 0;
    (amsAssetsByAssigned()[amsId] || []).forEach(a => { if (!amsAssetIsDeptOrSub(a)) n++; });
    (amsMobilesByAssigned()[amsId] || []).forEach(a => { if (!amsAssetIsDeptOrSub(a)) n++; });
    (amsSimsByAssigned()[amsId] || []).forEach(s => { if (!amsAssetIsDeptOrSub(s)) n++; });
    return n;
}

function amsTeamEmployeeHoldingsCount(amsId) {
    let n = 0;
    getSubordinates(amsId).forEach(s => {
        (amsAssetsByAssigned()[s.amsId] || []).forEach(a => { if (!amsAssetIsDeptOrSub(a)) n++; });
        (amsMobilesByAssigned()[s.amsId] || []).forEach(a => { if (!amsAssetIsDeptOrSub(a)) n++; });
        (amsSimsByAssigned()[s.amsId] || []).forEach(sim => { if (!amsAssetIsDeptOrSub(sim)) n++; });
    });
    (amsAssetsByAssigned()[amsId] || []).forEach(a => { if (amsAssetIsDeptOrSub(a)) n++; });
    (amsMobilesByAssigned()[amsId] || []).forEach(a => { if (amsAssetIsDeptOrSub(a)) n++; });
    (amsSimsByAssigned()[amsId] || []).forEach(s => { if (amsAssetIsDeptOrSub(s)) n++; });
    return n;
}

function amsOwnedEmployeeHoldings(amsId) {
    const assets = amsOwnedEmployeeAssets(amsId);
    const mobiles = getEmployeeMobiles(amsId).filter(a => !amsAssetIsDeptOrSub(a));
    const sims = getEmployeeSimCards(amsId).filter(s => !amsAssetIsDeptOrSub(s));
    return assets.concat(mobiles, sims);
}

function amsTeamEmployeeHoldings(amsId) {
    const team = amsTeamEmployeeAssets(amsId).slice();
    getSubordinateMobiles(amsId).forEach(a => team.push(a));
    getEmployeeMobiles(amsId).forEach(a => { if (amsAssetIsDeptOrSub(a)) team.push(a); });
    getSubordinateSimCards(amsId).forEach(s => team.push(s));
    getEmployeeSimCards(amsId).forEach(s => { if (amsAssetIsDeptOrSub(s)) team.push(s); });
    return team;
}

function amsHoldingDisplayId(item) {
    if (!item) return "";
    if (item.simId) return item.simId;
    return (typeof amsPrintAssetId === "function") ? amsPrintAssetId(item) : (item.id || item.assetId || "");
}

function amsHoldingMakeModel(item) {
    if (!item) return "";
    if (item.simId) return [item.operator, item.plan, item.mobileNumber].filter(Boolean).join(" / ");
    return (typeof amsAssetMakeModel === "function") ? amsAssetMakeModel(item) : (item.makeModel || "");
}

function amsHoldingTypeLabel(item) {
    if (!item) return "";
    if (item.simId) return "SIM Card";
    return item.type || "";
}

/* Printed "Assignment Type" label for an Asset Issue Form, based on the mix of
   assets shown on the form. */
function amsAssignmentTypeLabel(directCount, teamCount) {
    if (directCount > 0 && teamCount > 0) return "Both (Direct + Team Use)";
    if (teamCount > 0) return "Subordinate/Team Use";
    return "Direct (Personal Use)";
}

/* Builds the "Accessories / Items Included" section of a printed form.
   Uses only items issued DIRECTLY to the employee (assets, mobiles, SIMs).
   Lists only accessories ticked in Assign / Replace "Common / Supportive
   Accessories (optional)", not the full Accessory Master for those types.
   If none were selected, the section is omitted. */
function amsBuildPrintAccessoriesHtml(items) {
    const list = (items || []).filter(oa => oa);
    if (!list.length) return "";

    const issued = [];
    list.forEach(oa => {
        (Array.isArray(oa.accessories) ? oa.accessories : []).forEach(name => {
            const label = String(name || "").trim();
            if (label && !issued.includes(label)) issued.push(label);
        });
    });
    if (!issued.length) return "";

    const rows = issued.map(name =>
        `<label class="pf-check-block"><input type="checkbox" checked disabled> ${amsEsc(name)}</label>`);
    return `
        <div class="pf-section-bar">Accessories / Items Included</div>
        <div class="pf-checklist-grid">
            ${rows.join("")}
        </div>`;
}

function amsPrintDirectHoldingsForAccessories(amsId, extraAssets) {
    const assets = extraAssets || [];
    const mobiles = (typeof amsCollectPrintMobilesForEmp === "function")
        ? (amsCollectPrintMobilesForEmp(amsId).direct || [])
        : [];
    const sims = (typeof amsCollectPrintSimsForEmp === "function")
        ? (amsCollectPrintSimsForEmp(amsId).direct || [])
        : [];
    return assets.concat(mobiles, sims);
}

function amsPrintDirectHoldingsForRemarks(amsId, extraAssets) {
    const assets = extraAssets || [];
    const mobiles = (typeof amsCollectPrintMobilesForEmp === "function")
        ? (amsCollectPrintMobilesForEmp(amsId).direct || [])
        : [];
    const seen = new Set();
    const out = [];
    assets.concat(mobiles).forEach(item => {
        if (!item) return;
        const key = (typeof amsPrintAssetId === "function" ? amsPrintAssetId(item) : "")
            || item.amsAssetId || item.id || "";
        if (key && seen.has(key)) return;
        if (key) seen.add(key);
        out.push(item);
    });
    return out;
}

function amsAssetMakeModel(oa) {
    if (!oa) return "";
    if (oa.makeModel) return oa.makeModel;
    const base = [oa.make, oa.model].filter(Boolean).join(" ").trim();
    if (oa.modelNumber) return base ? `${base} [${oa.modelNumber}]` : String(oa.modelNumber);
    return base;
}

function amsCollectPrintMobilesForEmp(amsId) {
    const split = amsSplitDirectVsSubordinateAssets(getEmployeeMobiles(amsId));
    const subordinate = [];
    getSubordinates(amsId).forEach(sub => {
        /* Only mobiles the subordinate PERSONALLY holds - skip ones they are
           merely custodian of, so they do not cascade up the chain. */
        getEmployeeMobiles(sub.amsId).forEach(a => {
            if (amsAssetIsDeptOrSub(a)) return;
            subordinate.push({
                ...a,
                id: amsPrintAssetId(a),
                holder: getEmployeeFullName(sub),
                holderId: amsGetEmployeeDisplayId(sub),
                site: a.currentSite || a.site,
            });
        });
    });
    split.subordinate.forEach(oa => {
        const holderEmp = oa.assignedToSubordinate ? amsGetEmployeeByAmsId(oa.assignedToSubordinate) : null;
        subordinate.push({
            ...oa,
            id: amsPrintAssetId(oa),
            holder: holderEmp ? holderEmp.name : (oa.assignedSubText || amsAssetHolderLabel(oa)),
            holderId: holderEmp ? amsGetEmployeeDisplayId(holderEmp) : "",
            site: oa.currentSite || oa.site,
        });
    });
    return { direct: split.direct, subordinate };
}

function amsCollectPrintSimsForEmp(amsId) {
    const split = amsSplitDirectVsSubordinateAssets(getEmployeeSimCards(amsId));
    const subordinate = [];
    getSubordinates(amsId).forEach(sub => {
        getEmployeeSimCards(sub.amsId).forEach(s => {
            if (amsAssetIsDeptOrSub(s)) return;
            subordinate.push({
                ...s,
                holder: getEmployeeFullName(sub),
                holderId: amsGetEmployeeDisplayId(sub),
            });
        });
    });
    split.subordinate.forEach(s => {
        const holderEmp = s.assignedToSubordinate ? amsGetEmployeeByAmsId(s.assignedToSubordinate) : null;
        subordinate.push({
            ...s,
            holder: holderEmp ? holderEmp.name : (s.assignedSubText || amsAssetHolderLabel(s)),
            holderId: holderEmp ? amsGetEmployeeDisplayId(holderEmp) : "",
        });
    });
    return { direct: split.direct, subordinate };
}

function amsBuildPrintMobilesSectionHtml(directList, subList, opts) {
    const withCondition = !!(opts && opts.withCondition);
    const conditionRow = () => ["Good", "Needs Repair / Service", "Damaged"].map(o =>
        `<label class="pf-check-inline"><input type="checkbox" disabled> ${o}</label>`).join("");
    const typeLabel = m => {
        const mm = amsAssetMakeModel(m);
        return `${amsEsc(m.type || "-")}${mm ? ` (${amsEsc(mm)})` : ""}`;
    };
    const mobileNo = m => (m.simMobileNo && m.simMobileNo !== "0")
        ? (typeof amsFormatMobileSimNo === "function" ? amsFormatMobileSimNo(m.simMobileNo) : m.simMobileNo)
        : "-";
    let html = "";
    const mobileTitle = (opts && opts.returnedLabel) ? "Mobiles Returned" : "Mobiles Issued";
    if (directList && directList.length) {
        html += `
        <div class="pf-section-bar">${mobileTitle}</div>
        <table class="pf-asset-table">
            <thead>
                <tr>
                    <th style="width:30px;">#</th><th>Mobile ID</th><th>Type / Make / Model</th>
                    <th>IMEI No 1</th><th>IMEI No 2</th><th>Battery No</th><th>Charger No</th>
                    <th>Mobile No</th><th>Site</th><th>Date of Issue</th>${withCondition ? "<th>Physical Condition at Issue</th>" : ""}
                </tr>
            </thead>
            <tbody>
                ${directList.map((m, i) => `
                    <tr>
                        <td>${i + 1}</td>
                        <td class="mono">${amsEsc(amsPrintAssetId(m))}</td>
                        <td>${typeLabel(m)}</td>
                        <td class="mono pf-wrap">${amsEsc(m.imei1 || "-")}</td>
                        <td class="mono pf-wrap">${amsEsc(m.imei2 || "-")}</td>
                        <td class="mono pf-wrap">${amsEsc(m.batteryNo || "-")}</td>
                        <td class="mono">${amsEsc(m.chargerNo || "-")}</td>
                        <td class="mono">${amsEsc(mobileNo(m))}</td>
                        <td>${amsEsc(m.currentSite || m.site || "-")}</td>
                        <td>${typeof amsPrintItemIssueDate === "function" ? amsEsc(amsPrintItemIssueDate(m)) : "-"}</td>
                        ${withCondition ? `<td>${conditionRow()}</td>` : ""}
                    </tr>`).join("")}
            </tbody>
        </table>`;
    }
    if (subList && subList.length) {
        html += `
        <div class="pf-section-bar">Mobiles Currently Assigned to Subordinates (For Reference)</div>
        <table class="pf-asset-table">
            <thead>
                <tr>
                    <th style="width:30px;">#</th><th>Mobile ID</th><th>Type / Make / Model</th>
                    <th>IMEI No 1</th><th>Mobile No</th><th>Held By</th><th>Employee ID</th><th>Site</th><th>Date of Issue</th>
                </tr>
            </thead>
            <tbody>
                ${subList.map((m, i) => `
                    <tr>
                        <td>${i + 1}</td>
                        <td class="mono">${amsEsc(m.id || amsPrintAssetId(m))}</td>
                        <td>${typeLabel(m)}</td>
                        <td class="mono pf-wrap">${amsEsc(m.imei1 || "-")}</td>
                        <td class="mono">${amsEsc(mobileNo(m))}</td>
                        <td>${amsEsc(m.holder || m.subName || "-")}</td>
                        <td class="mono">${m.holderId || m.subEmpId ? amsEsc(m.holderId || m.subEmpId) : "-"}</td>
                        <td>${amsEsc(m.site || m.currentSite || "-")}</td>
                        <td>${typeof amsPrintItemIssueDate === "function" ? amsEsc(amsPrintItemIssueDate(m)) : "-"}</td>
                    </tr>`).join("")}
            </tbody>
        </table>`;
    }
    return html;
}

function amsBuildPrintSimCardsSectionHtml(directList, subList, opts) {
    const simTitle = (opts && opts.returnedLabel) ? "SIM Cards Returned" : "SIM Cards Issued";
    let html = "";
    if (directList && directList.length) {
        html += `
        <div class="pf-section-bar">${simTitle}</div>
        <table class="pf-asset-table">
            <thead>
                <tr>
                    <th style="width:30px;">#</th><th>SIM ID</th><th>Mobile Number</th>
                    <th>Operator</th><th>Plan</th><th>Site</th><th>Used In</th><th>Status</th><th>Date of Issue</th>
                </tr>
            </thead>
            <tbody>
                ${directList.map((s, i) => `
                    <tr>
                        <td>${i + 1}</td>
                        <td class="mono">${amsEsc(s.simId || "-")}</td>
                        <td class="mono">${amsEsc(s.mobileNumber || "-")}</td>
                        <td>${amsEsc(s.operator || "-")}</td>
                        <td>${amsEsc(s.plan || "-")}</td>
                        <td>${amsEsc(s.site || "-")}</td>
                        <td>${amsEsc(amsSimPrintUsedIn(s))}</td>
                        <td>${amsEsc(s.status || "-")}</td>
                        <td>${typeof amsPrintItemIssueDate === "function" ? amsEsc(amsPrintItemIssueDate(s)) : "-"}</td>
                    </tr>`).join("")}
            </tbody>
        </table>`;
    }
    if (subList && subList.length) {
        html += `
        <div class="pf-section-bar">SIM Cards Currently Assigned to Subordinates (For Reference)</div>
        <table class="pf-asset-table">
            <thead>
                <tr>
                    <th style="width:30px;">#</th><th>SIM ID</th><th>Mobile Number</th>
                    <th>Operator</th><th>Plan</th><th>Site</th><th>Held By</th><th>Employee ID</th><th>Date of Issue</th>
                </tr>
            </thead>
            <tbody>
                ${subList.map((s, i) => `
                    <tr>
                        <td>${i + 1}</td>
                        <td class="mono">${amsEsc(s.simId || "-")}</td>
                        <td class="mono">${amsEsc(s.mobileNumber || "-")}</td>
                        <td>${amsEsc(s.operator || "-")}</td>
                        <td>${amsEsc(s.plan || "-")}</td>
                        <td>${amsEsc(s.site || "-")}</td>
                        <td>${amsEsc(s.holder || s.subName || "-")}</td>
                        <td class="mono">${s.holderId || s.subEmpId ? amsEsc(s.holderId || s.subEmpId) : "-"}</td>
                        <td>${typeof amsPrintItemIssueDate === "function" ? amsEsc(amsPrintItemIssueDate(s)) : "-"}</td>
                    </tr>`).join("")}
            </tbody>
        </table>`;
    }
    return html;
}

function amsBuildPrintGivenHoldingsHtml(list, kind) {
    const rows = (list || []).filter(x => x && x.exitDisposition === "give");
    if (!rows.length) return "";
    const title = kind === "sim" ? "SIM Cards Given to Other Employee" : "Mobiles Given to Other Employee";
    const idOf = x => kind === "sim" ? (x.simId || "-") : (typeof amsPrintAssetId === "function" ? amsPrintAssetId(x) : (x.id || "-"));
    const typeOf = x => kind === "sim"
        ? [x.operator, x.plan].filter(Boolean).join(" / ") || "SIM Card"
        : ((x.type || "Mobile") + (x.makeModel ? " (" + x.makeModel + ")" : ""));
    return `
        <div class="pf-section-bar pf-bar-accent">${title}</div>
        <table class="pf-asset-table">
            <thead>
                <tr><th style="width:30px;">#</th><th>${kind === "sim" ? "SIM ID" : "Mobile ID"}</th><th>Type</th><th>Given To</th><th>Status</th></tr>
            </thead>
            <tbody>
                ${rows.map((x, i) => `
                    <tr>
                        <td>${i + 1}</td>
                        <td class="mono">${amsEsc(idOf(x))}</td>
                        <td>${amsEsc(typeOf(x))}</td>
                        <td>${amsEsc(x.givenToName || "-")}${x.givenToEmpId ? " (" + amsEsc(x.givenToEmpId) + ")" : ""}</td>
                        <td>${amsEsc(x.status || (kind === "sim" ? "Issued" : "Assigned"))}</td>
                    </tr>`).join("")}
            </tbody>
        </table>`;
}

function amsBuildPrintMobileSimHtml(amsId, opts) {
    const exitRecord = opts && opts.exitRecord;
    const includeDirect = !(opts && opts.includeDirect === false);
    const includeTeam = !(opts && opts.includeTeam === false);
    const mobiles = exitRecord
        ? { direct: exitRecord.directMobilesHeld || [], subordinate: exitRecord.subordinateMobilesHeld || [] }
        : amsCollectPrintMobilesForEmp(amsId);
    const sims = exitRecord
        ? { direct: exitRecord.directSimCardsHeld || [], subordinate: exitRecord.subordinateSimCardsHeld || [] }
        : amsCollectPrintSimsForEmp(amsId);
    const mobileGiven = includeDirect ? mobiles.direct.filter(m => m && m.exitDisposition === "give") : [];
    const simGiven = includeDirect ? sims.direct.filter(s => s && s.exitDisposition === "give") : [];
    const mobileDirect = includeDirect ? mobiles.direct.filter(m => !m || m.exitDisposition !== "give") : [];
    const mobileTeam = includeTeam ? mobiles.subordinate : [];
    const simDirect = includeDirect ? sims.direct.filter(s => !s || s.exitDisposition !== "give") : [];
    const simTeam = includeTeam ? sims.subordinate : [];
    return {
        html: amsBuildPrintMobilesSectionHtml(mobileDirect, mobileTeam, opts)
            + amsBuildPrintGivenHoldingsHtml(mobileGiven, "mobile")
            + amsBuildPrintSimCardsSectionHtml(simDirect, simTeam, opts)
            + amsBuildPrintGivenHoldingsHtml(simGiven, "sim"),
        mobileDirect: mobileDirect.length,
        mobileTeam: mobileTeam.length,
        simDirect: simDirect.length,
        simTeam: simTeam.length,
    };
}

/* =============================================================================
   10) ROLES & USERS  (roles, user accounts, page registry, role access defaults)
   ===========================================================================*/

const AMS_USER_ROLES = ["Standard User", "Viewer (Read-Only)", "Admin", "Super Root", "Supreme Root"];

const AMS_PAGE_REGISTRY = [
    { key: "dashboard",     label: "Dashboard" },
    { key: "employee",      label: "Employee Master" },
    { key: "asset",         label: "Asset Master" },
    { key: "mobile",        label: "Mobile Master" },
    { key: "reports",       label: "Report Master (page access)" },
    { key: "assetType",     label: "Asset Type Master" },
    { key: "assetMake",     label: "Asset Make Master" },
    { key: "assetCategory", label: "Asset Category Master" },
    { key: "site",          label: "Site Master" },
    { key: "consumable",    label: "Consumable Master" },
    { key: "spareParts",    label: "Spare Parts Master" },
    { key: "department",    label: "Department Master" },
    { key: "designation",   label: "Designation Master" },
    { key: "systemAdmin",   label: "System Administrator Master (hub)" },
    { key: "accessory",     label: "Accessory Master" },
    { key: "simCards",      label: "SIM Card Master" },
    { key: "vendors",       label: "Vendor Master" },
    { key: "assetDistribution", label: "Asset Distribution" },
    { key: "settings",      label: "Settings" },
    { key: "simOperator",   label: "SIM Operator Master" },
    { key: "simPlan",       label: "SIM Plan Master" },
    { key: "consumableCategory", label: "Consumable Category Master" },
    { key: "unitOfMeasure", label: "Unit of Measure Master" },
    { key: "sparePartCategory", label: "Spare Part Category Master" },
    { key: "vendorCategory", label: "Vendor Category Master" },
    { key: "printTerms",    label: "Print Terms Master" },
    { key: "labelPassPrint", label: "Label/Pass Print Master" },
    { key: "company",       label: "Company Master" },
    { key: "userMaster",    label: "User Master" },
    { key: "accessRights",  label: "Access Rights Control Master (Supreme Root only)" },
    { key: "roleAccess",    label: "Role Access Master (Supreme Root only)" },
    { key: "log",           label: "Log Report (Super Root and Supreme Root only)" },
    { key: "sqlBackup",     label: "SQL Database Backup (Super Root and Supreme Root only)" },
    { key: "report.assetLifecycle",     label: "Report: Asset Lifecycle" },
    { key: "report.assetIssue",         label: "Report: Asset Issue Form" },
    { key: "report.assetHandover",      label: "Report: Asset Handover Form" },
    { key: "report.consumableRestock",  label: "Report: Consumable Restock" },
    { key: "report.consumableUsed",     label: "Report: Consumable Used" },
    { key: "report.sparePartsRestock",  label: "Report: Spare Parts Restock" },
    { key: "report.sparePartsUsed",     label: "Report: Spare Parts Used" },
    { key: "report.assetDistribution",  label: "Report: Asset Distribution" },
    { key: "report.mobile",             label: "Report: Mobile Report" },
];
const AMS_DUMMY_USERS = [];


/* Role Access defaults - what a role can see when a user has no per-user override.
   Levels: "none" | "view" | "full" (legacy true/false still accepted).
   Supreme-Root-exclusive pages (accessRights, roleAccess, log) are enforced in code too.
   Matrix matches docs/AMS-Role-Access-Matrix.xlsx Recommended sheet. */
const AMS_ROLE_ACCESS_STORAGE_KEY = "ams_role_access_defaults";
const AMS_ACCESS_NONE = "none";
const AMS_ACCESS_VIEW = "view";
const AMS_ACCESS_FULL = "full";

const AMS_ROLE_ACCESS_RECOMMENDED = {
    dashboard:              { "Standard User": "full", "Viewer (Read-Only)": "view", "Admin": "full", "Super Root": "full", "Supreme Root": "full" },
    employee:               { "Standard User": "full", "Viewer (Read-Only)": "view", "Admin": "full", "Super Root": "full", "Supreme Root": "full" },
    asset:                  { "Standard User": "full", "Viewer (Read-Only)": "view", "Admin": "full", "Super Root": "full", "Supreme Root": "full" },
    mobile:                 { "Standard User": "full", "Viewer (Read-Only)": "view", "Admin": "full", "Super Root": "full", "Supreme Root": "full" },
    simCards:               { "Standard User": "full", "Viewer (Read-Only)": "view", "Admin": "full", "Super Root": "full", "Supreme Root": "full" },
    consumable:             { "Standard User": "full", "Viewer (Read-Only)": "view", "Admin": "full", "Super Root": "full", "Supreme Root": "full" },
    spareParts:             { "Standard User": "full", "Viewer (Read-Only)": "view", "Admin": "full", "Super Root": "full", "Supreme Root": "full" },
    accessory:              { "Standard User": "full", "Viewer (Read-Only)": "view", "Admin": "full", "Super Root": "full", "Supreme Root": "full" },
    assetDistribution:      { "Standard User": "full", "Viewer (Read-Only)": "view", "Admin": "full", "Super Root": "full", "Supreme Root": "full" },
    vendors:                { "Standard User": "full", "Viewer (Read-Only)": "view", "Admin": "full", "Super Root": "full", "Supreme Root": "full" },
    reports:                { "Standard User": "full", "Viewer (Read-Only)": "view", "Admin": "full", "Super Root": "full", "Supreme Root": "full" },
    settings:               { "Standard User": "full", "Viewer (Read-Only)": "full", "Admin": "full", "Super Root": "full", "Supreme Root": "full" },
    systemAdmin:            { "Standard User": "none", "Viewer (Read-Only)": "none", "Admin": "full", "Super Root": "full", "Supreme Root": "full" },
    userMaster:             { "Standard User": "none", "Viewer (Read-Only)": "none", "Admin": "full", "Super Root": "full", "Supreme Root": "full" },
    company:                { "Standard User": "none", "Viewer (Read-Only)": "none", "Admin": "none", "Super Root": "full", "Supreme Root": "full" },
    assetType:              { "Standard User": "none", "Viewer (Read-Only)": "none", "Admin": "full", "Super Root": "full", "Supreme Root": "full" },
    assetMake:              { "Standard User": "none", "Viewer (Read-Only)": "none", "Admin": "full", "Super Root": "full", "Supreme Root": "full" },
    assetCategory:          { "Standard User": "none", "Viewer (Read-Only)": "none", "Admin": "full", "Super Root": "full", "Supreme Root": "full" },
    site:                   { "Standard User": "none", "Viewer (Read-Only)": "none", "Admin": "full", "Super Root": "full", "Supreme Root": "full" },
    department:             { "Standard User": "none", "Viewer (Read-Only)": "none", "Admin": "full", "Super Root": "full", "Supreme Root": "full" },
    designation:            { "Standard User": "none", "Viewer (Read-Only)": "none", "Admin": "full", "Super Root": "full", "Supreme Root": "full" },
    simOperator:            { "Standard User": "none", "Viewer (Read-Only)": "none", "Admin": "full", "Super Root": "full", "Supreme Root": "full" },
    simPlan:                { "Standard User": "none", "Viewer (Read-Only)": "none", "Admin": "full", "Super Root": "full", "Supreme Root": "full" },
    consumableCategory:     { "Standard User": "none", "Viewer (Read-Only)": "none", "Admin": "full", "Super Root": "full", "Supreme Root": "full" },
    unitOfMeasure:          { "Standard User": "none", "Viewer (Read-Only)": "none", "Admin": "full", "Super Root": "full", "Supreme Root": "full" },
    sparePartCategory:      { "Standard User": "none", "Viewer (Read-Only)": "none", "Admin": "full", "Super Root": "full", "Supreme Root": "full" },
    vendorCategory:         { "Standard User": "none", "Viewer (Read-Only)": "none", "Admin": "full", "Super Root": "full", "Supreme Root": "full" },
    printTerms:             { "Standard User": "none", "Viewer (Read-Only)": "none", "Admin": "full", "Super Root": "full", "Supreme Root": "full" },
    labelPassPrint:         { "Standard User": "none", "Viewer (Read-Only)": "none", "Admin": "full", "Super Root": "full", "Supreme Root": "full" },
    accessRights:           { "Standard User": "none", "Viewer (Read-Only)": "none", "Admin": "none", "Super Root": "none", "Supreme Root": "full" },
    roleAccess:             { "Standard User": "none", "Viewer (Read-Only)": "none", "Admin": "none", "Super Root": "none", "Supreme Root": "full" },
    log:                    { "Standard User": "none", "Viewer (Read-Only)": "none", "Admin": "none", "Super Root": "full", "Supreme Root": "full" },
    sqlBackup:              { "Standard User": "none", "Viewer (Read-Only)": "none", "Admin": "none", "Super Root": "full", "Supreme Root": "full" },
    "report.assetLifecycle":    { "Standard User": "full", "Viewer (Read-Only)": "view", "Admin": "full", "Super Root": "full", "Supreme Root": "full" },
    "report.assetIssue":        { "Standard User": "full", "Viewer (Read-Only)": "view", "Admin": "full", "Super Root": "full", "Supreme Root": "full" },
    "report.assetHandover":     { "Standard User": "full", "Viewer (Read-Only)": "view", "Admin": "full", "Super Root": "full", "Supreme Root": "full" },
    "report.consumableRestock": { "Standard User": "full", "Viewer (Read-Only)": "view", "Admin": "full", "Super Root": "full", "Supreme Root": "full" },
    "report.consumableUsed":    { "Standard User": "full", "Viewer (Read-Only)": "view", "Admin": "full", "Super Root": "full", "Supreme Root": "full" },
    "report.sparePartsRestock": { "Standard User": "full", "Viewer (Read-Only)": "view", "Admin": "full", "Super Root": "full", "Supreme Root": "full" },
    "report.sparePartsUsed":    { "Standard User": "full", "Viewer (Read-Only)": "view", "Admin": "full", "Super Root": "full", "Supreme Root": "full" },
    "report.assetDistribution": { "Standard User": "full", "Viewer (Read-Only)": "view", "Admin": "full", "Super Root": "full", "Supreme Root": "full" },
    "report.mobile":            { "Standard User": "full", "Viewer (Read-Only)": "view", "Admin": "full", "Super Root": "full", "Supreme Root": "full" },
};

function amsNormalizeAccessLevel(value) {
    if (value === AMS_ACCESS_NONE || value === false || value === "false" || value === 0 || value === "0" || value === "N" || value === "NO") return AMS_ACCESS_NONE;
    if (value === AMS_ACCESS_VIEW || value === "VIEW" || value === "read") return AMS_ACCESS_VIEW;
    if (value === AMS_ACCESS_FULL || value === true || value === "true" || value === 1 || value === "1" || value === "Y" || value === "YES") return AMS_ACCESS_FULL;
    if (value == null || value === "") return AMS_ACCESS_NONE;
    return AMS_ACCESS_FULL;
}

function amsDefaultRoleAccessMap() {
    const map = {};
    AMS_USER_ROLES.forEach(role => { map[role] = {}; });
    AMS_PAGE_REGISTRY.forEach(p => {
        const rec = AMS_ROLE_ACCESS_RECOMMENDED[p.key] || {};
        AMS_USER_ROLES.forEach(role => {
            let level = rec[role] || AMS_ACCESS_NONE;
            if (p.key === "accessRights" || p.key === "roleAccess") {
                level = role === "Supreme Root" ? AMS_ACCESS_FULL : AMS_ACCESS_NONE;
            }
            if (p.key === "log") {
                level = (role === "Super Root" || role === "Supreme Root") ? AMS_ACCESS_FULL : AMS_ACCESS_NONE;
            }
            if (p.key === "sqlBackup") {
                level = (role === "Super Root" || role === "Supreme Root") ? AMS_ACCESS_FULL : AMS_ACCESS_NONE;
            }
            map[role][p.key] = level;
        });
    });
    return map;
}

function amsRoleAccessMapLooksLegacy(map) {
    if (!map || typeof map !== "object") return true;
    const roles = Object.keys(map);
    if (!roles.length) return true;
    for (let i = 0; i < roles.length; i++) {
        const pages = map[roles[i]];
        if (!pages || typeof pages !== "object") continue;
        const keys = Object.keys(pages);
        for (let j = 0; j < keys.length; j++) {
            const v = pages[keys[j]];
            if (v === true || v === false) return true;
        }
    }
    return false;
}

function amsMigrateRoleAccessDocument() {
    const current = AMS_ROLE_ACCESS_DEFAULTS;
    if (!amsRoleAccessMapLooksLegacy(current)) return;
    const next = amsDefaultRoleAccessMap();
    Object.keys(AMS_ROLE_ACCESS_DEFAULTS).forEach(k => delete AMS_ROLE_ACCESS_DEFAULTS[k]);
    Object.assign(AMS_ROLE_ACCESS_DEFAULTS, next);
    try { localStorage.setItem(AMS_ROLE_ACCESS_STORAGE_KEY, JSON.stringify(next)); } catch (e) { /* storage full */ }
    amsDbSaveDocAsync("roleAccess");
}

function amsFillMissingRoleAccessKeys(map) {
    const filled = map && typeof map === "object" ? map : {};
    const defaults = amsDefaultRoleAccessMap();
    AMS_USER_ROLES.forEach(role => {
        if (!filled[role] || typeof filled[role] !== "object") filled[role] = {};
        AMS_PAGE_REGISTRY.forEach(p => {
            if (filled[role][p.key] === undefined) {
                filled[role][p.key] = (defaults[role] && defaults[role][p.key]) || AMS_ACCESS_NONE;
            }
        });
    });
    return filled;
}

function amsGetRoleAccessDefaults() {
    let map = null;
    if (AMS_ROLE_ACCESS_DEFAULTS && Object.keys(AMS_ROLE_ACCESS_DEFAULTS).length) map = AMS_ROLE_ACCESS_DEFAULTS;
    if (!map) {
        try {
            const raw = localStorage.getItem(AMS_ROLE_ACCESS_STORAGE_KEY);
            if (raw) map = JSON.parse(raw);
        } catch (e) { /* corrupt storage - fall back to defaults */ }
    }
    if (!map) map = amsDefaultRoleAccessMap();
    return amsFillMissingRoleAccessKeys(map);
}

function amsAccessLevelForUserPage(user, registryKey) {
    if (!registryKey) return AMS_ACCESS_FULL;
    const role = (user && user.role) || ((typeof amsGetViewingAsRole === "function") ? amsGetViewingAsRole() : "Standard User");
    if (registryKey === "accessRights" || registryKey === "roleAccess") {
        if (role !== "Supreme Root") return AMS_ACCESS_NONE;
    }
    if (registryKey === "sqlBackup") {
        return (role === "Super Root" || role === "Supreme Root") ? AMS_ACCESS_FULL : AMS_ACCESS_NONE;
    }
    if (registryKey === "log") {
        if (role !== "Supreme Root" && role !== "Super Root") return AMS_ACCESS_NONE;
    }
    if (user && user.allowedPages !== null && user.allowedPages !== undefined) {
        if (Array.isArray(user.allowedPages)) {
            return user.allowedPages.indexOf(registryKey) !== -1 ? AMS_ACCESS_FULL : AMS_ACCESS_NONE;
        }
        if (typeof user.allowedPages === "object") {
            return amsNormalizeAccessLevel(user.allowedPages[registryKey]);
        }
    }
    const roleMap = amsGetRoleAccessDefaults()[role] || {};
    return amsNormalizeAccessLevel(roleMap[registryKey]);
}
function amsSaveRoleAccessDefaults(map) {
    Object.assign(AMS_ROLE_ACCESS_DEFAULTS, map);
    try { localStorage.setItem(AMS_ROLE_ACCESS_STORAGE_KEY, JSON.stringify(map)); } catch (e) { /* storage full */ }
    amsDbSaveDocAsync("roleAccess");
}

/* Nav / hub page id -> Access Rights registry key. Pages with no mapping stay visible. */
const AMS_NAV_TO_REGISTRY = {
    dashboard: "dashboard",
    employees: "employee",
    assets: "asset",
    mobiles: "mobile",
    "asset-distribution": "assetDistribution",
    consumables: "consumable",
    "spare-parts": "spareParts",
    accessories: "accessory",
    "sim-cards": "simCards",
    vendors: "vendors",
    reports: "reports",
    "system-admin": "systemAdmin",
    settings: "settings",
    "user-master": "userMaster",
    company: "company",
    "access-rights": "accessRights",
    "role-access": "roleAccess",
    log: "log",
    "sql-backup": "sqlBackup",
    "master-asset-type": "assetType",
    "master-asset-make": "assetMake",
    "master-asset-category": "assetCategory",
    "master-site": "site",
    "master-department": "department",
    "master-designation": "designation",
    "master-sim-operator": "simOperator",
    "master-sim-plan": "simPlan",
    "master-consumable-category": "consumableCategory",
    "master-unit-of-measure": "unitOfMeasure",
    "master-spare-part-category": "sparePartCategory",
    "master-vendor-category": "vendorCategory",
    "master-print-terms": "printTerms",
    "label-pass-print": "labelPassPrint",
};

function amsGetCurrentUserRecord() {
    const sess = (typeof amsGetSession === "function") ? amsGetSession() : null;
    if (!sess || !sess.username) return null;
    return AMS_DUMMY_USERS.find(u => u.username === sess.username) || null;
}

function amsEnsureSessionUserProfile() {
    const sess = (typeof amsGetSession === "function") ? amsGetSession() : null;
    if (!sess || !sess.username) return;
    if (AMS_DUMMY_USERS.some(u => u.username === sess.username)) return;
    AMS_DUMMY_USERS.push({
        username: sess.username,
        role: sess.role || "Standard User",
        displayName: sess.displayName || sess.name || sess.username,
        linkedEmployee: sess.linkedEmployee || "",
        email: sess.email || "",
        site: sess.site || "",
        remarks: "",
        active: true,
        allowedPages: null,
    });
}

async function amsFetchLoginUsers() {
    try {
        const list = await amsApiGet("/api/auth/users");
        return Array.isArray(list) ? list : [];
    } catch (e) {
        /* Standard User cannot list accounts - session stub is enough */
        return null;
    }
}

function amsMergeLoginUsers(list) {
    if (!Array.isArray(list)) return;
    list.forEach(u => {
        if (!u || !u.username) return;
        const existing = AMS_DUMMY_USERS.find(x => x.username === u.username);
        if (existing) {
            if (u.role) existing.role = u.role;
            if (u.displayName && !existing.displayName) existing.displayName = u.displayName;
            if (u.email && !existing.email) existing.email = u.email;
            if (u.linkedEmployee && !existing.linkedEmployee) existing.linkedEmployee = u.linkedEmployee;
            if (u.site !== undefined && u.site !== null) existing.site = u.site;
            if (existing.active === undefined) existing.active = u.active !== false;
        } else {
            AMS_DUMMY_USERS.push({
                username: u.username,
                role: u.role || "Standard User",
                displayName: u.displayName || u.username,
                linkedEmployee: u.linkedEmployee || "",
                email: u.email || "",
                site: u.site || "",
                remarks: u.remarks || "",
                active: u.active !== false,
                allowedPages: null,
            });
        }
    });
}

async function amsMergeLoginUsersIntoProfiles() {
    amsEnsureSessionUserProfile();
    const list = await amsFetchLoginUsers();
    if (list) amsMergeLoginUsers(list);
}

function amsResolveAllowedPages(user) {
    if (!user) return AMS_PAGE_REGISTRY.map(p => p.key);
    return AMS_PAGE_REGISTRY.filter(p => amsAccessLevelForUserPage(user, p.key) !== AMS_ACCESS_NONE).map(p => p.key);
}

function amsUserCanAccessPage(registryKey) {
    if (!registryKey) return true;
    const role = (typeof amsGetViewingAsRole === "function") ? amsGetViewingAsRole() : "Standard User";
    const user = amsGetCurrentUserRecord() || { username: "", role: role, allowedPages: null };
    return amsAccessLevelForUserPage(user, registryKey) !== AMS_ACCESS_NONE;
}

function amsUserCanAccessNavPage(pageId) {
    const key = AMS_NAV_TO_REGISTRY[pageId];
    if (!key) return true;
    return amsUserCanAccessPage(key);
}

function amsCurrentPageRegistryKey() {
    if (typeof AMS_NAV_TO_REGISTRY !== "object") return "";
    const path = (window.location.pathname || "").replace(/\\/g, "/");
    const file = path.split("/").pop() || "";
    if (file === "" || file === "index.html") return "dashboard";
    const pageId = file.replace(/\.html$/, "");
    if (pageId === "masters") {
        const type = new URLSearchParams(window.location.search).get("type") || "";
        return AMS_NAV_TO_REGISTRY["master-" + type] || "";
    }
    return AMS_NAV_TO_REGISTRY[pageId] || "";
}

function amsUserCanWriteCurrentPage() {
    const key = amsCurrentPageRegistryKey();
    if (!key) return true;
    const role = (typeof amsGetViewingAsRole === "function") ? amsGetViewingAsRole() : "Standard User";
    const user = amsGetCurrentUserRecord() || { username: "", role: role, allowedPages: null };
    return amsAccessLevelForUserPage(user, key) === AMS_ACCESS_FULL;
}

function amsGuardViewOnlyWrite() {
    if (amsUserCanWriteCurrentPage()) return false;
    if (typeof amsToast === "function") amsToast("View only - you cannot change records on this page.", "warning");
    return true;
}

function amsApplyViewOnlyChrome() {
    if (typeof amsUserCanWriteCurrentPage !== "function") return;
    if (amsUserCanWriteCurrentPage()) return;
    document.body.classList.add("ams-view-only");
    const heading = document.querySelector(".page-heading");
    if (heading && !document.getElementById("amsViewOnlyBanner")) {
        const banner = document.createElement("p");
        banner.id = "amsViewOnlyBanner";
        banner.className = "form-hint";
        banner.textContent = "View only - you can open records on this page but cannot save, import, or delete.";
        heading.appendChild(banner);
    }
}

/* =============================================================================
   11) COMPANY  (single record used to fill print-form letterheads)
   ===========================================================================*/

const AMS_DUMMY_COMPANY_DETAILS = {};

/* Legacy browser cache. SQL (ams_company) is the source of truth so every
   workstation sees the same letterhead. */
const AMS_COMPANY_STORAGE_KEY = "ams_company_details";

function amsCompanyHasContent(details) {
    if (!details || typeof details !== "object") return false;
    return !!(details.companyName || details.address || details.slogan
        || details.logoDataUrl || details.bannerDataUrl
        || details.hrAdminContact || details.headTitle || details.headContact);
}

function amsGetCompanyDetails() {
    return AMS_DUMMY_COMPANY_DETAILS;
}

function amsSaveCompanyDetails(details) {
    Object.assign(AMS_DUMMY_COMPANY_DETAILS, details || {});
    return amsDbSaveDoc("company");
}

async function amsMigrateCompanyFromLocal() {
    try {
        const raw = localStorage.getItem(AMS_COMPANY_STORAGE_KEY);
        if (!raw) return;
        const local = JSON.parse(raw);
        if (amsCompanyHasContent(local) && !amsCompanyHasContent(AMS_DUMMY_COMPANY_DETAILS)) {
            Object.assign(AMS_DUMMY_COMPANY_DETAILS, local);
            try { await amsDbSaveDoc("company"); }
            catch (e) { return; }
            if (amsWritesBlocked()) return;
        }
        localStorage.removeItem(AMS_COMPANY_STORAGE_KEY);
    } catch (e) { /* ignore corrupt local cache */ }
}

/* =============================================================================
   11.5) PORTAL PREFERENCES  (Settings page - SQL document portalPrefs;
         localStorage is a one-time migrate + per-browser cache until SQL loads)
   ===========================================================================*/

const AMS_PORTAL_NAME_STORAGE_KEY = "ams_portal_name";
const AMS_FONT_SIZE_STORAGE_KEY   = "ams_font_size";
const AMS_PAGE_SIZE_STORAGE_KEY   = "ams_page_size";
const AMS_TOAST_STORAGE_KEY       = "ams_toast_enabled";

const AMS_FONT_SIZE_OPTIONS = ["sm", "md", "lg"];   /* sm=14, md=16 (default), lg=18 */
const AMS_PORTAL_PREFS_DEFAULTS = {
    portalName: "Asset Manager",
    fontSize: "md",
    pageSize: 20,
    toastEnabled: true,
};

function amsPersistPortalPrefs() {
    amsDbSaveDocAsync("portalPrefs");
}

/* Save several portal preference fields in ONE SQL write so concurrent
   fire-and-forget saves cannot overwrite each other. */
function amsSavePortalPrefs(patch) {
    Object.assign(AMS_PORTAL_PREFS, patch || {});
    amsPersistPortalPrefs();
    if (AMS_IDLE_WIRED && typeof amsIdleReschedule === "function") amsIdleReschedule();
}

function amsGetPortalName() {
    const fromDb = (AMS_PORTAL_PREFS && AMS_PORTAL_PREFS.portalName) ? String(AMS_PORTAL_PREFS.portalName).trim() : "";
    if (fromDb) return fromDb;
    try { return localStorage.getItem(AMS_PORTAL_NAME_STORAGE_KEY) || AMS_PORTAL_PREFS_DEFAULTS.portalName; }
    catch (e) { return AMS_PORTAL_PREFS_DEFAULTS.portalName; }
}
function amsSavePortalName(name) {
    const next = (name || "").trim() || AMS_PORTAL_PREFS_DEFAULTS.portalName;
    AMS_PORTAL_PREFS.portalName = next;
    try { localStorage.setItem(AMS_PORTAL_NAME_STORAGE_KEY, next); } catch (e) { /* storage full */ }
    amsPersistPortalPrefs();
}

function amsGetFontSize() {
    const fromDb = AMS_PORTAL_PREFS && AMS_PORTAL_PREFS.fontSize;
    if (AMS_FONT_SIZE_OPTIONS.indexOf(fromDb) > -1) return fromDb;
    try {
        const v = localStorage.getItem(AMS_FONT_SIZE_STORAGE_KEY);
        return AMS_FONT_SIZE_OPTIONS.indexOf(v) > -1 ? v : AMS_PORTAL_PREFS_DEFAULTS.fontSize;
    } catch (e) { return AMS_PORTAL_PREFS_DEFAULTS.fontSize; }
}
function amsSaveFontSize(size) {
    const next = AMS_FONT_SIZE_OPTIONS.indexOf(size) > -1 ? size : AMS_PORTAL_PREFS_DEFAULTS.fontSize;
    AMS_PORTAL_PREFS.fontSize = next;
    try { localStorage.setItem(AMS_FONT_SIZE_STORAGE_KEY, next); } catch (e) { /* storage full */ }
    amsPersistPortalPrefs();
}

function amsGetDefaultPageSize() {
    const fromDb = AMS_PORTAL_PREFS && AMS_PORTAL_PREFS.pageSize;
    const nDb = parseInt(fromDb, 10);
    if ([10, 20, 50, 100].indexOf(nDb) > -1) return nDb;
    try {
        const n = parseInt(localStorage.getItem(AMS_PAGE_SIZE_STORAGE_KEY), 10);
        return [10, 20, 50, 100].indexOf(n) > -1 ? n : AMS_PORTAL_PREFS_DEFAULTS.pageSize;
    } catch (e) { return AMS_PORTAL_PREFS_DEFAULTS.pageSize; }
}
function amsSaveDefaultPageSize(n) {
    const next = [10, 20, 50, 100].indexOf(n) > -1 ? n : AMS_PORTAL_PREFS_DEFAULTS.pageSize;
    AMS_PORTAL_PREFS.pageSize = next;
    try { localStorage.setItem(AMS_PAGE_SIZE_STORAGE_KEY, String(next)); } catch (e) { /* storage full */ }
    amsPersistPortalPrefs();
}

function amsGetToastEnabled() {
    if (AMS_PORTAL_PREFS && typeof AMS_PORTAL_PREFS.toastEnabled === "boolean") return AMS_PORTAL_PREFS.toastEnabled;
    try { return localStorage.getItem(AMS_TOAST_STORAGE_KEY) !== "false"; }
    catch (e) { return AMS_PORTAL_PREFS_DEFAULTS.toastEnabled; }
}
function amsSaveToastEnabled(enabled) {
    AMS_PORTAL_PREFS.toastEnabled = !!enabled;
    try { localStorage.setItem(AMS_TOAST_STORAGE_KEY, enabled ? "true" : "false"); } catch (e) { /* storage full */ }
    amsPersistPortalPrefs();
}

function amsApplyPortalPrefs() {
    if (document.documentElement) document.documentElement.setAttribute("data-font-size", amsGetFontSize());
    if (AMS_IDLE_WIRED && typeof amsIdleReschedule === "function") amsIdleReschedule();
}

/* ---- Admin global idle auto-logout (5-10 minutes, no warning) --------------
   The timeout lives in the SQL portalPrefs document so one Super Root /
   Supreme Root choice applies to every user and browser. Values are clamped
   to 5..10 minutes; missing/invalid values fall back to 10 minutes. */
const AMS_IDLE_TIMEOUT_DEFAULT_MIN = 10;
const AMS_IDLE_TIMEOUT_MIN_MIN = 5;
const AMS_IDLE_TIMEOUT_MAX_MIN = 10;

function amsClampIdleTimeoutMinutes(value) {
    const n = parseInt(value, 10);
    if (!isFinite(n)) return AMS_IDLE_TIMEOUT_DEFAULT_MIN;
    return Math.min(AMS_IDLE_TIMEOUT_MAX_MIN, Math.max(AMS_IDLE_TIMEOUT_MIN_MIN, n));
}

function amsGetIdleTimeoutMinutes() {
    const raw = AMS_PORTAL_PREFS && AMS_PORTAL_PREFS.idleTimeoutMinutes;
    if (raw === null || raw === undefined || raw === "") return AMS_IDLE_TIMEOUT_DEFAULT_MIN;
    return amsClampIdleTimeoutMinutes(raw);
}

function amsSaveIdleTimeoutMinutes(value) {
    const next = amsClampIdleTimeoutMinutes(value);
    AMS_PORTAL_PREFS.idleTimeoutMinutes = next;
    amsPersistPortalPrefs();
    return next;
}

function amsIsRootRole() {
    const role = (typeof amsGetViewingAsRole === "function") ? amsGetViewingAsRole() : "";
    return role === "Super Root" || role === "Supreme Root";
}

/* ---- idle watcher ----------------------------------------------------------
   Any mouse / key / scroll / touch / input activity resets the countdown.
   When the countdown reaches zero the session is logged out (amsLogout), with
   no warning dialog. Timers are re-evaluated against the current admin value
   so a reduced timeout takes effect without a reload. The last-activity stamp
   is shared across tabs via localStorage so working in one tab keeps the
   session alive in the others. */
const AMS_IDLE_EVENTS = ["mousemove", "mousedown", "keydown", "wheel", "scroll", "touchstart", "click", "input"];
const AMS_IDLE_ACTIVITY_THROTTLE_MS = 1000;
const AMS_IDLE_ACTIVITY_KEY = "ams_idle_last_activity";
let AMS_IDLE_TIMER = null;
let AMS_IDLE_WIRED = false;
let AMS_IDLE_LAST_ACTIVITY = 0;
let AMS_IDLE_LAST_RESET = 0;

function amsIdleTimeoutMs() {
    return amsGetIdleTimeoutMinutes() * 60 * 1000;
}

function amsIdleReadSharedActivity() {
    try {
        const n = parseInt(localStorage.getItem(AMS_IDLE_ACTIVITY_KEY), 10);
        return isFinite(n) && n > 0 ? n : 0;
    } catch (e) { return 0; }
}

function amsIdleWriteSharedActivity(ts) {
    try { localStorage.setItem(AMS_IDLE_ACTIVITY_KEY, String(ts)); } catch (e) { /* storage unavailable */ }
}

function amsIdleClearTimer() {
    if (AMS_IDLE_TIMER) { clearTimeout(AMS_IDLE_TIMER); AMS_IDLE_TIMER = null; }
}

function amsIdleSchedule() {
    amsIdleClearTimer();
    const sess = (typeof amsGetSession === "function") ? amsGetSession() : null;
    if (!sess || !sess.token) return;
    const remaining = amsIdleTimeoutMs() - (Date.now() - AMS_IDLE_LAST_ACTIVITY);
    AMS_IDLE_TIMER = setTimeout(amsIdleCheck, Math.max(0, remaining));
}

function amsIdleReschedule() {
    amsIdleSchedule();
}

function amsIdleCheck() {
    AMS_IDLE_TIMER = null;
    const sess = (typeof amsGetSession === "function") ? amsGetSession() : null;
    if (!sess || !sess.token) return;
    const shared = amsIdleReadSharedActivity();
    if (shared > AMS_IDLE_LAST_ACTIVITY) AMS_IDLE_LAST_ACTIVITY = shared;
    const remaining = amsIdleTimeoutMs() - (Date.now() - AMS_IDLE_LAST_ACTIVITY);
    if (remaining > 0) {
        AMS_IDLE_TIMER = setTimeout(amsIdleCheck, remaining);
        return;
    }
    if (typeof amsLogout === "function") amsLogout();
}

function amsIdleActivity() {
    const now = Date.now();
    if (now - AMS_IDLE_LAST_RESET < AMS_IDLE_ACTIVITY_THROTTLE_MS) return;
    AMS_IDLE_LAST_RESET = now;
    AMS_IDLE_LAST_ACTIVITY = now;
    amsIdleWriteSharedActivity(now);
    amsIdleSchedule();
}

function amsIdleOnStorage(e) {
    if (!e || e.key !== AMS_IDLE_ACTIVITY_KEY) return;
    const n = parseInt(e.newValue, 10);
    if (!isFinite(n) || n <= AMS_IDLE_LAST_ACTIVITY) return;
    AMS_IDLE_LAST_ACTIVITY = n;
    amsIdleSchedule();
}

function amsIdleOnVisibility() {
    if (document.hidden) return;
    amsIdleCheck();
}

function amsStartIdleLogout() {
    if (AMS_IDLE_WIRED) { amsIdleActivity(); return; }
    AMS_IDLE_WIRED = true;
    AMS_IDLE_LAST_ACTIVITY = Date.now();
    AMS_IDLE_LAST_RESET = AMS_IDLE_LAST_ACTIVITY;
    amsIdleWriteSharedActivity(AMS_IDLE_LAST_ACTIVITY);
    AMS_IDLE_EVENTS.forEach(function (ev) {
        window.addEventListener(ev, amsIdleActivity, { passive: true, capture: true });
    });
    window.addEventListener("storage", amsIdleOnStorage);
    document.addEventListener("visibilitychange", amsIdleOnVisibility);
    amsIdleSchedule();
}

function amsPortalPrefsLookDefault() {
    const p = AMS_PORTAL_PREFS || {};
    const name = String(p.portalName || AMS_PORTAL_PREFS_DEFAULTS.portalName);
    const font = p.fontSize || AMS_PORTAL_PREFS_DEFAULTS.fontSize;
    const page = p.pageSize != null ? Number(p.pageSize) : AMS_PORTAL_PREFS_DEFAULTS.pageSize;
    const toast = typeof p.toastEnabled === "boolean" ? p.toastEnabled : AMS_PORTAL_PREFS_DEFAULTS.toastEnabled;
    return name === AMS_PORTAL_PREFS_DEFAULTS.portalName
        && font === AMS_PORTAL_PREFS_DEFAULTS.fontSize
        && page === AMS_PORTAL_PREFS_DEFAULTS.pageSize
        && toast === AMS_PORTAL_PREFS_DEFAULTS.toastEnabled;
}

async function amsMigratePortalPrefsFromLocal() {
    try {
        const localName = localStorage.getItem(AMS_PORTAL_NAME_STORAGE_KEY);
        const localFont = localStorage.getItem(AMS_FONT_SIZE_STORAGE_KEY);
        const localPage = localStorage.getItem(AMS_PAGE_SIZE_STORAGE_KEY);
        const localToast = localStorage.getItem(AMS_TOAST_STORAGE_KEY);
        const localDiffers = (localName && localName !== AMS_PORTAL_PREFS_DEFAULTS.portalName)
            || (AMS_FONT_SIZE_OPTIONS.indexOf(localFont) > -1 && localFont !== AMS_PORTAL_PREFS_DEFAULTS.fontSize)
            || ([10, 50, 100].indexOf(parseInt(localPage, 10)) > -1)
            || localToast === "false";
        const dbEmpty = !AMS_PORTAL_PREFS || !Object.keys(AMS_PORTAL_PREFS).length;
        if (localDiffers && (dbEmpty || amsPortalPrefsLookDefault())) {
            if (localName) AMS_PORTAL_PREFS.portalName = localName;
            if (AMS_FONT_SIZE_OPTIONS.indexOf(localFont) > -1) AMS_PORTAL_PREFS.fontSize = localFont;
            const n = parseInt(localPage, 10);
            if ([10, 20, 50, 100].indexOf(n) > -1) AMS_PORTAL_PREFS.pageSize = n;
            if (localToast === "true" || localToast === "false") AMS_PORTAL_PREFS.toastEnabled = localToast === "true";
            try { await amsDbSaveDoc("portalPrefs"); }
            catch (e) { return; }
            if (amsWritesBlocked()) return;
        }
        if (AMS_PORTAL_PREFS && AMS_PORTAL_PREFS.portalName) {
            try { localStorage.setItem(AMS_PORTAL_NAME_STORAGE_KEY, AMS_PORTAL_PREFS.portalName); } catch (e) { /* ignore */ }
        }
        if (AMS_PORTAL_PREFS && AMS_PORTAL_PREFS.fontSize) {
            try { localStorage.setItem(AMS_FONT_SIZE_STORAGE_KEY, AMS_PORTAL_PREFS.fontSize); } catch (e) { /* ignore */ }
        }
        if (AMS_PORTAL_PREFS && AMS_PORTAL_PREFS.pageSize != null) {
            try { localStorage.setItem(AMS_PAGE_SIZE_STORAGE_KEY, String(AMS_PORTAL_PREFS.pageSize)); } catch (e) { /* ignore */ }
        }
        if (AMS_PORTAL_PREFS && typeof AMS_PORTAL_PREFS.toastEnabled === "boolean") {
            try { localStorage.setItem(AMS_TOAST_STORAGE_KEY, AMS_PORTAL_PREFS.toastEnabled ? "true" : "false"); } catch (e) { /* ignore */ }
        }
        amsApplyPortalPrefs();
    } catch (e) { /* ignore corrupt local cache */ }
}

/* =============================================================================
   11.6) REPORT HEADER APPEARANCE  (Reports page - what the company letterhead
         shows when printing any report/form, e.g. rectangular banner image,
         logo, company name, slogan, address). localStorage-backed so the choice
         applies to every print across the portal.
   ===========================================================================*/

const AMS_REPORT_HEADER_STORAGE_KEY = "ams_report_header_prefs";

const AMS_REPORT_HEADER_DEFAULTS = {
    style: "classic",      /* "classic" (logo + name block) | "banner" (rectangular image on top) */
    showLogo: true,
    showName: true,
    showSlogan: true,
    showAddress: false,
};

function amsGetReportHeaderPrefs() {
    const prefs = Object.assign({}, AMS_REPORT_HEADER_DEFAULTS, AMS_REPORT_HEADER_PREFS);
    prefs.showAddress = false;
    return prefs;
}

function amsSaveReportHeaderPrefs(prefs) {
    Object.assign(AMS_REPORT_HEADER_PREFS, prefs || {});
    return amsDbSaveDoc("reportPrefs");
}

async function amsMigrateReportPrefsFromLocal() {
    try {
        const raw = localStorage.getItem(AMS_REPORT_HEADER_STORAGE_KEY);
        if (!raw) return;
        const local = JSON.parse(raw);
        if (local && typeof local === "object" && !Object.keys(AMS_REPORT_HEADER_PREFS).length) {
            Object.assign(AMS_REPORT_HEADER_PREFS, local);
            try { await amsDbSaveDoc("reportPrefs"); }
            catch (e) { return; }
            if (amsWritesBlocked()) return;
        }
        localStorage.removeItem(AMS_REPORT_HEADER_STORAGE_KEY);
    } catch (e) { /* ignore corrupt local cache */ }
}

/* =============================================================================
   12) EXIT RECORDS  (snapshot of employee exits, for printable Handover Forms)
   ===========================================================================*/

/* Exit snapshots persist in dbo.ams_exit_records (exitRecords collection). */
const AMS_DUMMY_EXIT_RECORDS = [];


function amsGenerateExitId() {
    /* max+1 (not count+1): a count-based sequence reuses IDs after a delete,
       colliding on the server's natural key (record_key) and failing the save. */
    let maxSeq = 0;
    AMS_DUMMY_EXIT_RECORDS.forEach(r => {
        const m = String(r.exitId || "").match(/^EXIT-(\d+)$/);
        if (m) maxSeq = Math.max(maxSeq, parseInt(m[1], 10));
    });
    return `EXIT-${String(maxSeq + 1).padStart(6, "0")}`;
}

const AMS_EXIT_FACILITIES_CHECKLIST = [
    "Email Login",
    "ERP Login",
    "Access Card / Biometric",
    "VPN Access",
];

/* =============================================================================
   13) STATUS COLORS  (maps a status string to a badge CSS class)
   ===========================================================================*/

const STATUS_BADGE_CLASS = {
    "Operational":       "badge-green",
    "Under Maintenance": "badge-amber",
    "Out of Service":    "badge-red",
    "In Stock":          "badge-green",
    "Out of Stock":      "badge-red",
    "Low Stock":         "badge-amber",
    "Active":            "badge-green",
    "Inactive":          "badge-red",
    "Assigned":          "badge-green",
    "In Store":          "badge-blue",
    "In Repair":         "badge-amber",
    "Transfer":          "badge-blue",
    "Not Working":       "badge-red",
    "Retired / Scrapped": "badge-red",
    "Replaced":          "badge-grey",
    "Exited":            "badge-red"
};

/* =============================================================================
   14) SUMMARY HELPERS  (small functions every page can reuse)
   ===========================================================================*/

function getAssetSummary() {
    const total = DUMMY_ASSETS.length;
    const operational = DUMMY_ASSETS.filter(a => a.status === "Assigned" || a.status === "In Store").length;
    const maintenance = DUMMY_ASSETS.filter(a => a.status === "In Repair" || a.status === "Not Working").length;
    const outOfService = DUMMY_ASSETS.filter(a => a.status === "Retired / Scrapped").length;
    const money = (v) => (typeof amsParseMoney === "function") ? amsParseMoney(v) : (Number(String(v == null ? 0 : v).replace(/[₹,\s]/g, "")) || 0);
    const totalValue = DUMMY_ASSETS.reduce((sum, a) => sum + money(a.purchaseCost), 0);
    return { total, operational, maintenance, outOfService, totalValue };
}

/* Items whose stock is at or below their reorder level need attention */
function getLowStockItems() {
    const qtyOf = (v) => Number(v) || 0;
    const lowConsumables = AMS_DUMMY_CONSUMABLES
        .filter(c => qtyOf(c.qty) <= qtyOf(c.reorderLevel))
        .map(c => ({ id: c.consumableId, name: c.name, stock: qtyOf(c.qty), type: "Consumable" }));

    const lowSpareParts = AMS_DUMMY_SPARE_PARTS
        .filter(p => qtyOf(p.qty) <= qtyOf(p.reorderLevel))
        .map(p => ({ id: p.partId, name: p.name, stock: qtyOf(p.qty), type: "Spare Part" }));

    return [...lowConsumables, ...lowSpareParts];
}

function getConsumableSummary() {
    const qtyOf = (v) => Number(v) || 0;
    const total = AMS_DUMMY_CONSUMABLES.length;
    const totalUnits = AMS_DUMMY_CONSUMABLES.reduce((sum, c) => sum + qtyOf(c.qty), 0);
    const lowStock = AMS_DUMMY_CONSUMABLES.filter(c => qtyOf(c.qty) <= qtyOf(c.reorderLevel)).length;
    return { total, totalUnits, lowStock };
}

function getSparePartSummary() {
    const qtyOf = (v) => Number(v) || 0;
    const total = AMS_DUMMY_SPARE_PARTS.length;
    const totalUnits = AMS_DUMMY_SPARE_PARTS.reduce((sum, p) => sum + qtyOf(p.qty), 0);
    const lowStock = AMS_DUMMY_SPARE_PARTS.filter(p => qtyOf(p.qty) <= qtyOf(p.reorderLevel)).length;
    return { total, totalUnits, lowStock };
}

/* Chart data: assets grouped by category, for the dashboard bar chart */
function getAssetsByCategory() {
    const groups = {};
    DUMMY_ASSETS.forEach(a => {
        groups[a.category] = (groups[a.category] || 0) + 1;
    });
    return Object.entries(groups)
        .map(([name, count]) => ({ name, count }))
        .sort((a, b) => b.count - a.count);
}

/* Chart data: assets grouped by TYPE, for the dashboard bar chart. The dummy
   set is mostly IT hardware, so this breakdown (Laptop/Desktop/Printer/
   Monitor) gives a meaningful multi-bar chart. */
function getAssetsByType() {
    const groups = {};
    DUMMY_ASSETS.forEach(a => {
        groups[a.type] = (groups[a.type] || 0) + 1;
    });
    return Object.entries(groups)
        .map(([name, count]) => ({ name, count }))
        .sort((a, b) => b.count - a.count);
}

/* Chart data: donut ring showing asset status distribution */
function getAssetsByStatus() {
    const groups = {};
    DUMMY_ASSETS.forEach(a => {
        groups[a.status] = (groups[a.status] || 0) + 1;
    });
    return groups;
}

/* Employee counts by status - used if a page needs a head-count summary */
function amsEmployeeIsExited(emp) {
    if (!emp) return false;
    return emp.status === "Exited" || emp.status === "Inactive";
}

function amsNormalizeEmployeeExitStatus() {
    if (!Array.isArray(DUMMY_EMPLOYEES)) return false;
    let changed = false;
    DUMMY_EMPLOYEES.forEach(emp => {
        if (!emp || emp.status !== "Inactive") return;
        const rec = typeof getExitRecord === "function" ? getExitRecord(emp.amsId) : null;
        if (emp.exitDate || rec) {
            emp.status = "Exited";
            changed = true;
        }
    });
    if (changed) amsDbSaveAsync("employees");
    return changed;
}

function getEmployeeSummary() {
    const active = DUMMY_EMPLOYEES.filter(e => e.status === "Active").length;
    const inactive = DUMMY_EMPLOYEES.filter(e => amsEmployeeIsExited(e)).length;
    const assignedAssets = DUMMY_ASSETS.filter(a => a.assignedTo).length
        + DUMMY_MOBILES.filter(a => a.assignedTo).length
        + AMS_DUMMY_SIM_CARDS.filter(s => s.assignedTo).length;
    return { total: DUMMY_EMPLOYEES.length, active, inactive, assignedAssets };
}

/* Start loading SQL collections as soon as this script runs (deferred scripts
   execute in order), so the fetch overlaps the rest of the page boot instead
   of starting only after initLayout(). Pages/session-less screens simply skip
   it - initLayout()/page init still await the same promise. */
(function amsKickOffDbLoad() {
    try {
        if (typeof amsGetSession === "function" && amsGetSession()) {
            /* Keep the session alive while the tab stays open. */
            if (typeof amsScheduleTokenRefresh === "function") amsScheduleTokenRefresh();
            amsDbLoadAll()
                .then(function () {
                    /* Replay any edit stashed while a previous save failed. */
                    if (typeof amsReplayPendingWrites === "function") return amsReplayPendingWrites();
                })
                .catch(() => {});
        }
    } catch (e) { /* ignore - normal page init will retry */ }
})();

/*------------------------------------------------------------------------------
#-------------- End of the code : DUMMY DATA ---------------------------------
#------------------------------------------------------------------------------*/
