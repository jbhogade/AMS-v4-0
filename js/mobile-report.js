/*==============================================================================
#-------------- Start Code for : MOBILE REPORT LOGIC (mobile-report.js) --------
#
#  PURPOSE   : Mobile Report panel on Report Master - answers the HR / Admin
#              questions from the SQL-backed mobile collection (DUMMY_MOBILES):
#                - Purchased  (every mobile ever added)
#                - Assigned   (currently held - Assigned / In Repair)
#                - Spare      (In Store, unassigned)
#                - Replaced   (normal Replace + "NO OLD RECORD" replacements,
#                              split into with reason / without reason)
#                - E-scrap    (Not Working + Retired / Scrapped)
#
#  DATA SOURCE: DUMMY_MOBILES (SQL collection "mobiles") + each mobile's
#               history[] / lifecycleNotes[].  Old records (no purchaseDate,
#               partial fields) and new entries are classified by the same
#               live rules - no stored counters, no backfill file.
#------------------------------------------------------------------------------*/

const MOBILE_REPORT_EVENT_CATEGORIES = [
    "Purchased", "Assigned", "Spare",
    "Replaced - With Reason", "Replaced - Without Reason", "E-scrap",
];

/* Trimmed, case-folded status for defensive comparisons on old rows. */
function amsMobileReportStatus(a) {
    return String((a && a.status) || "").trim();
}

function amsMobileReportSite(a) {
    return String((a && (a.currentSite || a.site || a.purchaseSite)) || "").trim();
}

function amsMobileReportDisplayId(a) {
    if (!a) return "";
    if (typeof amsComputeFullId === "function") {
        const full = amsComputeFullId(a);
        if (full) return full;
    }
    return String(a.id || a.amsAssetId || "");
}

/* History date in ISO yyyy-mm-dd (or "" when the row has no usable date). */
function amsMobileReportIsoDate(val) {
    const raw = String(val == null ? "" : val).trim();
    if (!raw) return "";
    if (typeof amsParseDMY === "function") {
        const iso = amsParseDMY(raw);
        if (iso) return iso;
    }
    return /^\d{4}-\d{2}-\d{2}/.test(raw) ? raw.slice(0, 10) : "";
}

/* History rows for a mobile from the dedicated ams_mobile_history table
   (AMS_MOBILE_HISTORY). Returns null when the table has no rows for this
   mobile so the caller can fall back to data_json history[]. */
function amsMobileReportHistoryFromTable(a) {
    if (typeof AMS_MOBILE_HISTORY === "undefined" || !Array.isArray(AMS_MOBILE_HISTORY)
        || !AMS_MOBILE_HISTORY.length || !a) return null;
    const keys = new Set();
    const addKey = v => { if (v) keys.add(String(v).trim().toLowerCase()); };
    addKey(typeof amsBaseDisplayId === "function" ? amsBaseDisplayId(a) : "");
    addKey(a.displayId);
    addKey(a.id);
    addKey(a.amsAssetId);
    if (!keys.size) return null;
    const rows = AMS_MOBILE_HISTORY.filter(r => r && (
        keys.has(String(r.mobileId || "").trim().toLowerCase())
        || keys.has(String(r.displayId || "").trim().toLowerCase())
        || keys.has(String(r.amsAssetId || "").trim().toLowerCase())
        || keys.has(String(r.assetIdFull || "").trim().toLowerCase())
    ));
    if (!rows.length) return null;
    return rows
        .map((r, i) => ({ r, i }))
        .sort((x, y) => String(x.r.date || "").localeCompare(String(y.r.date || "")) || (x.i - y.i))
        .map(x => ({
            date: x.r.date || "",
            action: x.r.action || "",
            note: x.r.note || "",
            remarks: x.r.remarks || "",
            statusLabel: x.r.statusLabel || "",
            empId: x.r.empId || "",
            empName: x.r.empName || "",
            empDept: x.r.empDept || "",
            assignedToSubordinate: x.r.assignedToSubordinate || null,
            assignedSubText: x.r.assignedSubText || null,
            assetIdFull: x.r.assetIdFull || "",
            accessories: x.r.accessories || "",
            reason: x.r.reason || "",
        }));
}

/* First / last history entry matching a predicate, in chronological order.
   Prefers the ams_mobile_history table; falls back to data_json history[]. */
function amsMobileReportHistory(a) {
    const fromTable = amsMobileReportHistoryFromTable(a);
    if (fromTable) return fromTable;
    return Array.isArray(a && a.history) ? a.history.filter(h => h && typeof h === "object") : [];
}

function amsMobileReportFirstHistoryDate(a, predicate) {
    const rows = amsMobileReportHistory(a).filter(predicate);
    if (!rows.length) return "";
    return amsMobileReportIsoDate(rows[0].date);
}

function amsMobileReportLastHistoryDate(a, predicate) {
    const rows = amsMobileReportHistory(a).filter(predicate);
    if (!rows.length) return "";
    for (let i = rows.length - 1; i >= 0; i--) {
        const iso = amsMobileReportIsoDate(rows[i].date);
        if (iso) return iso;
    }
    return "";
}

function amsMobileReportHistoryText(a, predicate) {
    const rows = amsMobileReportHistory(a).filter(predicate);
    for (let i = rows.length - 1; i >= 0; i--) {
        const h = rows[i];
        const text = String(h.note || h.remarks || "").trim();
        if (text) return text;
    }
    return "";
}

function amsMobileReportLifecycle(a) {
    if (!a) return [];
    return Array.isArray(a.lifecycleNotes)
        ? a.lifecycleNotes.map(n => String((n && (n.text || n.note)) || n || "").trim()).filter(Boolean)
        : [];
}

/* Extracts the reason text after "Reason:" from a history note or lifecycle
   note. Returns "" when there is no reason or only the literal "Reason:". */
function amsMobileReportReasonFromText(text) {
    const raw = String(text || "").trim();
    if (!raw) return "";
    const m = raw.match(/Reason\s*:\s*(.*)$/i);
    const val = (m ? m[1] : raw).trim();
    if (!val || /^[-|.\s]*$/.test(val) || /^Reason\s*:/i.test(val)) return "";
    return val;
}

/* Normal Replace reason for an old mobile: history note first, then the
   replacement lifecycle note, then replacesReason/Note fields. */
function amsMobileReportReplaceReason(a) {
    const histText = amsMobileReportHistoryText(a, h => {
        const act = String(h.action || "");
        return act.indexOf("Replaced by") === 0 || act.indexOf("Replacement") !== -1;
    });
    let reason = amsMobileReportReasonFromText(histText);
    if (reason) return reason;
    const lifecycle = amsMobileReportLifecycle(a);
    for (let i = lifecycle.length - 1; i >= 0; i--) {
        if (lifecycle[i].search(/Replacement for /i) !== -1 || /Reason\s*:/i.test(lifecycle[i])) {
            const fromNote = amsMobileReportReasonFromText(lifecycle[i]);
            if (fromNote) return fromNote;
        }
    }
    const fields = [a && a.replacesReason, a && a.replacesNote].filter(Boolean).join(" - ").trim();
    if (fields) return fields;
    return "";
}

/* No-old-record replacement reason: fields first, then history note. */
function amsMobileReportNoOldReason(a) {
    const fields = [a && a.replacesReason, a && a.replacesNote].filter(Boolean).join(" - ").trim();
    if (fields) return fields;
    const histText = amsMobileReportHistoryText(a, h => String(h.action || "").indexOf("Replaced old asset") === 0);
    return amsMobileReportReasonFromText(histText);
}

function amsMobileReportHolder(a) {
    const e = a && a.assignedTo && typeof amsGetEmployeeByAmsId === "function"
        ? amsGetEmployeeByAmsId(a.assignedTo) : null;
    const direct = e ? e.name : (a && a.assignedTo ? String(a.assignedTo) : "");
    if (!direct) return "";
    const actual = amsMobileReportActualUserParts(a);
    return actual && actual.name && actual.name !== direct ? `${direct} -> ${actual.name}` : direct;
}

/* "Assign To (Subordinate / Actual User)" for a currently-held mobile:
   - User Master employee: assignedToSubordinate (name + company Employee ID)
   - Other / Not in User Master: assignedSubText (free text) flagged as not-in-master.
   Returns "" when no subordinate/actual user is recorded. */
function amsMobileReportActualUser(a) {
    return amsMobileReportActualUserParts(a).text;
}

function amsMobileReportActualUserParts(a) {
    a = a || {};
    if (a.assignedToSubordinate) {
        const s = typeof amsGetEmployeeByAmsId === "function" ? amsGetEmployeeByAmsId(a.assignedToSubordinate) : null;
        if (s) {
            const empId = typeof amsGetEmployeeDisplayId === "function" ? amsGetEmployeeDisplayId(s) : (s.empIdCompany || s.empId || "");
            return {
                text: empId ? `${s.name} (${empId})` : s.name,
                name: s.name,
                empId: empId || "",
                other: false,
            };
        }
        const raw = String(a.assignedToSubordinate);
        return { text: raw, name: raw, empId: "", other: false };
    }
    if (a.assignedSubText) {
        const text = String(a.assignedSubText).trim();
        return {
            text: `${text} (Other / Not in User Master)`,
            name: text,
            empId: "",
            other: true,
        };
    }
    return { text: "", name: "", empId: "", other: false };
}

function amsMobileReportMobileType(a) {
    return [a && a.make, a && a.model].filter(Boolean).join(" ").trim();
}

function amsMobileReportImei(a) {
    const one = String((a && a.imei1) || "").trim();
    const two = String((a && a.imei2) || "").trim();
    if (one && two) return `${one} / ${two}`;
    return one || two || "";
}

function amsMobileReportEscape(v) {
    return typeof amsEsc === "function" ? amsEsc(v) : String(v == null ? "" : v);
}

/* A mobile counts as "assigned" while held - Assigned or In Repair. */
function amsMobileReportIsAssigned(a) {
    const st = amsMobileReportStatus(a).toLowerCase();
    return st === "assigned" || st === "in repair" || !!a.assignedTo;
}

function amsMobileReportIsSpare(a) {
    const st = amsMobileReportStatus(a).toLowerCase();
    return st === "in store" && !a.assignedTo;
}

function amsMobileReportIsWrittenOff(a) {
    const st = amsMobileReportStatus(a).toLowerCase();
    return st === "not working" || st === "retired / scrapped" || st === "retired/scrapped" || st === "retired" || st === "scrapped";
}

/* Row builders. Each returns an array of report rows in the shared shape:
   { category, date, mobileId, mobileTypeRaw, imei, site, status, holder,
     purchaseDate, reason, kind }. */
function amsMobileReportPurchasedRows(a) {
    const addedDate = amsMobileReportFirstHistoryDate(a, h => String(h.action || "").indexOf("Added to Inventory") === 0);
    return [{
        category: "Purchased",
        date: amsMobileReportIsoDate(a.purchaseDate) || addedDate,
        mobileId: amsMobileReportDisplayId(a),
        mobileTypeRaw: amsMobileReportMobileType(a),
        imei: amsMobileReportImei(a),
        site: amsMobileReportSite(a),
        status: amsMobileReportStatus(a) || "-",
        holder: amsMobileReportHolder(a),
        actualUser: amsMobileReportActualUser(a),
        purchaseDate: amsMobileReportIsoDate(a.purchaseDate),
        reason: "",
    }];
}

function amsMobileReportAssignedRows(a) {
    if (!amsMobileReportIsAssigned(a)) return [];
    const lastAssign = amsMobileReportLastHistoryDate(a, h => {
        const act = String(h.action || "");
        return act.indexOf("Assigned") === 0 || act.indexOf("Reassigned") === 0 || act.indexOf("Assignment updated") === 0;
    });
    return [{
        category: "Assigned",
        date: amsMobileReportIsoDate(a.assignedDate) || lastAssign,
        mobileId: amsMobileReportDisplayId(a),
        mobileTypeRaw: amsMobileReportMobileType(a),
        imei: amsMobileReportImei(a),
        site: amsMobileReportSite(a),
        status: amsMobileReportStatus(a) || "Assigned",
        holder: amsMobileReportHolder(a),
        actualUser: amsMobileReportActualUser(a),
        purchaseDate: amsMobileReportIsoDate(a.purchaseDate),
        reason: "",
    }];
}

function amsMobileReportSpareRows(a) {
    if (!amsMobileReportIsSpare(a)) return [];
    const lastReturn = amsMobileReportLastHistoryDate(a, h => String(h.action || "").indexOf("Returned") === 0);
    const addedDate = amsMobileReportFirstHistoryDate(a, h => String(h.action || "").indexOf("Added to Inventory") === 0);
    return [{
        category: "Spare",
        date: lastReturn || addedDate,
        mobileId: amsMobileReportDisplayId(a),
        mobileTypeRaw: amsMobileReportMobileType(a),
        imei: amsMobileReportImei(a),
        site: amsMobileReportSite(a),
        status: amsMobileReportStatus(a) || "In Store",
        holder: "",
        actualUser: "",
        purchaseDate: amsMobileReportIsoDate(a.purchaseDate),
        reason: "",
    }];
}

function amsMobileReportEscrapRows(a) {
    if (!amsMobileReportIsWrittenOff(a)) return [];
    const isRetired = amsMobileReportStatus(a).toLowerCase() !== "not working";
    const status = isRetired ? "Retired / Scrapped" : "Not Working";
    const date = amsMobileReportLastHistoryDate(a, h => {
        const act = String(h.action || "");
        if (isRetired) return act.indexOf("Retired / Scrapped") === 0;
        return act.indexOf("Not Working") === 0;
    });
    const histReason = amsMobileReportHistoryText(a, h => {
        const act = String(h.action || "");
        return act.indexOf("Retired / Scrapped") === 0 || act.indexOf("Not Working") === 0;
    });
    const lifecycle = amsMobileReportLifecycle(a);
    const lifecycleReason = lifecycle.length ? lifecycle[lifecycle.length - 1] : "";
    const reason = histReason || lifecycleReason || String(a.remarks || "").trim();
    return [{
        category: "E-scrap",
        date,
        mobileId: amsMobileReportDisplayId(a),
        mobileTypeRaw: amsMobileReportMobileType(a),
        imei: amsMobileReportImei(a),
        site: amsMobileReportSite(a),
        status,
        holder: "",
        actualUser: "",
        purchaseDate: amsMobileReportIsoDate(a.purchaseDate),
        reason,
    }];
}

function amsMobileReportReplacedRows(a) {
    const rows = [];
    const hist = amsMobileReportHistory(a);
    const replacedEvent = hist.find(h => String(h.action || "").indexOf("Replaced by") === 0);
    const noOldEvent = hist.find(h => String(h.action || "").indexOf("Replaced old asset") === 0);
    const replacedBy = String((a && a.replacedByAssetId) || "").trim();
    const isNormalReplaced = !!replacedEvent || !!replacedBy || amsMobileReportStatus(a).toLowerCase() === "replaced";
    if (isNormalReplaced) {
        const reason = amsMobileReportReplaceReason(a);
        let replacement = replacedBy;
        if (!replacement && replacedEvent) {
            const m = String(replacedEvent.action || "").match(/Replaced by\s+(.+)$/i);
            replacement = m ? m[1].trim() : "";
        }
        rows.push({
            category: reason ? "Replaced - With Reason" : "Replaced - Without Reason",
            date: amsMobileReportIsoDate(replacedEvent && replacedEvent.date) || (typeof amsItemReplacementDate === "function" ? amsMobileReportIsoDate(amsItemReplacementDate(a)) : ""),
            mobileId: amsMobileReportDisplayId(a),
            mobileTypeRaw: amsMobileReportMobileType(a),
            imei: amsMobileReportImei(a),
            site: amsMobileReportSite(a),
            status: "Replaced",
            holder: replacement ? `Replaced by ${replacement}` : "-",
            actualUser: "",
            purchaseDate: amsMobileReportIsoDate(a.purchaseDate),
            reason: reason || "No reason recorded",
        });
    }
    if (noOldEvent || (a && a.noOldRecord)) {
        const reason = amsMobileReportNoOldReason(a);
        const date = amsMobileReportIsoDate(noOldEvent && noOldEvent.date)
            || amsMobileReportLastHistoryDate(a, h => String(h.action || "").indexOf("Replaced old asset") === 0)
            || amsMobileReportIsoDate(a.assignedDate);
        rows.push({
            category: reason ? "Replaced - With Reason" : "Replaced - Without Reason",
            date,
            mobileId: amsMobileReportDisplayId(a),
            mobileTypeRaw: amsMobileReportMobileType(a),
            imei: amsMobileReportImei(a),
            site: amsMobileReportSite(a),
            status: "Replaced (No old record)",
            holder: "No old record",
            actualUser: "",
            purchaseDate: amsMobileReportIsoDate(a.purchaseDate),
            reason: reason || "No reason recorded",
        });
    }
    return rows;
}

function amsMobileReportAllRows() {
    const list = (typeof DUMMY_MOBILES !== "undefined" && Array.isArray(DUMMY_MOBILES)) ? DUMMY_MOBILES : [];
    const rows = [];
    list.forEach(a => {
        rows.push.apply(rows, amsMobileReportPurchasedRows(a));
        rows.push.apply(rows, amsMobileReportAssignedRows(a));
        rows.push.apply(rows, amsMobileReportSpareRows(a));
        rows.push.apply(rows, amsMobileReportEscrapRows(a));
        rows.push.apply(rows, amsMobileReportReplacedRows(a));
    });
    return rows;
}

function amsMobileReportFilteredRows() {
    const search = String((document.getElementById("mobReportSearch") || {}).value || "").trim().toLowerCase();
    const category = String((document.getElementById("mobReportCategory") || {}).value || "");
    const site = String((document.getElementById("mobReportSite") || {}).value || "");
    const fromDate = String((document.getElementById("mobReportFromDate") || {}).value || "");
    const toDate = String((document.getElementById("mobReportToDate") || {}).value || "");
    return amsMobileReportAllRows().filter(r => {
        if (category && r.category !== category) return false;
        if (site && r.site !== site) return false;
        if (fromDate && (!r.date || r.date < fromDate)) return false;
        if (toDate && (!r.date || r.date > toDate)) return false;
        if (search) {
            const hay = [r.mobileId, r.mobileTypeRaw, r.imei, r.site, r.status, r.holder, r.actualUser, r.reason]
                .join(" ").toLowerCase();
            if (!hay.includes(search)) return false;
        }
        return true;
    });
}

function amsMobileReportCounts(rows) {
    const count = cat => rows.filter(r => r.category === cat).length;
    return {
        purchased: count("Purchased"),
        assigned: count("Assigned"),
        spare: count("Spare"),
        replacedWith: count("Replaced - With Reason"),
        replacedWithout: count("Replaced - Without Reason"),
        escrap: count("E-scrap"),
        otherActualUser: rows.filter(r => r.category === "Assigned" && /\(Other \/ Not in User Master\)$/.test(String(r.actualUser || ""))).length,
    };
}

function amsMobileReportRenderKpis(rows) {
    const box = document.getElementById("mobReportKpis");
    if (!box) return;
    const c = amsMobileReportCounts(rows);
    const cards = [
        { label: "Purchased", value: c.purchased, cls: "" },
        { label: "Assigned", value: c.assigned, cls: "accent-success" },
        { label: "Spare (In Store)", value: c.spare, cls: "accent-warning" },
        { label: "Replaced - With Reason", value: c.replacedWith, cls: "accent-warning" },
        { label: "Replaced - Without Reason", value: c.replacedWithout, cls: "accent-danger" },
        { label: "E-scrap (Not Working / Scrapped)", value: c.escrap, cls: "accent-danger" },
        { label: "Assigned - Other / Not in User Master", value: c.otherActualUser, cls: "accent-warning" },
    ];
    box.innerHTML = cards.map(t => `
        <div class="stat-card ${t.cls}" data-kpi="${amsMobileReportEscape(t.label)}">
            <div class="stat-value">${t.value}</div>
            <div class="stat-label">${amsMobileReportEscape(t.label)}</div>
        </div>`).join("");
}

function amsMobileReportRenderTable() {
    const tableId = "mobReportTable";
    const table = document.getElementById(tableId);
    if (!table) return;
    if (typeof amsSortRegisterRenderer === "function") {
        amsSortRegisterRenderer(tableId, amsMobileReportRenderTable);
    }
    const filtered = amsMobileReportFilteredRows();
    amsMobileReportRenderKpis(filtered);
    const getters = {
        category: r => r.category,
        date: r => r.date,
        mobileId: r => r.mobileId,
        type: r => r.mobileTypeRaw,
        imei: r => r.imei,
        site: r => r.site,
        status: r => r.status,
        holder: r => r.holder,
        actualUser: r => r.actualUser || "",
        purchase: r => r.purchaseDate,
        reason: r => r.reason,
    };
    let rows = filtered;
    if (typeof amsFilterRows === "function") rows = amsFilterRows(tableId, rows, getters);
    if (typeof amsSortRows === "function") rows = amsSortRows(tableId, rows, getters);

    const body = rows.length ? rows.map(r => `<tr>
        <td><span class="badge ${r.category === "E-scrap" ? "badge-red" : (r.category === "Assigned" ? "badge-green" : (r.category === "Spare" ? "badge-blue" : "badge-grey"))}">${amsMobileReportEscape(r.category)}</span></td>
        <td class="mono">${r.date ? amsMobileReportEscape(amsFormatDate(r.date)) : "-"}</td>
        <td class="mono">${amsMobileReportEscape(r.mobileId)}</td>
        <td>${amsMobileReportEscape(r.mobileTypeRaw) || "-"}</td>
        <td class="mono">${amsMobileReportEscape(r.imei) || "-"}</td>
        <td>${amsMobileReportEscape(r.site) || "-"}</td>
        <td>${amsMobileReportEscape(r.status) || "-"}</td>
        <td>${amsMobileReportEscape(r.holder) || "-"}</td>
        <td>${amsMobileReportEscape(r.actualUser) || "-"}</td>
        <td class="mono">${r.purchaseDate ? amsMobileReportEscape(amsFormatDate(r.purchaseDate)) : "-"}</td>
        <td>${amsMobileReportEscape(r.reason) || "-"}</td>
    </tr>`).join("") : `<tr><td colspan="11" style="color:var(--text-secondary)">No mobile records match these filters</td></tr>`;

    const keys = ["category", "date", "mobileId", "type", "imei", "site", "status", "holder", "actualUser", "purchase", "reason"];
    table.innerHTML = `
        <thead><tr>
            ${amsSortableTh(tableId, "category", "Category")}
            ${amsSortableTh(tableId, "date", "Date")}
            ${amsSortableTh(tableId, "mobileId", "Mobile ID")}
            ${amsSortableTh(tableId, "type", "Make / Model")}
            ${amsSortableTh(tableId, "imei", "IMEI")}
            ${amsSortableTh(tableId, "site", "Site")}
            ${amsSortableTh(tableId, "status", "Status / Event")}
            ${amsSortableTh(tableId, "holder", "Holder / Replacement")}
            ${amsSortableTh(tableId, "actualUser", "Assign To (Subordinate / Actual User)")}
            ${amsSortableTh(tableId, "purchase", "Purchase Date")}
            ${amsSortableTh(tableId, "reason", "Reason / Remark")}
        </tr>${amsFilterHeadRow(tableId, keys)}</thead>
        <tbody>${body}</tbody>`;
    if (typeof amsFilterRestoreFocus === "function") amsFilterRestoreFocus(tableId);
    if (typeof amsRefreshFreezePanes === "function") amsRefreshFreezePanes();
}

function amsMobileReportSummaryHtml() {
    const rows = amsMobileReportFilteredRows();
    const c = amsMobileReportCounts(rows);
    const from = (document.getElementById("mobReportFromDate") || {}).value || "";
    const to = (document.getElementById("mobReportToDate") || {}).value || "";
    const range = (from || to)
        ? `${from ? amsFormatDate(from) : "Start"} to ${to ? amsFormatDate(to) : "Today"}`
        : "All dates";
    return `
        <div class="pf-mob-summary">
            <div><strong>Purchased:</strong> ${c.purchased}</div>
            <div><strong>Assigned:</strong> ${c.assigned}</div>
            <div><strong>Spare (In Store):</strong> ${c.spare}</div>
            <div><strong>Replaced - With Reason:</strong> ${c.replacedWith}</div>
            <div><strong>Replaced - Without Reason:</strong> ${c.replacedWithout}</div>
            <div><strong>E-scrap:</strong> ${c.escrap}</div>
            <div><strong>Assigned - Other / Not in User Master:</strong> ${c.otherActualUser}</div>
            <div><strong>Date Range:</strong> ${amsMobileReportEscape(range)}</div>
        </div>`;
}

function amsMobileReportPrint() {
    const table = document.getElementById("mobReportTable");
    if (!table) return;
    const today = amsFormatDate(new Date().toISOString().slice(0, 10));
    const clone = table.cloneNode(true);
    clone.querySelectorAll(".col-filter-row").forEach(tr => tr.remove());
    const headerHtml = amsBuildPrintHeader("Mobile Report", `
        <div class="pf-form-title">MOBILE REPORT</div>
        <div><strong>Generated:</strong> ${today}</div>`, "Asset Management System - Report Master");
    const content = `
        ${headerHtml}
        <style>
            .pf-mob-summary { display:flex; flex-wrap:wrap; gap:6px 18px; font-size:11.5px; margin:0 0 10px; }
        </style>
        ${amsMobileReportSummaryHtml()}
        <table class="pf-asset-table">${clone.innerHTML}</table>
        <div class="pf-footer"><span>AMS v4 - Generated electronically from Report Master</span></div>`;
    amsPrintDocument(content, "Mobile Report", "landscape");
}

function amsMobileReportPopulateSites() {
    const sel = document.getElementById("mobReportSite");
    if (!sel) return;
    const prev = sel.value;
    const sites = (typeof amsActiveSiteNames === "function" ? amsActiveSiteNames() : []);
    const extra = [...new Set(amsMobileReportAllRows().map(r => r.site).filter(Boolean))]
        .filter(s => sites.indexOf(s) === -1)
        .sort();
    const all = [...sites, ...extra];
    sel.innerHTML = `<option value="">All</option>` + all.map(s => `<option value="${amsMobileReportEscape(s)}">${amsMobileReportEscape(s)}</option>`).join("");
    if (prev && all.indexOf(prev) !== -1) sel.value = prev;
}

function amsMobileReportInit() {
    if (!document.getElementById("panel-mobile")) return;
    const wire = (id, ev, fn) => {
        const el = document.getElementById(id);
        if (el) el.addEventListener(ev, fn);
    };
    wire("btnMobReportFilter", "click", amsMobileReportRenderTable);
    wire("mobReportSearch", "input", amsMobileReportRenderTable);
    wire("mobReportCategory", "change", amsMobileReportRenderTable);
    wire("mobReportSite", "change", amsMobileReportRenderTable);
    wire("mobReportFromDate", "change", amsMobileReportRenderTable);
    wire("mobReportToDate", "change", amsMobileReportRenderTable);
    wire("btnMobReportPrint", "click", amsMobileReportPrint);
    wire("btnMobReportCsv", "click", () => {
        if (typeof amsExportTableToCsv === "function") amsExportTableToCsv("Mobile_Report", document.getElementById("mobReportTable"));
    });
    wire("btnMobReportXls", "click", () => {
        if (typeof amsExportTableToXlsx === "function") amsExportTableToXlsx("Mobile_Report", document.getElementById("mobReportTable"));
    });
    amsMobileReportPopulateSites();
    amsMobileReportRenderTable();
}

function amsMobileReportRefresh() {
    if (!document.getElementById("panel-mobile")) return;
    amsMobileReportPopulateSites();
    amsMobileReportRenderTable();
}
/*-------------- End of the code ------------------------------------------------*/