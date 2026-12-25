/*==============================================================================
#-------------- Start Code for : LOG REPORT LOGIC (log-report.js) ---------------
#
#  PURPOSE   : Powers Log Report - ported from v3-3 (log-report-v1-0.js) to the
#              v4-0 data layer. Enforces the "Viewing As" role gate (Super Root
#              and Supreme Root only), applies the Super Root / Supreme Root
#              visibility split, renders filterable activity-log rows, exports
#              CSV, and clears the log (Supreme Root only).
#
#  v4-0 ADAPTATIONS :
#    - Uses the shared amsEsc()/amsFormatDate()/amsExportXlsx()
#      from js/dummy-data.js (no local copies needed).
#    - Badges map to the v4-0 badge-* classes.
#    - Actor badges use .actor-badge.supreme/.super/.other from role-gate.css.
#    - Role options come from AMS_USER_ROLES and stay in sync with the shared
#      topbar selector via amsGet/SetViewingAsRole.
#------------------------------------------------------------------------------*/

/*-------------- Start Code for SIGNED-IN ROLE (real session role, no simulator) -----*/
let logViewingAsSelect = null;

function amsApplyLogAccessGate() {
    const role = amsGetViewingAsRole();
    const allowed = role === "Super Root" || role === "Supreme Root";
    document.getElementById("accessDeniedCard").style.display = allowed ? "none" : "block";
    document.getElementById("logReportContent").style.display = allowed ? "block" : "none";

    const hint = document.getElementById("viewingAsHint");
    if (role === "Supreme Root") hint.textContent = "Full access - can see every record, including Super Root and Supreme Root.";
    else if (role === "Super Root") hint.textContent = "Can see every record except ones logged while the actor was Supreme Root.";
    else hint.textContent = "This role cannot view Log Report.";

    document.getElementById("btnLogClear").style.display = role === "Supreme Root" ? "inline-block" : "none";
    const errClear = document.getElementById("btnErrClear");
    if (errClear) errClear.style.display = role === "Supreme Root" ? "inline-block" : "none";

    if (allowed) {
        renderLogTable();
        amsErrorApplyGate();
        requestAnimationFrame(() => {
            if (typeof amsRefreshFreezePanes === "function") amsRefreshFreezePanes();
        });
    }
}
/*-------------- End of the code ------------------------------------------------*/

/*-------------- Start Code for FILTER DROPDOWN POPULATION -----------------------*/
function amsPopulateLogFilters() {
    const log = amsGetActivityLog();
    const roles = [...new Set(log.map(e => amsDisplayActorRole(e)).filter(Boolean))].sort();
    const pages = [...new Set(log.map(e => e.page).filter(Boolean))].sort();
    document.getElementById("logActorRole").innerHTML = `<option value="">All</option>`
        + roles.map(r => `<option value="${amsEsc(r)}">${amsEsc(r)}</option>`).join("");
    document.getElementById("logPage").innerHTML = `<option value="">All</option>`
        + pages.map(p => `<option value="${amsEsc(p)}">${amsEsc(p)}</option>`).join("");
}
/*-------------- End of the code ------------------------------------------------*/

/*-------------- Start Code for VISIBILITY SPLIT (Super Root / Supreme Root) -----*/
function amsVisibleLogEntries() {
    const viewingAs = amsGetViewingAsRole();
    const log = amsGetActivityLog();
    if (viewingAs === "Supreme Root") return log;
    if (viewingAs === "Super Root") return log.filter(e => e.actorRole !== "Supreme Root");
    return []; /* any other role - access denied, handled separately */
}
/*-------------- End of the code ------------------------------------------------*/

/*-------------- Start Code for RENDER LOG TABLE ---------------------------------*/
function amsDisplayActorRole(e) {
    if (typeof amsIsSystemErrorMessage === "function" && amsIsSystemErrorMessage(e && e.message)) return "System Log";
    return (e && e.actorRole) || "";
}

function amsLogTableGetters() {
    return {
        time: e => e.time || "",
        actor: e => amsDisplayActorRole(e),
        page: e => e.page || "",
        type: e => e.type || "",
        message: e => e.message || "",
    };
}

function amsToolbarFilteredLogs() {
    const search = (document.getElementById("logSearch").value || "").toLowerCase();
    const actorRole = document.getElementById("logActorRole").value;
    const pageFilter = document.getElementById("logPage").value;
    const fromDate = document.getElementById("logFromDate").value;
    const toDate = document.getElementById("logToDate").value;
    return amsVisibleLogEntries().filter(e => {
        if (search && !`${e.message} ${e.page}`.toLowerCase().includes(search)) return false;
        if (actorRole && amsDisplayActorRole(e) !== actorRole) return false;
        if (pageFilter && e.page !== pageFilter) return false;
        const entryDate = (e.time || "").slice(0, 10);
        if (fromDate && entryDate < fromDate) return false;
        if (toDate && entryDate > toDate) return false;
        return true;
    });
}

function renderLogTable() {
    const filtered = amsToolbarFilteredLogs();
    const getters = amsLogTableGetters();
    amsSortRegisterRenderer("logTable", renderLogTable);
    const colFiltered = typeof amsFilterRows === "function" ? amsFilterRows("logTable", filtered, getters) : filtered;
    const rows = typeof amsSortRows === "function" ? amsSortRows("logTable", colFiltered, getters) : colFiltered;

    const typeBadge = (type) => {
        const cls = { success: "badge-success", warning: "badge-warning", danger: "badge-danger", info: "badge-grey" }[type] || "badge-grey";
        return `<span class="badge ${cls}">${amsEsc(type || "info")}</span>`;
    };
    const actorBadge = (role) => {
        const cls = role === "Supreme Root" ? "supreme" : role === "Super Root" ? "super" : "other";
        return `<span class="actor-badge ${cls}">${amsEsc(role || "Unknown")}</span>`;
    };

    const th = (key, label) => (typeof amsSortableTh === "function")
        ? amsSortableTh("logTable", key, label)
        : `<th>${label}</th>`;
    document.getElementById("logTable").innerHTML = `
        <thead><tr>${th("time", "Time")}${th("actor", "Actor Role")}${th("page", "Page")}${th("type", "Type")}${th("message", "Message")}</tr>
        ${typeof amsFilterHeadRow === "function" ? amsFilterHeadRow("logTable", ["time", "actor", "page", "type", "message"]) : ""}</thead>
        <tbody>${rows.length ? rows.map(e => `
            <tr>
                <td class="mono">${amsEsc(amsFormatDate((e.time || "").slice(0, 10)))} ${amsEsc((e.time || "").slice(11, 16))}</td>
                <td>${actorBadge(amsDisplayActorRole(e))}</td>
                <td>${amsEsc(e.page)}</td>
                <td>${typeBadge(e.type)}</td>
                <td>${amsEsc(e.message)}</td>
            </tr>`).join("") : `<tr><td colspan="5" style="color:var(--text-muted)">No activity recorded yet, or none match these filters</td></tr>`}</tbody>`;
    if (typeof amsFilterRestoreFocus === "function") amsFilterRestoreFocus("logTable");
    if (typeof amsRefreshFreezePanes === "function") amsRefreshFreezePanes();
}
/*-------------- End of the code ------------------------------------------------*/

/*-------------- Start Code for EXPORT CSV ---------------------------------------*/
function amsExportLogCsv() {
    const headers = ["Time", "Actor Role", "Page", "Type", "Message"];
    const toolbar = amsToolbarFilteredLogs();
    const source = typeof amsFilterRows === "function"
        ? amsFilterRows("logTable", toolbar, amsLogTableGetters())
        : toolbar;
    const rows = source.map(e => [e.time, amsDisplayActorRole(e), e.page, e.type, e.message]);
    amsExportXlsx("log-report", headers, rows);
}
/*-------------- End of the code ------------------------------------------------*/

/*-------------- Start Code for CLEAR LOG (Supreme Root only) --------------------*/
function amsClearLog() {
    if (amsGetViewingAsRole() !== "Supreme Root") return; /* extra guard - button is hidden otherwise anyway */
    if (!confirm("Clear the entire activity log? This cannot be undone.")) return;
    amsSaveActivityLog([]);
    amsPopulateLogFilters();
    renderLogTable();
    amsNotify("Activity log cleared", "warning");
}
/*-------------- End of the code ------------------------------------------------*/

/*-------------- Start Code for ERROR LOG TAB (server + browser errors) ----------*/
const AMS_ERR_STATE = {
    entries: [],
    loaded: false,
    loading: false,
    dbUnavailable: false
};

function amsActiveLogTab() {
    return AMS_LOG_TAB || "activity";
}
let AMS_LOG_TAB = "activity";

function amsSwitchLogTab(tab) {
    AMS_LOG_TAB = tab === "error" ? "error" : "activity";
    const actBtn = document.getElementById("tabBtnActivity");
    const errBtn = document.getElementById("tabBtnError");
    const actPanel = document.getElementById("logActivityPanel");
    const errPanel = document.getElementById("logErrorPanel");
    if (!actPanel || !errPanel) return;
    const isError = AMS_LOG_TAB === "error";
    if (actBtn) { actBtn.classList.toggle("active", !isError); actBtn.setAttribute("aria-selected", String(!isError)); }
    if (errBtn) { errBtn.classList.toggle("active", isError); errBtn.setAttribute("aria-selected", String(isError)); }
    actPanel.style.display = isError ? "none" : "block";
    errPanel.style.display = isError ? "block" : "none";
    if (isError) {
        amsErrorApplyGate();
        amsFetchErrors();
    } else {
        renderLogTable();
    }
    requestAnimationFrame(() => {
        if (typeof amsRefreshFreezePanes === "function") amsRefreshFreezePanes();
    });
}

function amsErrorApplyGate() {
    const role = amsGetViewingAsRole();
    const allowed = role === "Super Root" || role === "Supreme Root";
    const note = document.getElementById("errorVisibilityNote");
    if (note) {
        note.textContent = AMS_ERR_STATE.dbUnavailable
            ? "Database is currently unavailable - showing fallback error entries only. Actor Role is always System Log."
            : "System and browser errors are always filed under Actor Role System Log. Only Super Root and Supreme Root can view them.";
    }
    if (!allowed) return;
    amsPopulateErrorFilters();
    renderErrorTable();
}

async function amsFetchErrors() {
    if (AMS_ERR_STATE.loading) return;
    if (!(amsGetViewingAsRole() === "Super Root" || amsGetViewingAsRole() === "Supreme Root")) return;
    AMS_ERR_STATE.loading = true;
    try {
        const data = await amsApiFetch("/api/errors", { method: "GET" });
        const rows = (data && Array.isArray(data.errors)) ? data.errors : [];
        AMS_ERR_STATE.entries = rows.map(normalizeErrorRow);
        AMS_ERR_STATE.dbUnavailable = !!(data && data.dbUnavailable);
        AMS_ERR_STATE.loaded = true;
    } catch (e) {
        /* keep whatever rows we already have; the API layer reports the error */
    } finally {
        AMS_ERR_STATE.loading = false;
    }
    amsErrorApplyGate();
}

function normalizeErrorRow(r) {
    r = r || {};
    return {
        time: r.time || r.error_time || "",
        source: r.source || "server",
        level: r.level || "error",
        category: r.category || "db_error",
        page: r.page || "",
        actorRole: "System Log",
        actorUsername: r.actorUsername || r.actor_username || "system",
        endpoint: r.endpoint || "",
        message: r.message || "",
        detail: r.detail || "",
        ip: r.ip || r.ip_address || "",
        fallback: !!r.fallback
    };
}

function amsPopulateErrorFilters() {
    const rows = AMS_ERR_STATE.entries || [];
    const cats = [...new Set(rows.map(e => e.category).filter(Boolean))].sort();
    const pages = [...new Set(rows.map(e => e.page).filter(Boolean))].sort();
    const catSel = document.getElementById("errCategory");
    const pageSel = document.getElementById("errPage");
    if (catSel) {
        const cur = catSel.value;
        catSel.innerHTML = `<option value="">All</option>` + cats.map(c => `<option value="${amsEsc(c)}">${amsEsc(c)}</option>`).join("");
        if (cur && cats.includes(cur)) catSel.value = cur;
    }
    if (pageSel) {
        const cur = pageSel.value;
        pageSel.innerHTML = `<option value="">All</option>` + pages.map(p => `<option value="${amsEsc(p)}">${amsEsc(p)}</option>`).join("");
        if (cur && pages.includes(cur)) pageSel.value = cur;
    }
}

function amsErrorTableGetters() {
    return {
        time: e => e.time || "",
        source: e => e.source || "",
        category: e => e.category || "",
        actor: e => e.actorRole || "",
        page: e => e.page || "",
        endpoint: e => e.endpoint || "",
        message: e => e.message || ""
    };
}

function amsToolbarFilteredErrors() {
    const search = ((document.getElementById("errSearch") || {}).value || "").toLowerCase();
    const source = (document.getElementById("errSource") || {}).value || "";
    const category = (document.getElementById("errCategory") || {}).value || "";
    const pageFilter = (document.getElementById("errPage") || {}).value || "";
    const fromDate = (document.getElementById("errFromDate") || {}).value || "";
    const toDate = (document.getElementById("errToDate") || {}).value || "";
    return (AMS_ERR_STATE.entries || []).filter(e => {
        if (search && !`${e.message} ${e.detail} ${e.page} ${e.endpoint}`.toLowerCase().includes(search)) return false;
        if (source && e.source !== source) return false;
        if (category && e.category !== category) return false;
        if (pageFilter && e.page !== pageFilter) return false;
        const day = (e.time || "").slice(0, 10);
        if (fromDate && day < fromDate) return false;
        if (toDate && day > toDate) return false;
        return true;
    });
}

function amsTimeCell(time) {
    if (!time) return "";
    const day = amsFormatDate(String(time).slice(0, 10));
    const clock = String(time).slice(11, 19);
    return `${amsEsc(day)} ${amsEsc(clock)}`;
}

function renderErrorTable() {
    const table = document.getElementById("errorLogTable");
    if (!table) return;
    const filtered = amsToolbarFilteredErrors();
    const getters = amsErrorTableGetters();
    amsSortRegisterRenderer("errorLogTable", renderErrorTable);
    const colFiltered = typeof amsFilterRows === "function" ? amsFilterRows("errorLogTable", filtered, getters) : filtered;
    const rows = typeof amsSortRows === "function" ? amsSortRows("errorLogTable", colFiltered, getters) : colFiltered;

    const th = (key, label) => (typeof amsSortableTh === "function")
        ? amsSortableTh("errorLogTable", key, label)
        : `<th>${label}</th>`;
    const headKeys = ["time", "source", "category", "actor", "page", "endpoint", "message", ""];
    table.innerHTML = `
        <thead><tr>${th("time", "Time")}${th("source", "Source")}${th("category", "Category")}${th("actor", "Actor Role")}${th("page", "Page")}${th("endpoint", "Endpoint")}${th("message", "Message")}<th>Detail</th></tr>
        ${typeof amsFilterHeadRow === "function" ? amsFilterHeadRow("errorLogTable", headKeys) : ""}</thead>
        <tbody>${rows.length ? rows.map((e, idx) => `
            <tr>
                <td class="mono">${amsTimeCell(e.time)}</td>
                <td><span class="err-src-${amsEsc(e.source === "browser" ? "browser" : "server")}">${amsEsc(e.source)}</span></td>
                <td><span class="err-cat-badge">${amsEsc(e.category)}</span></td>
                <td><span class="actor-badge other">${amsEsc(e.actorRole || "System Log")}</span></td>
                <td>${amsEsc(e.page)}</td>
                <td class="mono">${amsEsc(e.endpoint)}</td>
                <td>${amsEsc(e.message)}</td>
                <td><button type="button" class="btn btn-secondary btn-view-detail" onclick="amsShowErrorDetail(${idx})">View</button></td>
            </tr>`).join("") : `<tr><td colspan="8" style="color:var(--text-muted)">${AMS_ERR_STATE.loading ? "Loading errors..." : "No errors recorded, or none match these filters"}</td></tr>`}</tbody>`;
    if (typeof amsFilterRestoreFocus === "function") amsFilterRestoreFocus("errorLogTable");
    if (typeof amsRefreshFreezePanes === "function") amsRefreshFreezePanes();
}

function amsShowErrorDetail(rowIdx) {
    const filtered = amsToolbarFilteredErrors();
    const getters = amsErrorTableGetters();
    const colFiltered = typeof amsFilterRows === "function" ? amsFilterRows("errorLogTable", filtered, getters) : filtered;
    const rows = typeof amsSortRows === "function" ? amsSortRows("errorLogTable", colFiltered, getters) : colFiltered;
    const e = rows[rowIdx];
    if (!e) return;
    const modal = document.getElementById("errorDetailModal");
    const title = document.getElementById("errorDetailTitle");
    const body = document.getElementById("errorDetailBody");
    if (!modal || !title || !body) return;
    title.textContent = `Error Detail - ${e.category || "error"}`;
    body.textContent = [
        "Time: " + (e.time || ""),
        "Source: " + (e.source || ""),
        "Level: " + (e.level || ""),
        "Category: " + (e.category || ""),
        "Actor Role: " + (e.actorRole || "System Log"),
        "Actor Username: " + (e.actorUsername || ""),
        "Page: " + (e.page || ""),
        "Endpoint: " + (e.endpoint || ""),
        "IP: " + (e.ip || ""),
        "Message: " + (e.message || ""),
        "",
        "Detail:",
        e.detail || "(none)"
    ].join("\n");
    modal.classList.add("open");
}

function amsHideErrorDetail() {
    const modal = document.getElementById("errorDetailModal");
    if (modal) modal.classList.remove("open");
}

function amsExportErrorCsv() {
    const headers = ["Time", "Source", "Level", "Category", "Actor Role", "Actor Username", "Page", "Endpoint", "Message", "Detail"];
    const toolbar = amsToolbarFilteredErrors();
    const source = typeof amsFilterRows === "function"
        ? amsFilterRows("errorLogTable", toolbar, amsErrorTableGetters())
        : toolbar;
    const rows = source.map(e => [e.time, e.source, e.level, e.category, e.actorRole, e.actorUsername, e.page, e.endpoint, e.message, e.detail]);
    amsExportXlsx("error-log", headers, rows);
}

async function amsClearErrorLog() {
    if (amsGetViewingAsRole() !== "Supreme Root") return;
    if (!confirm("Clear the entire Error Log? This cannot be undone.")) return;
    try {
        await amsApiFetch("/api/errors", { method: "DELETE" });
        AMS_ERR_STATE.entries = [];
        amsPopulateErrorFilters();
        renderErrorTable();
        amsNotify("Error log cleared", "warning");
    } catch (e) {
        amsNotify("Could not clear error log: " + (e && e.message ? e.message : e), "danger");
    }
}

function amsInitErrorLogTab() {
    const btnAct = document.getElementById("tabBtnActivity");
    const btnErr = document.getElementById("tabBtnError");
    if (btnAct) btnAct.addEventListener("click", () => amsSwitchLogTab("activity"));
    if (btnErr) btnErr.addEventListener("click", () => amsSwitchLogTab("error"));
    const search = document.getElementById("errSearch");
    if (search) search.addEventListener("input", renderErrorTable);
    const apply = document.getElementById("btnErrFilter");
    if (apply) apply.addEventListener("click", () => { amsFetchErrors(); });
    const clearF = document.getElementById("btnErrClearFilters");
    if (clearF) clearF.addEventListener("click", () => {
        ["errSearch", "errSource", "errCategory", "errPage", "errFromDate", "errToDate"].forEach(id => {
            const el = document.getElementById(id);
            if (el) el.value = "";
        });
        if (typeof amsFilterClearAndRender === "function") amsFilterClearAndRender("errorLogTable");
        renderErrorTable();
    });
    const csv = document.getElementById("btnErrCsv");
    if (csv) csv.addEventListener("click", amsExportErrorCsv);
    const clr = document.getElementById("btnErrClear");
    if (clr) clr.addEventListener("click", amsClearErrorLog);

    const close1 = document.getElementById("btnErrorDetailClose");
    if (close1) close1.addEventListener("click", amsHideErrorDetail);
    const close2 = document.getElementById("btnErrorDetailClose2");
    if (close2) close2.addEventListener("click", amsHideErrorDetail);
    const modal = document.getElementById("errorDetailModal");
    if (modal) modal.addEventListener("click", (ev) => { if (ev.target === modal) amsHideErrorDetail(); });
}
/*-------------- End of the code ------------------------------------------------*/

/*-------------- Start Code for PAGE INIT ----------------------------------------*/
document.addEventListener("DOMContentLoaded", () => {
    if (typeof initLayout === "function") initLayout("log");

    logViewingAsSelect = document.getElementById("viewingAsRole");
    if (logViewingAsSelect) logViewingAsSelect.value = amsGetViewingAsRole();

    document.getElementById("logSearch").addEventListener("input", renderLogTable);
    document.getElementById("btnLogFilter").addEventListener("click", renderLogTable);
    const logClear = document.getElementById("btnLogClearFilters");
    if (logClear) logClear.addEventListener("click", () => amsFilterClearAndRender("logTable"));
    document.getElementById("btnLogCsv").addEventListener("click", amsExportLogCsv);
    document.getElementById("btnLogClear").addEventListener("click", amsClearLog);

    amsInitErrorLogTab();
    amsPopulateLogFilters();
    amsApplyLogAccessGate();
    if (typeof amsOnDataRefresh === "function") {
        amsOnDataRefresh(function () {
            amsPopulateLogFilters();
            amsApplyLogAccessGate();
            if (amsActiveLogTab() === "error") amsFetchErrors();
        });
    }
});
/*-------------- End of the code ------------------------------------------------*/
/*==============================================================================
#-------------- End of the code : LOG REPORT LOGIC -------------------------------
#------------------------------------------------------------------------------*/
