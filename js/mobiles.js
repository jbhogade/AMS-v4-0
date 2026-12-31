/*==============================================================================
#-------------- Start Code for : MOBILE MASTER PAGE LOGIC (mobiles.js) ---------
#
#  PURPOSE   : All logic for Mobile Master - same lifecycle as Asset Master
#              (table, Smart IDs, Add/Edit, Assign/Edit Mobile Issue/Return,
#              Transfer, Not Working, Retire / Scrap, Replace, Swap, Mobile ID
#              Record, Import / Export / Template) against the separate `mobiles`
#              collection. Assign and Edit Mobile Issue can also issue a SIM.
#              Optional Model Number. Swap exchanges two phones with a required
#              Move/Keep SIM choice when either phone has a SIM.
#
#  PORT NOTE : Cloned from js/assets.js. AST_STATE.assets points at DUMMY_MOBILES
#              so this page never mixes records with Asset Master.
#------------------------------------------------------------------------------*/

/* =============================================================================
   1) IN-MEMORY STATE
   ===========================================================================*/
const AST_STATE = {
    assets: DUMMY_MOBILES, /* live reference - DUMMY_MOBILES is the DB-backed collection cache */
    editingId: null,      /* asset.id currently being edited/acted on (Add modal = null) */
    assignMode: null,     /* "assign" | "edit" - which action opened modalAssign */
    formCounters: {},     /* per-form sequence counters for generated form numbers */
    viewKey: null,        /* asset.id whose details are open in modalView */
    historyKey: null,     /* asset.id whose ID record is open in modalHistory */
    replAwaitingAdd: false, /* true while the Add Asset modal is open from the Replace modal */
    replOldKey: null,       /* asset.id of the asset being replaced while adding from Replace */
    replNewKey: null,       /* asset.id of the asset just added from the Replace modal */
};

/* Mobile list renders EVERY matching row at once (like the Employees master) -
   no pagination, no inner scroll frame. The page itself scrolls and the
   footer shows the record count ("Showing X of Y mobiles"). */

/* Employee view-model (shared with dummy-data.js) - read-only list, resolved by
   AMS ID so asset records link to employees consistently across the portal. */
function AMS_STATE_EMPLOYEES_REF() { return amsGetEmployeesForPortal(); }

/* =============================================================================
   2) ID GENERATORS (new assets only - the shared base/full-ID helpers live in
   dummy-data.js so Reports / Employee Master can reuse them too)
   ===========================================================================*/
function amsGenerateAmsAssetId(typeShort) {
    const now = new Date();
    const pad = n => String(n).padStart(2, "0");
    const ts = `${pad(now.getDate())}${pad(now.getMonth() + 1)}${String(now.getFullYear()).slice(2)}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
    /* max+1 within this type+timestamp. This ID is the stable key that links a
       SIM card to its mobile, so a count-based sequence that repeats an existing
       ID (two rows in one import / after a delete) would mis-link the SIM. */
    const prefix = `AMS-${typeShort}-${ts}-`;
    let maxSeq = 0;
    AST_STATE.assets.forEach(a => {
        const id = String(a.amsAssetId || "");
        if (id.indexOf(prefix) !== 0) return;
        const n = parseInt(id.slice(prefix.length), 10);
        if (!isNaN(n)) maxSeq = Math.max(maxSeq, n);
    });
    return `${prefix}${String(maxSeq + 1).padStart(6, "0")}`;
}

function amsGenerateDisplayId(typeShort) {
    /* max+1 (not count+1): after assets are deleted/retired a count-based
       sequence would reuse an existing ID and collide on the server's natural
       key (record_key), turning every later save into a 500. */
    let maxSeq = 0;
    AST_STATE.assets.forEach(a => {
        if (!a || !a.type || amsTypeShort(a.type) !== typeShort) return;
        const id = String(a.displayId || a.id || "");
        if (id.slice(0, typeShort.length) !== typeShort) return;
        const suffix = id.slice(typeShort.length);
        if (/^\d+$/.test(suffix)) maxSeq = Math.max(maxSeq, parseInt(suffix, 10));
    });
    return `${typeShort}${String(maxSeq + 1).padStart(5, "0")}`;
}

/* =============================================================================
   3) RENDER: ASSET TABLE
   ===========================================================================*/
const AST_STATUS_BADGE = {
    "In Store": "badge-blue", "Assigned": "badge-green", "In Repair": "badge-amber",
    "Transfer": "badge-blue", "Not Working": "badge-red", "Retired / Scrapped": "badge-red", "Replaced": "badge-grey",
};

function amsPopulateAssetFilters() {
    const assets = AST_STATE.assets || [];
    amsFillSelectOptions(document.getElementById("siteFilter"), "All Sites", amsUniqueSorted(assets.map(a => a.currentSite || a.site)));
}

function amsAssetTableGetters() {
    return {
        amsAssetId: a => a.amsAssetId || "",
        id: a => amsComputeFullId(a),
        type: a => a.type,
        make: a => `${a.make} ${a.model || ""}${a.modelNumber ? ` [${a.modelNumber}]` : ""}`,
        site: a => a.currentSite || a.site,
        status: a => a.status,
        assigned: a => {
            const e = a.assignedTo ? amsGetEmployeeByAmsId(a.assignedTo) : null;
            return e ? e.name : (a.assignedSubText || "");
        },
        warranty: a => a.warrantyEnd || "",
    };
}

function amsToolbarFilteredAssets() {
    const searchTerm = (document.getElementById("searchBox").value || "").toLowerCase();
    const statusFilterVal = (document.getElementById("statusFilter") || {}).value || "";
    const siteFilterVal = (document.getElementById("siteFilter") || {}).value || "";
    return (AST_STATE.assets || []).filter(a => {
        if (statusFilterVal && a.status !== statusFilterVal) return false;
        if (siteFilterVal && (a.currentSite || a.site) !== siteFilterVal) return false;
        if (!searchTerm) return true;
        return [a.id, a.type, a.make, a.model, a.modelNumber, a.serialNumber, a.imei1, a.imei2, a.batteryNo, a.chargerNo, a.simMobileNo].some(v => String(v || "").toLowerCase().includes(searchTerm));
    });
}

function renderAssetTable() {
    amsPopulateAssetFilters();
    const showAmsId = (typeof amsIsSupremeRoot === "function" && amsIsSupremeRoot());
    const filtered = amsToolbarFilteredAssets();
    const getters = amsAssetTableGetters();
    const colFiltered = amsFilterRows("assetTable", filtered, getters);
    const sortedFiltered = amsSortRows("assetTable", colFiltered, getters);

    const rows = sortedFiltered
        .map(a => {
            const fullId = amsComputeFullId(a);
            if (a.id !== fullId) a.id = fullId; /* keep the canonical id in sync with what's displayed - a stale seed id (e.g. from a department shortform that's since changed) would otherwise show one ID in the table but respond to handlers under a different one */
            const directEmp = a.assignedTo ? amsGetEmployeeByAmsId(a.assignedTo) : null;
            const subEmp = a.assignedToSubordinate ? amsGetEmployeeByAmsId(a.assignedToSubordinate) : null;
            const holderName = a.assignedToSubordinate ? (subEmp ? subEmp.name : a.assignedToSubordinate)
                : (a.assignedSubText ? a.assignedSubText : "");
            const assignedDisplay = directEmp
                ? `${amsEsc(directEmp.name)}${holderName ? ` &rarr; ${amsEsc(holderName)}` : ""}`
                : "-";
            const isTransferred = (a.currentSite || a.site) !== a.purchaseSite;

            return `<tr${amsAssetRowClass(a)}>
                ${showAmsId ? `<td class="mono-cell">${amsEsc(a.amsAssetId)}</td>` : ""}
                <td class="mono-cell"><a href="#" class="clickable-id" data-view-key="${amsEsc(a.id)}">${amsEsc(fullId)}</a></td>
                <td>${amsEsc(a.type)}</td>
                <td>${amsEsc(a.make)}${a.model ? ` (${amsEsc(a.model)})` : ""}${a.modelNumber ? ` [${amsEsc(a.modelNumber)}]` : ""}</td>
                <td>${amsEsc(a.currentSite || a.site)}${isTransferred ? ` <span class="badge badge-transfer">Transferred</span>` : ""}</td>
                <td class="status-cell"><span class="badge ${AST_STATUS_BADGE[a.status] || "badge-grey"}">${amsEsc(a.status)}</span>${amsExtraStatusBadgesHtml(a)}</td>
                <td>${assignedDisplay}</td>
                <td class="mono-cell warranty-cell">${amsFormatDate(a.warrantyEnd) || "-"} ${amsWarrantyBadgeHtml(a)}</td>
                <td class="actions-cell">
                    <button class="actions-trigger" data-actions-for="${amsEsc(a.id)}" title="Actions">Actions ${typeof amsUiIcon === "function" ? amsUiIcon("caret") : ""}</button>
                    <div class="actions-menu" id="menu-${amsEsc(a.id)}">
                        <button data-action="view" data-key="${amsEsc(a.id)}">View</button>
                        <button data-action="edit" data-key="${amsEsc(a.id)}">Edit</button>
                        <div class="menu-divider"></div>
                        <button data-action="assign" data-key="${amsEsc(a.id)}" ${(a.assignedTo || a.status === "Retired / Scrapped" || a.status === "Not Working") ? "disabled" : ""}>Assign</button>
                        <button data-action="editAssign" data-key="${amsEsc(a.id)}" ${(!a.assignedTo || a.status === "Retired / Scrapped" || a.status === "Not Working") ? "disabled" : ""}>Edit Mobile Issue</button>
                        <button data-action="return" data-key="${amsEsc(a.id)}" ${(!a.assignedTo || a.status === "Retired / Scrapped" || a.status === "Not Working") ? "disabled" : ""}>Return</button>
                        <button data-action="transfer" data-key="${amsEsc(a.id)}" ${(a.status === "Retired / Scrapped" || a.status === "Not Working") ? "disabled" : ""}>Transfer</button>
                        <div class="menu-divider"></div>
                        <button data-action="notworking" data-key="${amsEsc(a.id)}" ${a.status === "Retired / Scrapped" ? "disabled" : ""}>Not Working</button>
                         <button data-action="replace" data-key="${amsEsc(a.id)}" ${["Retired / Scrapped", "Replaced", "Not Working"].includes(a.status) ? "disabled" : ""}>Replace</button>
                         <button data-action="swap" data-key="${amsEsc(a.id)}" ${!(a.status === "Assigned" || a.status === "In Store") ? "disabled" : ""}>Swap</button>
                         <button class="danger-item" data-action="retire" data-key="${amsEsc(a.id)}" ${a.status === "Retired / Scrapped" ? "disabled" : ""}>Retire / Scrap</button>
                         <div class="menu-divider"></div>
                         <button data-action="printIssue" data-key="${amsEsc(a.id)}" ${a.status !== "Assigned" ? "disabled" : ""} title="${a.status !== "Assigned" ? "Only available for currently Assigned mobiles" : "Print this employee's Mobile Issue Form"}">Mobile Issue Form</button>
                         <button data-action="history" data-key="${amsEsc(a.id)}">Mobile ID Record</button>
                    </div>
                </td>
            </tr>`;
        });

    const headExtra = showAmsId ? amsSortableTh("assetTable", "amsAssetId", "AMS Mobile ID") : "";
    const filterKeys = showAmsId
        ? ["amsAssetId", "id", "type", "make", "site", "status", "assigned", "warranty", ""]
        : ["id", "type", "make", "site", "status", "assigned", "warranty", ""];
    const totalMatches = colFiltered.length;
    document.getElementById("assetTable").innerHTML = `
        <thead><tr>
            ${headExtra}
            ${amsSortableTh("assetTable", "id", "Mobile ID")}
            ${amsSortableTh("assetTable", "type", "Type")}
            ${amsSortableTh("assetTable", "make", "Make / Model")}
            ${amsSortableTh("assetTable", "site", "Current Site")}
            ${amsSortableTh("assetTable", "status", "Status")}
            ${amsSortableTh("assetTable", "assigned", "Assigned To")}
            ${amsSortableTh("assetTable", "warranty", "Warranty End")}
            <th></th>
        </tr>${amsFilterHeadRow("assetTable", filterKeys)}</thead>
        <tbody>${rows.join("") || `<tr><td colspan="9" class="empty-note" style="text-align:center;padding:28px;">No mobiles found</td></tr>`}</tbody>`;
    if (typeof amsFilterRestoreFocus === "function") amsFilterRestoreFocus("assetTable");
    if (typeof amsRefreshFreezePanes === "function") amsRefreshFreezePanes();

    const footer = document.getElementById("assetTableFooter");
    if (footer) {
        footer.innerHTML = totalMatches > 0
            ? `<span>Showing ${totalMatches} of ${totalMatches} mobiles</span>`
            : "";
    }

    renderAssetStockSummary();
}

/* =============================================================================
   4) STOCK SUMMARY (Total Stock / In Stock / Used - always reflects the FULL
   asset list, ignoring the table's own search/status filter. Lives on Asset
   Master itself, not Dashboard.)
   ===========================================================================*/
/* "In Stock" = unassigned and not Retired/Scrapped or Not Working - the same
   eligibility rule the Assign picker uses elsewhere. In practice that's In Store,
   Replaced-back-to-stock, and any in-transit Transfer asset. A Replaced unit
   that was written off because it was Not Working / Damaged / Faulty is counted
   in "Retired/Scrapped + Not Working" instead, and is never stock. */
function amsIsInStockAsset(a) {
    return amsIsInStockAssetItem(a);
}

function renderAssetStockSummary() {
    const assets = AST_STATE.assets;
    const total = assets.length;
    const isWrittenOff = (a) => amsIsWrittenOffAsset(a);
    const inStock = assets.filter(amsIsInStockAsset).length;
    const writtenOff = assets.filter(isWrittenOff).length;
    const used = total - inStock - writtenOff; /* Assigned + In Repair - whoever currently holds it */

    const tiles = [
        { label: "Total Stock (Mobiles)", value: total, cls: "" },
        { label: "In Stock", value: inStock, cls: "accent-success" },
        { label: "Used / In Use", value: used, cls: "accent-warning" },
        { label: "Retired/Scrapped + Not Working", value: writtenOff, cls: writtenOff > 0 ? "accent-danger" : "" },
    ];
    document.getElementById("assetStockSummary").innerHTML = tiles.map(t => `
        <div class="stat-card ${t.cls}">
            <div class="stat-value">${t.value}</div>
            <div class="stat-label">${t.label}</div>
        </div>`).join("");

    const types = [...new Set(assets.map(a => a.type))].sort();
    const pct = (n, total) => total ? Math.max(0, Math.round(n / total * 100)) : 0;
    const typeRows = types.map(type => {
        const items = assets.filter(a => a.type === type);
        const t = items.length;
        const inS = items.filter(amsIsInStockAsset).length;
        const w = items.filter(isWrittenOff).length;
        const u = t - inS - w;
        const bar = `<div class="stock-bar">` +
            `<div class="stock-bar-seg seg-in" style="width:${pct(inS, t)}%" title="In Stock: ${inS}"></div>` +
            `<div class="stock-bar-seg seg-used" style="width:${pct(u, t)}%" title="Used / In Use: ${u}"></div>` +
            `<div class="stock-bar-seg seg-off" style="width:${pct(w, t)}%" title="Retired / Not Working: ${w}"></div>` +
            `</div>`;
        return `<tr><td><strong>${amsEsc(type)}</strong></td><td class="stock-chart-cell">${bar}</td>` +
            `<td class="num">${t}</td><td class="num">${inS}</td><td class="num">${u}</td><td class="num">${w}</td></tr>`;
    }).join("");
    document.getElementById("assetStockByTypeTable").innerHTML = `
        <thead><tr>
            <th>Mobile Type</th><th>Stock split (bar = share of total)</th>
            <th>Total</th><th><span class="legend-dot in"></span>In Stock</th>
            <th><span class="legend-dot used"></span>Used</th><th><span class="legend-dot off"></span>Retired / Not Working</th>
        </tr></thead>
        <tbody>${typeRows || `<tr><td colspan="6" class="empty-note" style="text-align:center;padding:14px;">No mobiles yet</td></tr>`}</tbody>`;
}

/* =============================================================================
   5) ACTIONS DROPDOWN OPEN/CLOSE + ROW ACTION DELEGATION
   ===========================================================================*/
/* Row-menu helpers - prefer the shared viewport-anchored helpers from
   js/layout.js, but fall back to the classic open/close so the menus still
   work even if an older (cached) layout.js is loaded. */
function amsOpenRowMenu(trigger, menu) {
    if (typeof amsDropdownOpen === "function") { amsDropdownOpen(trigger, menu); return; }
    document.querySelectorAll(".actions-menu.open").forEach(m => m.classList.remove("open"));
    menu.classList.add("open");
    /* Viewport-anchored fallback (mirrors amsDropdownOpen): even with a stale
       cached layout.js the menu opens right under its trigger instead of
       floating absolute inside (and being clipped by) the table's scroll
       container. */
    const r = trigger.getBoundingClientRect();
    const mw = menu.offsetWidth || 200;
    const mh = menu.offsetHeight || 320;
    menu.style.position = "fixed";
    menu.style.right = "auto";
    menu.style.top = "auto";
    menu.style.zIndex = "500";
    let left = r.right - mw;
    if (left < 8) left = Math.max(8, r.left);
    if (left + mw > window.innerWidth - 8) left = window.innerWidth - mw - 8;
    let top = r.bottom + 6;
    if (top + mh > window.innerHeight - 8) { top = r.top - mh - 6; if (top < 8) top = 8; }
    menu.style.left = left + "px";
    menu.style.top = top + "px";
    menu.style.width = mw + "px";
}
function amsCloseRowMenus() {
    if (typeof amsDropdownClose === "function") { amsDropdownClose(); return; }
    document.querySelectorAll(".actions-menu.open").forEach(m => {
        m.classList.remove("open");
        m.style.position = ""; m.style.left = ""; m.style.top = "";
        m.style.right = ""; m.style.width = ""; m.style.zIndex = "";
    });
}

function amsCloseAllMenus() {
    amsCloseRowMenus();
}

function amsCloseAllQuickAdd() {
    document.querySelectorAll(".quickadd-popover.open").forEach(p => p.classList.remove("open"));
}

function amsWireRowActions() {
    document.addEventListener("click", (e) => {
        const trigger = e.target.closest("[data-actions-for]");
        if (trigger) {
            const key = trigger.getAttribute("data-actions-for");
            const menu = document.getElementById(`menu-${key}`);
            const wasOpen = menu.classList.contains("open");
            amsCloseAllMenus();
            if (!wasOpen) {
                amsOpenRowMenu(trigger, menu);
            }
            return;
        }
        if (!e.target.closest(".actions-menu")) amsCloseAllMenus();
    });

    document.addEventListener("click", (e) => {
        const idLink = e.target.closest("[data-view-key]");
        if (idLink) { e.preventDefault(); amsOpenViewModal(idLink.getAttribute("data-view-key")); return; }

        const btn = e.target.closest("[data-action]");
        if (!btn) return;
        const action = btn.getAttribute("data-action");
        const key = btn.getAttribute("data-key");
        amsCloseAllMenus();

        if (action === "view") amsOpenViewModal(key);
        else if (action === "edit") amsOpenEditModal(key);
        else if (action === "assign") amsOpenAssignModal(key, "assign");
        else if (action === "editAssign") amsOpenAssignModal(key, "edit");
        else if (action === "return") amsReturnAsset(key);
        else if (action === "transfer") amsOpenTransferModal(key);
        else if (action === "notworking") amsMarkNotWorking(key);
        else if (action === "replace") amsOpenReplaceModal(key);
        else if (action === "swap") amsOpenSwapModal(key);
        else if (action === "retire") amsRetireAsset(key);
        else if (action === "printIssue") amsPrintAssetIssueForm(key);
        else if (action === "history") amsOpenHistoryModal(key);
    });
}

/* =============================================================================
   6) MODAL OPEN / CLOSE HELPERS (v4-0 .modal-overlay pattern)
   ===========================================================================*/
function amsOpenModal(id) { document.getElementById(id).classList.add("open"); }
function amsCloseModal(id) { document.getElementById(id).classList.remove("open"); }

/* =============================================================================
   7) POPULATE FORM DROPDOWNS (Type / Category / Make / Sites / Status)
   ===========================================================================*/
function amsPageKind() { return "Mobiles"; }

function amsPopulateAssetDropdowns(selected) {
    selected = selected || {};
    const catEl = document.getElementById("fCategory");
    const typeEl = document.getElementById("fType");
    amsFillCategorySelect(catEl, amsPageKind(), selected.category || catEl.value);
    const category = catEl.value;
    amsFillTypeSelect(typeEl, amsPageKind(), category, selected.type || typeEl.value);
    amsFillMakeSelect(document.getElementById("fMake"), typeEl.value, selected.make || document.getElementById("fMake").value);
    const siteOptions = amsActiveSiteNames().map(s => `<option value="${amsEsc(s)}">${amsEsc(s)}</option>`).join("");
    document.getElementById("fPurchaseSite").innerHTML = siteOptions;
    document.getElementById("fCurrentSite").innerHTML = siteOptions;
    document.getElementById("fStatus").innerHTML = AMS_ASSET_STATUS_OPTIONS.map(s => `<option value="${amsEsc(s)}">${amsEsc(s)}</option>`).join("");
    if (typeof amsPopulateVendorSelects === "function") amsPopulateVendorSelects();
}

/* =============================================================================
   8) AMS ASSET ID PREVIEW (live, in the Add/Edit form)
   ===========================================================================*/
function amsUpdateAssetIdPreview() {
    const typeShort = amsTypeShort(document.getElementById("fType").value);
    const preview = AST_STATE.editingId
        ? AST_STATE.assets.find(a => a.id === AST_STATE.editingId).amsAssetId
        : amsGenerateAmsAssetId(typeShort);
    document.getElementById("amsAssetIdPreview").textContent = preview;
}

/* =============================================================================
   9) QUICK-ADD (+) POPOVERS: Type / Category / Make / Purchase Site / Current Site
      + the Replace modal's own Make / Purchase Site / Current Site versions
   ===========================================================================*/
const AMS_QA_POPOVER_ID = {
    type: "qaPopoverType", category: "qaPopoverCategory", make: "qaPopoverMake", purchaseSite: "qaPopoverPurchaseSite", currentSite: "qaPopoverCurrentSite",
};

function amsWireQuickAddPopovers() {
    document.querySelectorAll("[data-quickadd]").forEach(btn => {
        btn.addEventListener("click", (e) => {
            e.stopPropagation();
            const popover = document.getElementById(AMS_QA_POPOVER_ID[btn.getAttribute("data-quickadd")]);
            if (!popover) return;
            const wasOpen = popover.classList.contains("open");
            amsCloseAllQuickAdd();
            if (!wasOpen) popover.classList.add("open");
        });
    });
    document.querySelectorAll("[data-qa-cancel]").forEach(btn => btn.addEventListener("click", () => amsCloseAllQuickAdd()));
    document.addEventListener("click", (e) => {
        if (!e.target.closest(".quickadd-popover") && !e.target.closest("[data-quickadd]")) amsCloseAllQuickAdd();
    });

    /* ---- Save: new Asset Type ---- */
    const qaTypeSave = document.querySelector('[data-qa-save="type"]');
    if (qaTypeSave) qaTypeSave.addEventListener("click", () => {
        const name = document.getElementById("qaTypeName").value.trim();
        const shortform = document.getElementById("qaTypeShort").value.trim().toUpperCase();
        const category = document.getElementById("fCategory").value;
        if (!category) { alert("Select a Category first."); return; }
        if (!name || !shortform) { alert("Enter both Mobile Type Name and Shortform."); return; }
        const added = amsQuickAddAssetType(name, shortform, category);
        if (!added) { alert("This Mobile Type already exists."); return; }
        amsPopulateAssetDropdowns({ category, type: added, make: "" });
        amsUpdateAssetIdPreview();
        document.getElementById("qaTypeName").value = ""; document.getElementById("qaTypeShort").value = "";
        amsCloseAllQuickAdd();
    });

    /* ---- Save: new Asset Category ---- */
    const qaCategorySave = document.querySelector('[data-qa-save="category"]');
    if (qaCategorySave) qaCategorySave.addEventListener("click", () => {
        const name = document.getElementById("qaCategoryName").value.trim();
        if (!name) { alert("Enter a Category name."); return; }
        const added = amsQuickAddCategory(name, amsPageKind());
        if (!added) { alert("This Category already exists."); return; }
        amsPopulateAssetDropdowns({ category: added, type: "", make: "" });
        amsUpdateAssetIdPreview();
        document.getElementById("qaCategoryName").value = "";
        amsCloseAllQuickAdd();
    });

    /* ---- Save: new Asset Make ---- */
    const qaMakeSave = document.querySelector('[data-qa-save="make"]');
    if (qaMakeSave) qaMakeSave.addEventListener("click", () => {
        const name = document.getElementById("qaMakeName").value.trim();
        const assetType = document.getElementById("fType").value;
        if (!assetType) { alert("Select a Mobile Type first."); return; }
        if (!name) { alert("Enter a Make/Brand name."); return; }
        const added = amsQuickAddMake(name, assetType);
        if (!added) { alert("This Make already exists for this Mobile Type."); return; }
        amsFillMakeSelect(document.getElementById("fMake"), assetType, added);
        document.getElementById("qaMakeName").value = "";
        amsCloseAllQuickAdd();
    });

    /* ---- Save: new Site (shared by Purchase Site AND Current Site dropdowns) ---- */
    function amsQuickAddSite(targetFieldId, nameInputId, shortInputId) {
        const name = document.getElementById(nameInputId).value.trim();
        const shortform = document.getElementById(shortInputId).value.trim().toUpperCase();
        if (!name || !shortform) { alert("Enter both Site Name and Shortform."); return; }
        if (AMS_DUMMY_SITES.some(s => s.name.toLowerCase() === name.toLowerCase())) { alert("This Site already exists."); return; }
        AMS_DUMMY_SITES.push({ name, shortform, address: "", active: true }); /* same array Site Master manages */
        amsDbSaveAsync("sites");
        amsPopulateAssetDropdowns(); /* refreshes BOTH Purchase Site and Current Site dropdowns */
        document.getElementById(targetFieldId).value = name;
        document.getElementById(nameInputId).value = ""; document.getElementById(shortInputId).value = "";
        amsCloseAllQuickAdd();
    }
    const qaPurchaseSave = document.querySelector('[data-qa-save="purchaseSite"]');
    if (qaPurchaseSave) qaPurchaseSave.addEventListener("click", () => amsQuickAddSite("fPurchaseSite", "qaPurchaseSiteName", "qaPurchaseSiteShort"));
    const qaCurrentSave = document.querySelector('[data-qa-save="currentSite"]');
    if (qaCurrentSave) qaCurrentSave.addEventListener("click", () => amsQuickAddSite("fCurrentSite", "qaCurrentSiteName", "qaCurrentSiteShort"));
}

/* =============================================================================
   10) ACCESSORIES CHECKLIST RENDERER + QUICK-ADD (Assign/Edit Mobile Issue/Replace)
   ===========================================================================*/
function amsRenderAccessoriesChecklist(containerId, assetType, selected) {
    const options = amsGetAccessoryOptions(assetType);
    const container = document.getElementById(containerId);
    if (!container) return;
    const selectedSet = new Set((selected || []).map(v => String(v)));
    container.innerHTML = options.length
        ? options.map((opt, i) => `<label><input type="checkbox" class="acc-check" value="${amsEsc(opt)}" id="${containerId}-${i}"${selectedSet.has(opt) ? " checked" : ""}> ${amsEsc(opt)}</label>`).join("")
        : `<div class="no-accessories">No common accessories defined for this asset type yet - use the + button above to add one</div>`;
}

function amsGetCheckedAccessories(containerId) {
    return [...document.querySelectorAll(`#${containerId} .acc-check:checked`)].map(c => c.value);
}

/* Wires the "+" quick-add button next to an accessories checklist so a missing
   accessory can be added straight into the shared Accessory Master without
   leaving this modal - the new option shows up (pre-checked) immediately. */
function amsWireAccessoryQuickAdd(containerId, getAssetType) {
    const btn = document.querySelector(`[data-acc-quickadd="${containerId}"]`);
    const popover = document.getElementById(`accQaPopover-${containerId}`);
    const input = document.getElementById(`accQaInput-${containerId}`);
    if (!btn || !popover || !input) return;
    btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const isOpen = popover.classList.toggle("open");
        if (isOpen) { input.value = ""; input.focus(); }
    });
    const cancelBtn = document.querySelector(`[data-acc-qa-cancel="${containerId}"]`);
    if (cancelBtn) cancelBtn.addEventListener("click", () => popover.classList.remove("open"));
    const saveBtn = document.querySelector(`[data-acc-qa-save="${containerId}"]`);
    if (saveBtn) saveBtn.addEventListener("click", () => {
        const assetType = getAssetType();
        if (!assetType) { alert("Select a Mobile Type first."); return; }
        const added = amsQuickAddAccessory(input.value, assetType);
        if (!added) { alert("Enter a name - or it may already be in the list for this Mobile Type."); return; }
        popover.classList.remove("open");
        const stillChecked = amsGetCheckedAccessories(containerId);
        amsRenderAccessoriesChecklist(containerId, assetType, stillChecked);
        const newBox = [...document.querySelectorAll(`#${containerId} .acc-check`)].find(c => c.value === added);
        if (newBox) newBox.checked = true; /* auto-check it - that's presumably why it was just added */
    });
}

function amsWireAccessoryAndDeptQuickAdds() {
    amsWireAccessoryQuickAdd("assignAccessories", () => {
        const a = AST_STATE.assets.find(x => x.id === AST_STATE.editingId);
        return a ? a.type : "";
    });
    /* Replace modal - accessories are recorded against the replacement mobile. */
    amsWireAccessoryQuickAdd("replAccessories", () => {
        const sel = document.getElementById("replSourceAsset");
    const newAsset = sel && sel.value && sel.value !== AMS_REPLACE_NO_OLD_RECORD ? AST_STATE.assets.find(x => x.id === sel.value) : null;
        if (newAsset && newAsset.type) return newAsset.type;
        const old = AST_STATE.assets.find(x => x.id === AST_STATE.editingId);
        return old ? old.type : "";
    });
    /* Swap modal - accessories are recorded against the mobile the original holder receives. */
    amsWireAccessoryQuickAdd("swapAccessories", () => {
        const sel = document.getElementById("swapTargetMobile");
        const tgt = sel && sel.value ? AST_STATE.assets.find(x => x.id === sel.value) : null;
        if (tgt && tgt.type) return tgt.type;
        const src = AST_STATE.assets.find(x => x.id === AST_STATE.editingId);
        return src ? src.type : "";
    });
}

/* =============================================================================
   11) QUICK-ADD EMPLOYEE (inline, replaces v3-3's iframe embed - writes through
   the shared addEmployee() helper so the AMS ID is generated in one place)
   ===========================================================================*/
let AST_QUICKADD_EMP_TARGET = null; /* which select ("assignDirectEmp" / "assignSubEmp") to fill once saved */

function amsOpenAddEmployeeModal(targetSelectId) {
    AST_QUICKADD_EMP_TARGET = targetSelectId;
    const deptUnion = AMS_DUMMY_DEPARTMENTS.map(d => ({ name: d.name, short: d.shortform || d.short }));
    deptUnion.sort((a, b) => amsSortAlpha(a.name, b.name));
    const desigUnion = AMS_DESIGNATION_OPTIONS.map(d => d.name).filter(Boolean);
    desigUnion.sort(amsSortAlpha);
    document.getElementById("qaEmpDept").innerHTML = deptUnion.map(d => `<option value="${amsEsc(d.name)}">${amsEsc(d.name)}</option>`).join("");
    document.getElementById("qaEmpDesigList").innerHTML = desigUnion.map(d => `<option value="${amsEsc(d)}"></option>`).join("");
    document.getElementById("qaEmpName").value = "";
    document.getElementById("qaEmpDesig").value = "";
    hideFormError("quickadd-emp-error");
    amsOpenModal("modalQuickAddEmp");
}

function amsSaveQuickAddEmployee() {
    const data = {
        empId: "EMP-000001", /* placeholder - real IDs come from the Employee Master */
        name: document.getElementById("qaEmpName").value.trim().replace(/\s+/g, " "),
        department: document.getElementById("qaEmpDept").value,
        designation: document.getElementById("qaEmpDesig").value.trim(),
    };
    if (!data.name || !data.designation) {
        showFormError("quickadd-emp-error", "Please fill in Full Name and Designation (Department is pre-selected).");
        return;
    }
    const emp = addEmployee(data);

    /* Refresh both employee dropdowns (rebuilding resets whichever dropdown ISN'T
       the current target, so capture both current values and restore them). */
    const directVal = document.getElementById("assignDirectEmp").value;
    const subVal = document.getElementById("assignSubEmp").value;
    amsPopulateEmpDropdowns();
    document.getElementById("assignDirectEmp").value = AST_QUICKADD_EMP_TARGET === "assignDirectEmp" ? emp.amsId : directVal;
    document.getElementById("assignSubEmp").value = AST_QUICKADD_EMP_TARGET === "assignSubEmp" ? emp.amsId : subVal;

    /* If a free-text "Other" subordinate was typed, picking a real employee now
       replaces it - hide the free-text input again. */
    if (AST_QUICKADD_EMP_TARGET === "assignSubEmp") {
        const subTextEl = document.getElementById("assignSubText");
        if (subTextEl) { subTextEl.value = ""; subTextEl.style.display = "none"; }
    }

    amsCloseModal("modalQuickAddEmp");
    amsNotify(`Employee added: ${getEmployeeFullName(emp)} (${emp.amsId})`, "success");
}

/* =============================================================================
   12) ADD / EDIT ASSET MODAL
   ===========================================================================*/
function amsEditingMobile() {
    return AST_STATE.editingId ? AST_STATE.assets.find(x => x.id === AST_STATE.editingId) : null;
}

function amsSimChoiceTaken(simNumber, exceptMobile) {
    const num = String(simNumber || "0").trim();
    if (!num || num === "0" || num === "__personal__") return false;
    const s = typeof amsFindSimByMobileNumber === "function" ? amsFindSimByMobileNumber(num) : null;
    if (s && typeof amsSimTakenByOtherMobile === "function") return amsSimTakenByOtherMobile(s, exceptMobile);
    const exceptKey = exceptMobile && typeof amsMobileStableId === "function" ? amsMobileStableId(exceptMobile) : "";
    return (AST_STATE.assets || []).some(m => {
        if (!m || m === exceptMobile) return false;
        if (exceptKey && (m.amsAssetId === exceptKey || m.id === exceptKey || m.displayId === exceptKey)) return false;
        return String(m.simMobileNo || "0").trim() === num;
    });
}

function amsPopulateSimMobileSelect(selected) {
    const sel = document.getElementById("fSimMobileNo");
    if (!sel) return;
    const current = (selected === undefined || selected === null || selected === "") ? "0" : String(selected);
    const sims = ((typeof AMS_DUMMY_SIM_CARDS !== "undefined") ? AMS_DUMMY_SIM_CARDS : []).slice()
        .sort((a, b) => amsSortAlpha(a.mobileNumber, b.mobileNumber));
    const exceptMobile = amsEditingMobile();
    const opts = [
        `<option value="__personal__">Personal SIM Card</option>`,
        `<option value="0">0 (None)</option>`
    ];
    const seen = new Set(["0", "__personal__"]);
    sims.forEach(s => {
        if (s.status === "Retired") return;
        const num = String(s.mobileNumber || "").trim();
        if (!num || seen.has(num)) return;
        if (typeof amsSimTakenByOtherMobile === "function" && amsSimTakenByOtherMobile(s, exceptMobile)) return;
        seen.add(num);
        const bits = [num];
        if (s.simId) bits.push(s.simId);
        if (s.operator) bits.push(s.operator);
        opts.push(`<option value="${amsEsc(num)}">${amsEsc(bits.join(" · "))}</option>`);
    });
    if (current !== "0" && current !== "__personal__" && !seen.has(current)) {
        opts.push(`<option value="${amsEsc(current)}">${amsEsc(current)}</option>`);
    }
    sel.innerHTML = opts.join("");
    sel.value = current;
    if (sel.value !== current) sel.value = (current === "__personal__") ? "__personal__" : "0";
}

function amsReadMobileExtraFields() {
    const simEl = document.getElementById("fSimMobileNo");
    return {
        imei1: (document.getElementById("fImei1").value || "").trim(),
        imei2: (document.getElementById("fImei2").value || "").trim(),
        batteryNo: (document.getElementById("fBatteryNo").value || "").trim(),
        chargerNo: (document.getElementById("fChargerNo").value || "").trim(),
        simMobileNo: (simEl && simEl.value) ? simEl.value : "0",
    };
}

function amsOpenAddModal() {
    AST_STATE.editingId = null;
    document.getElementById("formModalTitle").textContent = "Add Mobile";
    document.getElementById("assetForm").reset();
    amsPopulateAssetDropdowns();
    amsPopulateSimMobileSelect("0");
    document.getElementById("fAssetId").value = "";
    document.getElementById("fAssetId").placeholder = amsGenerateDisplayId(amsTypeShort(document.getElementById("fType").value)) + " (leave blank to use this)";
    document.getElementById("fStatus").value = "In Store";
    amsUpdateAssetIdPreview();
    amsOpenModal("modalForm");
}

function amsOpenEditModal(key) {
    const a = AST_STATE.assets.find(x => x.id === key);
    if (!a) return;
    AST_STATE.editingId = key;
    document.getElementById("formModalTitle").textContent = "Edit Mobile";
    amsPopulateAssetDropdowns({ category: a.category || "", type: a.type, make: a.make });
    amsPopulateSimMobileSelect(a.simMobileNo || "0");

    document.getElementById("fAssetId").value = amsBaseDisplayId(a);
    document.getElementById("fName").value = a.name || "";
    document.getElementById("fModel").value = a.model || "";
    const fModelNumber = document.getElementById("fModelNumber");
    if (fModelNumber) fModelNumber.value = a.modelNumber || "";
    amsSetSelectValue("fPurchaseSite", a.purchaseSite || "");
    amsSetSelectValue("fCurrentSite", a.currentSite || a.site || "");
    document.getElementById("fSerial").value = a.serialNumber || "";
    document.getElementById("fImei1").value = a.imei1 || "";
    document.getElementById("fImei2").value = a.imei2 || "";
    document.getElementById("fBatteryNo").value = a.batteryNo || "";
    document.getElementById("fChargerNo").value = a.chargerNo || "";
    amsSetDateInput("fPurchaseDate", a.purchaseDate);
    amsSetDateInput("fWarrantyEnd", a.warrantyEnd);
    amsSetVendorSelectValue("fVendor", a.vendor || "");
    document.getElementById("fCost").value = a.purchaseCost || "";
    document.getElementById("fRemarks").value = a.remarks || "";
    amsSetSelectValue("fStatus", a.status);
    amsUpdateAssetIdPreview();
    amsOpenModal("modalForm");
}

function amsSubmitAssetForm(e) {
    e.preventDefault();
    if (typeof amsGuardViewOnlyWrite === "function" && amsGuardViewOnlyWrite()) return;
    const typeShort = amsTypeShort(document.getElementById("fType").value);
    let displayId = document.getElementById("fAssetId").value.trim();
    const isLegacyId = !!displayId; /* any manually-entered ID is treated as legacy/custom format */
    if (!displayId) displayId = amsGenerateDisplayId(typeShort);

    const values = {
        type: document.getElementById("fType").value,
        category: document.getElementById("fCategory").value,
        make: document.getElementById("fMake").value,
        name: document.getElementById("fName").value.trim(),
        model: document.getElementById("fModel").value.trim(),
        modelNumber: ((document.getElementById("fModelNumber") || {}).value || "").trim(),
        purchaseSite: document.getElementById("fPurchaseSite").value,
        currentSite: document.getElementById("fCurrentSite").value,
        serialNumber: document.getElementById("fSerial").value.trim(),
        purchaseDate: document.getElementById("fPurchaseDate").value,
        warrantyEnd: document.getElementById("fWarrantyEnd").value,
        vendor: document.getElementById("fVendor").value.trim(),
        purchaseCost: document.getElementById("fCost").value.trim(),
        remarks: document.getElementById("fRemarks").value.trim(),
        ...amsReadMobileExtraFields(),
    };
    const statusVal = document.getElementById("fStatus").value;
    if (amsSimChoiceTaken(values.simMobileNo, amsEditingMobile())) {
        alert("That SIM Card is already linked to another mobile. Choose a different number or None.");
        return;
    }

    if (AST_STATE.editingId) {
        const a = AST_STATE.assets.find(x => x.id === AST_STATE.editingId);
        if (!a) return;
        Object.assign(a, values);
        a.site = values.currentSite; /* keep legacy alias in sync */
        a.status = statusVal;
        if (["Transfer", "Not Working", "Retired / Scrapped", "Replaced"].includes(statusVal)) {
             if (typeof amsUnlinkMobileSim === "function" && amsUnlinkMobileSim(a, false)) amsDbSaveAsync("simCards");
             a.assignedTo = null; a.assignedToSubordinate = null; a.assignedSubText = null; a.assignedDepartment = null; a.assignedDeptText = null; a.usageNote = null; a.dept = "";
        }
        a.id = amsComputeFullId(a); /* site/status/assignment may have changed - recompute display */
        if (!["Transfer", "Not Working", "Retired / Scrapped", "Replaced"].includes(statusVal)
            && typeof amsSyncMobileToSimNumber === "function") {
            if (amsSyncMobileToSimNumber(a, a.simMobileNo, a.assignedTo)) amsDbSaveAsync("simCards");
        }
        amsNotify(`Mobile updated: ${a.id}`, "info");
    } else {
        const asset = {
            amsAssetId: amsGenerateAmsAssetId(typeShort),
            displayId, isLegacyId, id: displayId,
            ...values, site: values.currentSite,
            status: statusVal, dept: "", assignedTo: null, assignedToSubordinate: null,
            history: [{ date: new Date().toISOString().slice(0, 10), action: "Added to Inventory", empId: "", empName: "", empDept: "", assetIdFull: displayId, statusLabel: statusVal }],
        };
        AST_STATE.assets.push(asset);
        if (AST_STATE.replAwaitingAdd) AST_STATE.replNewKey = asset.id;
        if (typeof amsSyncMobileToSimNumber === "function") {
            if (amsSyncMobileToSimNumber(asset, asset.simMobileNo, asset.assignedTo)) amsDbSaveAsync("simCards");
        }
        amsNotify(`Mobile added: ${displayId} (${asset.type})`, "success");
    }

    amsCloseModal("modalForm");
    amsDbSaveAsync("mobiles");
    renderAssetTable();
    if (AST_STATE.replAwaitingAdd) amsResumeReplaceAfterAdd();
}

/* =============================================================================
   13) VIEW ASSET MODAL
   ===========================================================================*/
function amsOpenViewModal(key) {
    const a = AST_STATE.assets.find(x => x.id === key);
    if (!a) return;
    AST_STATE.viewKey = key;
    const showAmsId = (typeof amsIsSupremeRoot === "function" && amsIsSupremeRoot());
    const directEmp = a.assignedTo ? amsGetEmployeeByAmsId(a.assignedTo) : null;
    const subEmp = a.assignedToSubordinate ? amsGetEmployeeByAmsId(a.assignedToSubordinate) : null;

    document.getElementById("viewModalBody").innerHTML = `
        ${showAmsId ? `<div class="detail-row"><span class="detail-label">AMS Mobile ID</span><span class="detail-value mono-cell">${amsEsc(a.amsAssetId)}</span></div>` : ""}
        <div class="detail-row"><span class="detail-label">Mobile ID (Full)</span><span class="detail-value mono-cell">${amsEsc(amsComputeFullId(a))}</span></div>
        <div class="detail-row"><span class="detail-label">Type / Make / Model</span><span class="detail-value">${amsEsc(a.type)} - ${amsEsc(a.make)} ${amsEsc(a.model)}</span></div>
        <div class="detail-row"><span class="detail-label">Model Number</span><span class="detail-value">${amsEsc(a.modelNumber) || "-"}</span></div>
        <div class="detail-row"><span class="detail-label">Category</span><span class="detail-value">${amsEsc(a.category) || "-"}</span></div>
        <div class="detail-row"><span class="detail-label">Mobile Name</span><span class="detail-value">${amsEsc(a.name) || "-"}</span></div>
        <div class="detail-row"><span class="detail-label">Serial Number</span><span class="detail-value mono-cell">${amsEsc(a.serialNumber) || "-"}</span></div>
        <div class="detail-row"><span class="detail-label">IMEI No 1</span><span class="detail-value mono-cell">${amsEsc(a.imei1) || "-"}</span></div>
        <div class="detail-row"><span class="detail-label">IMEI No 2</span><span class="detail-value mono-cell">${amsEsc(a.imei2) || "-"}</span></div>
        <div class="detail-row"><span class="detail-label">Battery No</span><span class="detail-value mono-cell">${amsEsc(a.batteryNo) || "-"}</span></div>
        <div class="detail-row"><span class="detail-label">Charger No</span><span class="detail-value mono-cell">${amsEsc(a.chargerNo) || "-"}</span></div>
        <div class="detail-row"><span class="detail-label">Mobile No (SIM Card)</span><span class="detail-value mono-cell">${amsEsc(typeof amsFormatMobileSimNo === "function" ? amsFormatMobileSimNo(a.simMobileNo) : (a.simMobileNo || "0"))}</span></div>
        <div class="detail-row"><span class="detail-label">Purchase Site</span><span class="detail-value">${amsEsc(a.purchaseSite)}</span></div>
        <div class="detail-row"><span class="detail-label">Current Site</span><span class="detail-value">${amsEsc(a.currentSite || a.site)}</span></div>
        <div class="detail-row"><span class="detail-label">Purchase Date</span><span class="detail-value">${amsFormatDate(a.purchaseDate) || "-"}</span></div>
        <div class="detail-row"><span class="detail-label">Issue Date</span><span class="detail-value">${amsFormatDate(a.issueDate) || "-"}</span></div>
        <div class="detail-row"><span class="detail-label">Warranty End</span><span class="detail-value">${amsFormatDate(a.warrantyEnd) || "-"} ${amsWarrantyBadgeHtml(a)}</span></div>
        <div class="detail-row"><span class="detail-label">Status</span><span class="detail-value"><span class="badge ${AST_STATUS_BADGE[a.status] || "badge-grey"}">${amsEsc(a.status)}</span>${amsExtraStatusBadgesHtml(a)}</span></div>
        <div class="detail-row"><span class="detail-label">Assigned To (Direct)</span><span class="detail-value">${directEmp ? amsEsc(directEmp.name) + " (" + amsEsc(amsGetEmployeeDisplayId(directEmp)) + ")" : "-"}</span></div>
        <div class="detail-row"><span class="detail-label">Assigned To (Subordinate)</span><span class="detail-value">${subEmp ? amsEsc(subEmp.name) + " (" + amsEsc(amsGetEmployeeDisplayId(subEmp)) + ")" : (a.assignedSubText ? amsEsc(a.assignedSubText) : "-")}</span></div>
        <div class="detail-row"><span class="detail-label">Vendor</span><span class="detail-value">${amsEsc(a.vendor) || "-"}</span></div>
        <div class="detail-row"><span class="detail-label">Purchase Cost</span><span class="detail-value">${a.purchaseCost ? formatCurrency(a.purchaseCost) : "-"}</span></div>
        <div class="detail-row"><span class="detail-label">Remarks</span><span class="detail-value">${a.remarks ? (typeof amsFormatRemarksHtml === "function" ? amsFormatRemarksHtml(a.remarks) : amsEsc(a.remarks)) : "-"}</span></div>
        ${a.replacesReason ? `<div class="detail-row"><span class="detail-label">Replacement Reason</span><span class="detail-value">${amsEsc(a.replacesReason)}${a.replacesNote ? ` - ${amsEsc(a.replacesNote)}` : ""}</span></div>` : ""}
        ${amsIsReplacedNotWorking(a) ? `<div class="detail-row"><span class="detail-label">Replacement Condition</span><span class="detail-value">Not Working / Damaged / Faulty</span></div>` : ""}
        ${a.replacesPurchaseDate ? `<div class="detail-row"><span class="detail-label">Old Mobile Purchase Date</span><span class="detail-value">${amsFormatDate(a.replacesPurchaseDate)}</span></div>` : ""}
        <div class="detail-row"><span class="detail-label">Accessories Issued</span><span class="detail-value">${(a.accessories && a.accessories.length) ? amsEsc(a.accessories.join(", ")) : "-"}</span></div>
        ${a.replacesAssetId ? `<div class="detail-row"><span class="detail-label">Replaces (Old Mobile)</span><span class="detail-value mono-cell">${amsEsc(a.replacesAssetId)}</span></div>` : ""}
        ${a.noOldRecord ? `<div class="detail-row"><span class="detail-label">Replacement</span><span class="detail-value">Replaced with Old Asset (NO OLD RECORD)</span></div>` : ""}
        ${a.replacedByAssetId ? `<div class="detail-row"><span class="detail-label">Replaced By (New Mobile)</span><span class="detail-value mono-cell">${amsEsc(a.replacedByAssetId)}</span></div>` : ""}
        ${amsSparePartsUsedHtml(a)}
    `;
    amsOpenModal("modalView");
}

/* Cross-links to the shared Spare Parts usage log - matched on the asset's
   permanent Display ID so the link survives the Full Asset ID changing later. */
function amsSparePartsUsedHtml(a) {
    if (typeof AMS_DUMMY_SPAREPART_LOG === "undefined") return "";
    const base = amsBaseDisplayId(a);
    const entries = AMS_DUMMY_SPAREPART_LOG.filter(l => l.type === "Used" && l.assetBaseId === base);
    if (!entries.length) return "";
    const rows = entries.map(l => `<tr><td class="mono-cell">${amsFormatDate(l.date)}</td><td>${amsEsc(l.name)}</td><td class="mono-cell">${l.qty}</td><td>${amsEsc(l.by) || "-"}</td></tr>`).join("");
    return `
        <div class="card" style="margin-top:14px;">
            <div class="card-title">Spare Parts Used on This Mobile</div>
            <div class="table-wrap"><table class="table"><thead><tr><th>Date</th><th>Part</th><th>Qty</th><th>By</th></tr></thead><tbody>${rows}</tbody></table></div>
        </div>`;
}

/* Downloads the mobile details currently shown in the "View" modal as Excel. */
function amsDownloadAssetView() {
    const a = AST_STATE.assets.find(x => x.id === AST_STATE.viewKey);
    if (!a) return;
    const directEmp = a.assignedTo ? amsGetEmployeeByAmsId(a.assignedTo) : null;
    const subEmp = a.assignedToSubordinate ? amsGetEmployeeByAmsId(a.assignedToSubordinate) : null;
    const rows = [
        ["Field", "Value"],
        ...((typeof amsIsSupremeRoot === "function" && amsIsSupremeRoot()) ? [["AMS Mobile ID", a.amsAssetId || "-"]] : []),
        ["Mobile ID (Full)", amsComputeFullId(a)],
        ["Type / Make / Model", `${a.type} - ${a.make} ${a.model || ""}`.trim()],
        ["Model Number", a.modelNumber || "-"],
        ["Category", a.category || "-"],
        ["Mobile Name", a.name || "-"],
        ["Serial Number", a.serialNumber || "-"],
        ["IMEI No 1", a.imei1 || "-"],
        ["IMEI No 2", a.imei2 || "-"],
        ["Battery No", a.batteryNo || "-"],
        ["Charger No", a.chargerNo || "-"],
        ["Mobile No (SIM Card)", typeof amsFormatMobileSimNo === "function" ? amsFormatMobileSimNo(a.simMobileNo) : (a.simMobileNo || "0")],
        ["Purchase Site", a.purchaseSite || "-"],
        ["Current Site", a.currentSite || a.site || "-"],
        ["Purchase Date", amsFormatDate(a.purchaseDate) || "-"],
        ["Issue Date", amsFormatDate(a.issueDate) || "-"],
        ["Warranty End", amsFormatDate(a.warrantyEnd) || "-"],
        ["Status", a.status || "-"],
        ["Assigned To (Direct)", directEmp ? `${directEmp.name} (${amsGetEmployeeDisplayId(directEmp)})` : "-"],
        ["Assigned To (Subordinate)", subEmp ? `${subEmp.name} (${amsGetEmployeeDisplayId(subEmp)})` : (a.assignedSubText || "-")],
        ["Vendor", a.vendor || "-"],
        ["Purchase Cost", a.purchaseCost ? formatCurrency(a.purchaseCost) : "-"],
        ["Remarks", a.remarks || "-"],
    ];
    amsWriteWorkbook(`Mobile_${a.id}.xlsx`, [{ name: "Details", aoa: rows, table: true, tableName: "MobileDetails" }]);
}

/* Downloads the "Mobile ID Record" (lifecycle history) currently shown as Excel. */
/* "Assign To (Subordinate / Actual User)" text for a history event. */
function amsHistoryActualUserText(h) {
    h = h || {};
    if (h.assignedToSubordinate) {
        const s = typeof amsGetEmployeeByAmsId === "function" ? amsGetEmployeeByAmsId(h.assignedToSubordinate) : null;
        if (s) return `${s.name} (${amsGetEmployeeDisplayId(s)})`;
        return String(h.assignedToSubordinate);
    }
    if (h.assignedSubText) return `${h.assignedSubText} (Other / Not in User Master)`;
    return "";
}

function amsDownloadAssetHistory() {
    const a = AST_STATE.assets.find(x => x.id === AST_STATE.historyKey);
    if (!a) return;
    const headers = ["Date", "Type", "Action", "Emp Code", "Emp Name", "Department", "Assign To (Subordinate / Actual User)", "Mobile ID (Full)", "Status", "Accessories"];
    const rows = a.history.map(h => [
        amsFormatDate(h.date) || "-",
        amsHistoryEventType(h.action).label,
        h.action,
        amsHistoryEmpDisplayId(h) || "-",
        h.empName || "-",
        h.empDept || "-",
        amsHistoryActualUserText(h) || "-",
        h.assetIdFull || amsComputeFullId(a) || "-",
        h.statusLabel || "-",
        (typeof amsAccessoriesText === "function" ? amsAccessoriesText(h.accessories) : h.accessories) || "-",
    ]);
    amsExportXlsx(`Mobile_ID_Record_${a.id}`, headers, rows);
}

/* =============================================================================
   14) ASSIGN / ASSET EDIT MODAL
   ===========================================================================*/
function amsPopulateEmpDropdowns() {
    const activeEmps = amsSortEmployeesByName(AMS_STATE_EMPLOYEES_REF().filter(e => e.status === "Active"));
    const empOpts = activeEmps.map(e => `<option value="${amsEsc(e.empId)}">${amsEsc(e.name)} (${amsEsc(e.dept)})</option>`).join("");
    document.getElementById("assignDirectEmp").innerHTML = empOpts;
    document.getElementById("assignSubEmp").innerHTML =
        `<option value="">None</option>`
        + `<option value="__other__">Other / Not in User Master...</option>`
        + empOpts;
}

function amsLastAssignDate(a) {
    if (!a || !a.history || !a.history.length) return "";
    for (let i = a.history.length - 1; i >= 0; i--) {
        const act = String(a.history[i].action || "");
        if (act.indexOf("Assigned") === 0 || act.indexOf("Reassigned") === 0 || act.indexOf("Assignment updated") === 0) {
            return a.history[i].date || "";
        }
    }
    return "";
}

function amsPopulateAssignSimSelect(mobile) {
    const sel = document.getElementById("assignSimMobileNo");
    if (!sel) return;
    const current = String((mobile && mobile.simMobileNo) || "0");
    const sims = ((typeof AMS_DUMMY_SIM_CARDS !== "undefined") ? AMS_DUMMY_SIM_CARDS : []).slice()
        .sort((a, b) => amsSortAlpha(a.mobileNumber, b.mobileNumber));
    const opts = [
        `<option value="__personal__">Personal SIM Card</option>`,
        `<option value="0">None</option>`
    ];
    const seen = new Set(["0", "__personal__"]);
    const mobileKey = typeof amsMobileStableId === "function" ? amsMobileStableId(mobile) : (mobile && (mobile.amsAssetId || mobile.id));
    sims.forEach(s => {
        if (s.status === "Retired" || s.status === "Blocked") return;
        const num = String(s.mobileNumber || "").trim();
        if (!num || seen.has(num)) return;
        const linkedHere = typeof amsSimMatchesMobile === "function"
            ? amsSimMatchesMobile(s, mobile)
            : (s.linkedMobileId && (s.linkedMobileId === mobileKey || s.linkedMobileId === (mobile && mobile.id)));
        const takenByOther = typeof amsSimTakenByOtherMobile === "function"
            ? amsSimTakenByOtherMobile(s, mobile)
            : (!linkedHere && s.linkedMobileId && !s.personalMobile);
        if (takenByOther) return;
        if (!linkedHere && s.assignedTo && mobile && mobile.assignedTo && s.assignedTo !== mobile.assignedTo) return;
        seen.add(num);
        const bits = [num];
        if (s.simId) bits.push(s.simId);
        if (s.operator) bits.push(s.operator);
        if (s.assignedTo) {
            const emp = typeof amsGetEmployeeByAmsId === "function" ? amsGetEmployeeByAmsId(s.assignedTo) : null;
            if (emp) bits.push(emp.name);
        }
        opts.push(`<option value="${amsEsc(num)}">${amsEsc(bits.join(" · "))}</option>`);
    });
    if (current !== "0" && current !== "__personal__" && !seen.has(current)) {
        opts.push(`<option value="${amsEsc(current)}">${amsEsc(current)}</option>`);
    }
    sel.innerHTML = opts.join("");
    sel.value = current;
    if (sel.value !== current) sel.value = (current === "__personal__") ? "__personal__" : "0";
}

function amsOpenAssignModal(key, mode) {
    const a = AST_STATE.assets.find(x => x.id === key);
    if (!a) return;
    AST_STATE.editingId = key;
    AST_STATE.assignMode = mode;
    document.getElementById("assignModalTitle").textContent = mode === "edit" ? "Edit Mobile Issue" : "Assign Mobile";
    const confirmBtn = document.getElementById("btnConfirmAssign");
    if (confirmBtn) confirmBtn.textContent = mode === "edit" ? "Save Changes" : "Confirm";
    amsPopulateEmpDropdowns();
    amsPopulateAssignSimSelect(a);
    amsSetSelectValue("assignDirectEmp", a.assignedTo || "");
    amsSetSelectValue("assignSubEmp", a.assignedToSubordinate || (a.assignedSubText ? "__other__" : ""));
    document.getElementById("assignSubText").value = a.assignedSubText || "";
    document.getElementById("assignSubText").style.display = a.assignedSubText ? "block" : "none";
    const dateEl = document.getElementById("assignDate");
    if (mode === "edit") amsSetDateInput(dateEl, amsLastAssignDate(a) || new Date().toISOString().slice(0, 10));
    else amsSetDateInput(dateEl, new Date().toISOString().slice(0, 10));
    amsRenderAccessoriesChecklist("assignAccessories", a.type, mode === "edit" ? (a.accessories || []) : []);

    const noOldCb = document.getElementById("assignNoOldRecord");
    if (noOldCb) noOldCb.checked = !!a.noOldRecord;
    const replReasonEl = document.getElementById("assignReplReason");
    if (replReasonEl) replReasonEl.value = a.replacesReason || "";
    const replNoteEl = document.getElementById("assignReplNote");
    if (replNoteEl) replNoteEl.value = a.replacesNote || "";
    amsSyncAssignNoOldRecordFields();

    amsOpenModal("modalAssign");
}

/* Shows/hides the replacement reason/note fields and syncs the reason's
   required state to the "Replaced with Old Asset (NO OLD RECORD)" checkmark. */
function amsSyncAssignNoOldRecordFields() {
    const cb = document.getElementById("assignNoOldRecord");
    const wrap = document.getElementById("assignNoOldWrap");
    const reason = document.getElementById("assignReplReason");
    const on = !!(cb && cb.checked);
    if (wrap) wrap.style.display = on ? "block" : "none";
    if (reason) {
        if (on) reason.setAttribute("required", "required");
        else reason.removeAttribute("required");
    }
}

function amsWireAssignNoOldRecord() {
    const cb = document.getElementById("assignNoOldRecord");
    if (cb) cb.addEventListener("change", amsSyncAssignNoOldRecordFields);
}

/* Shows/hides the free-text "Other" inputs in the Assign modal when the matching
   select switches to "Other / Not in the Master..." and back. */
function amsWireAssignOtherToggles() {
    const subSelect = document.getElementById("assignSubEmp");
    const subText = document.getElementById("assignSubText");
    if (subSelect && subText) {
        subSelect.addEventListener("change", () => {
            subText.style.display = subSelect.value === "__other__" ? "block" : "none";
            if (subSelect.value !== "__other__") subText.value = "";
        });
    }
}

function amsConfirmAssign() {
    const a = AST_STATE.assets.find(x => x.id === AST_STATE.editingId);
    if (!a) return;
    const directId = document.getElementById("assignDirectEmp").value;
    const subId = document.getElementById("assignSubEmp").value;
    const subTextEl = document.getElementById("assignSubText");
    const subText = (subId === "__other__" && subTextEl) ? subTextEl.value.trim() : "";
    const assignedSub = subId && subId !== "__other__" ? subId : (subText ? "__other__" : null);
    const assignDate = document.getElementById("assignDate").value || new Date().toISOString().slice(0, 10);
    if (!directId) { alert("Select a Direct Employee to assign this mobile to."); return; }

    const noOldCb = document.getElementById("assignNoOldRecord");
    const wantsNoOld = !!(noOldCb && noOldCb.checked);
    let replReason = "";
    let replNote = "";
    if (wantsNoOld) {
        const replReasonEl = document.getElementById("assignReplReason");
        replReason = replReasonEl ? replReasonEl.value : "";
        if (!replReason) { alert("Select a reason for the replacement."); return; }
        const replNoteEl = document.getElementById("assignReplNote");
        replNote = replNoteEl ? replNoteEl.value.trim() : "";
    }

    const directEmp = amsGetEmployeeByAmsId(directId);
    a.assignedTo = directId;
    a.assignedToSubordinate = subId && subId !== "__other__" ? subId : null;
    a.assignedSubText = subText || null;
    a.assignedDate = assignDate;
    a.status = "Assigned";
    a.dept = directEmp ? directEmp.dept : ""; /* keep legacy convenience field in sync */
    a.id = amsComputeFullId(a);

    const accessories = amsGetCheckedAccessories("assignAccessories");
    a.accessories = accessories;

    const simSel = document.getElementById("assignSimMobileNo");
    const simChoice = simSel ? (simSel.value || "0") : (a.simMobileNo || "0");
    if (amsSimChoiceTaken(simChoice, a)) {
        alert("That SIM Card is already linked to another mobile. Choose a different number or None.");
        return;
    }

    const actualSubId = a.assignedToSubordinate || null;
    const actualSubText = a.assignedSubText || null;
    const isEdit = AST_STATE.assignMode === "edit";
    amsPushItemHistory(a, "mobile", {
        date: assignDate,
        action: isEdit ? "Assignment updated" : "Assigned - New",
        empId: directEmp ? directEmp.empId : "", empName: directEmp ? directEmp.name : "", empDept: directEmp ? directEmp.dept : "",
        assetIdFull: a.id, statusLabel: "Assigned",
        accessories: accessories.length ? accessories.join(", ") : "",
        assignedToSubordinate: actualSubId,
        assignedSubText: actualSubText,
    });

    if (wantsNoOld) {
        amsApplyNoOldRecordReplacement(a, {
            date: assignDate,
            reason: replReason,
            note: replNote,
            kind: "mobile",
            event: {
                empId: directEmp ? directEmp.empId : "", empName: directEmp ? directEmp.name : "", empDept: directEmp ? directEmp.dept : "",
                assetIdFull: a.id, statusLabel: "Assigned",
                accessories: accessories.length ? accessories.join(", ") : "",
                assignedToSubordinate: actualSubId,
                assignedSubText: actualSubText,
            },
        });
    } else if (a.noOldRecord) {
        amsClearNoOldRecordReplacement(a);
    }

    const holderBits = [];
    if (assignedSub) holderBits.push(assignedSub === "__other__" ? subText : (amsGetEmployeeByAmsId(assignedSub) || {}).name || assignedSub);
    const holderNote = holderBits.length ? ` (${holderBits.join(" / ")})` : "";
    if (typeof amsSyncMobileToSimNumber === "function") {
        if (amsSyncMobileToSimNumber(a, simChoice, directId, assignDate)) amsDbSaveAsync("simCards");
    } else {
        a.simMobileNo = simChoice || "0";
    }
    amsNotify(`Mobile ${a.id} ${isEdit ? "assignment updated for" : "assigned to"} ${directEmp ? directEmp.name : directId}${holderNote}${wantsNoOld ? " - replacement recorded (no old mobile record)" : ""}`, "success");

    amsCloseModal("modalAssign");
    amsDbSaveAsync("mobiles");
    renderAssetTable();
}

/* =============================================================================
   15) RETURN ASSET
   ===========================================================================*/
function amsReturnAsset(key) {
    const a = AST_STATE.assets.find(x => x.id === key);
    if (!a) return;
    const prevEmp = a.assignedTo ? amsGetEmployeeByAmsId(a.assignedTo) : null;
    if (!confirm(`Mark "${amsComputeFullId(a)}" as Returned (In Store)?`)) return;

    const prevSubId = a.assignedToSubordinate || null;
    const prevSubText = a.assignedSubText || null;
    amsPushItemHistory(a, "mobile", {
        date: new Date().toISOString().slice(0, 10), action: "Returned",
        empId: prevEmp ? prevEmp.empId : "", empName: prevEmp ? prevEmp.name : "", empDept: prevEmp ? prevEmp.dept : "",
        assetIdFull: amsBaseDisplayId(a), statusLabel: "In Store",
        accessories: typeof amsAccessoriesText === "function" ? amsAccessoriesText(a.accessories) : ((a.accessories && a.accessories.length) ? a.accessories.join(", ") : ""),
        assignedToSubordinate: prevSubId,
        assignedSubText: prevSubText,
    });

    if (typeof amsUnlinkMobileSim === "function" && amsUnlinkMobileSim(a, false)) amsDbSaveAsync("simCards");
    a.assignedTo = null; a.assignedToSubordinate = null; a.assignedSubText = null; a.assignedDepartment = null; a.assignedDeptText = null; a.usageNote = null; a.dept = ""; a.assignedDate = ""; a.status = "In Store";
    a.id = amsComputeFullId(a); /* reverts to base display id */
    amsNotify(`Mobile returned: ${a.id}${prevEmp ? ` (from ${prevEmp.name})` : ""}`, "info");
    amsDbSaveAsync("mobiles");
    renderAssetTable();
}

/* =============================================================================
   16) TRANSFER ASSET (change Current Site)
   ===========================================================================*/
function amsOpenTransferModal(key) {
    AST_STATE.editingId = key;
    document.getElementById("transferSite").innerHTML = amsActiveSiteNames().map(s => `<option value="${amsEsc(s)}">${amsEsc(s)}</option>`).join("");
    document.getElementById("transferStatus").innerHTML = AMS_ASSET_STATUS_OPTIONS.map(s => `<option value="${amsEsc(s)}">${amsEsc(s)}</option>`).join("");
    document.getElementById("transferStatus").value = "Transfer"; /* suggested default - user can change it */
    document.getElementById("transferDate").value = new Date().toISOString().slice(0, 10); /* suggested default - user can pick any date */
    amsOpenModal("modalTransfer");
}

function amsConfirmTransfer() {
    const a = AST_STATE.assets.find(x => x.id === AST_STATE.editingId);
    if (!a) return;
    const newSite = document.getElementById("transferSite").value;
    const newStatus = document.getElementById("transferStatus").value;
    const transferDate = document.getElementById("transferDate").value || new Date().toISOString().slice(0, 10);
    if (newSite === (a.currentSite || a.site)) { alert("Already at this site."); return; }

    a.currentSite = newSite; a.site = newSite;
    a.status = newStatus;
    const emp = a.assignedTo ? amsGetEmployeeByAmsId(a.assignedTo) : null; /* captured before clearing, for the history log */
    const prevSubId = a.assignedToSubordinate || null;
    const prevSubText = a.assignedSubText || null;
    if (["Transfer", "Not Working", "Retired / Scrapped", "Replaced"].includes(newStatus)) {
        if (typeof amsUnlinkMobileSim === "function" && amsUnlinkMobileSim(a, false)) amsDbSaveAsync("simCards");
        a.assignedTo = null; a.assignedToSubordinate = null; a.assignedSubText = null; a.assignedDepartment = null; a.assignedDeptText = null; a.usageNote = null; a.dept = ""; a.assignedDate = "";
    }
    a.id = amsComputeFullId(a);

    amsPushItemHistory(a, "mobile", {
        date: transferDate, action: `Transferred to ${newSite}`,
        empId: emp ? emp.empId : "", empName: emp ? emp.name : "", empDept: emp ? emp.dept : "",
        assetIdFull: a.id, statusLabel: newStatus,
        assignedToSubordinate: prevSubId,
        assignedSubText: prevSubText,
    });
    amsNotify(`Mobile transferred: ${a.id} moved to ${newSite}`, "info");

    amsCloseModal("modalTransfer");
    amsDbSaveAsync("mobiles");
    renderAssetTable();
}

/* =============================================================================
   17) NOT WORKING + RETIRE / SCRAP
   ===========================================================================*/
function amsMarkNotWorking(key) {
    const a = AST_STATE.assets.find(x => x.id === key);
    if (!a) return;
    if (!confirm(`Mark "${amsComputeFullId(a)}" as Not Working?`)) return;
    const emp = a.assignedTo ? amsGetEmployeeByAmsId(a.assignedTo) : null;
    const prevSubId = a.assignedToSubordinate || null;
    const prevSubText = a.assignedSubText || null;
    a.status = "Not Working";
    if (typeof amsUnlinkMobileSim === "function" && amsUnlinkMobileSim(a, false)) amsDbSaveAsync("simCards");
    a.assignedTo = null; a.assignedToSubordinate = null; a.assignedSubText = null; a.assignedDepartment = null; a.assignedDeptText = null; a.usageNote = null; a.dept = ""; a.assignedDate = "";
    a.id = amsComputeFullId(a);
    amsPushItemHistory(a, "mobile", {
        date: new Date().toISOString().slice(0, 10), action: "Not Working",
        empId: emp ? emp.empId : "", empName: emp ? emp.name : "", empDept: emp ? emp.dept : "",
        assetIdFull: a.id, statusLabel: "Not Working",
        assignedToSubordinate: prevSubId,
        assignedSubText: prevSubText,
    });
    amsNotify(`Mobile marked Not Working: ${a.id}`, "warning");
    amsDbSaveAsync("mobiles");
    renderAssetTable();
}

function amsRetireAsset(key) {
    const a = AST_STATE.assets.find(x => x.id === key);
    if (!a) return;
    if (!confirm(`Retire / Scrap "${amsComputeFullId(a)}"? This is normally the end of its lifecycle.`)) return;
    const emp = a.assignedTo ? amsGetEmployeeByAmsId(a.assignedTo) : null;
    const prevSubId = a.assignedToSubordinate || null;
    const prevSubText = a.assignedSubText || null;
    a.status = "Retired / Scrapped";
    if (typeof amsUnlinkMobileSim === "function" && amsUnlinkMobileSim(a, false)) amsDbSaveAsync("simCards");
    a.assignedTo = null; a.assignedToSubordinate = null; a.assignedSubText = null; a.assignedDepartment = null; a.assignedDeptText = null; a.usageNote = null; a.dept = ""; a.assignedDate = "";
    a.id = amsComputeFullId(a);
    amsPushItemHistory(a, "mobile", {
        date: new Date().toISOString().slice(0, 10), action: "Retired / Scrapped",
        empId: emp ? emp.empId : "", empName: emp ? emp.name : "", empDept: emp ? emp.dept : "",
        assetIdFull: a.id, statusLabel: "Retired / Scrapped",
        assignedToSubordinate: prevSubId,
        assignedSubText: prevSubText,
    });
    amsNotify(`Mobile retired/scrapped: ${a.id}`, "danger");
    amsDbSaveAsync("mobiles");
    renderAssetTable();
}

/* =============================================================================
   18) REPLACE ASSET (new asset created, old one marked Replaced, both linked)
   ===========================================================================*/
function amsOpenReplaceModal(key) {
    const old = AST_STATE.assets.find(x => x.id === key);
    if (!old) return;
    AST_STATE.editingId = key;
    AST_STATE.replAwaitingAdd = false;
    AST_STATE.replOldKey = null;
    AST_STATE.replNewKey = null;
    document.getElementById("replaceOldAssetLabel").textContent = `${amsComputeFullId(old)} (${old.type} - ${old.make} ${old.model || ""})`;

    amsFillTypeSelect(document.getElementById("replType"), amsPageKind(), "", old.type);
    document.getElementById("replTypeHint").textContent = "Only In-Store (unassigned) mobiles of this type are listed below, plus \"Replaced with Old Asset (NO OLD RECORD)\" when the old mobile has no record in the system. Change the type to browse other In-Store mobiles.";

    amsPopulateReplaceSource();

    document.getElementById("replIssueDate").value = new Date().toISOString().slice(0, 10);
    document.getElementById("replReason").value = "";
    document.getElementById("replNote").value = "";
    amsRenderReplaceAccessories();

    amsOpenModal("modalReplace");
}

/* Lists In-Store (unassigned) assets of the currently selected type for the
   Replace modal. The old asset being replaced is never offered as its own
   replacement. */
function amsPopulateReplaceSource() {
    const sel = document.getElementById("replSourceAsset");
    if (!sel) return;
    const type = document.getElementById("replType").value;
    const prev = sel.value;
    const candidates = AST_STATE.assets.filter(a =>
        a.id !== AST_STATE.editingId &&
        !a.assignedTo &&
        a.status === "In Store" &&
        a.type === type
    ).sort((x, y) => String(amsComputeFullId(x)).localeCompare(String(amsComputeFullId(y))));
    const options = candidates.map(a => {
        const detail = [a.make, a.model].filter(Boolean).join(" ");
        const serial = a.serialNumber ? ` - ${a.serialNumber}` : "";
        return `<option value="${amsEsc(a.id)}">${amsEsc(amsComputeFullId(a))} - ${amsEsc(detail)}${amsEsc(serial)}</option>`;
    });
    if (!candidates.length) {
        options.push(`<option value="">(No In-Store mobiles of this type - change type or add a new mobile)</option>`);
    }
    options.push(`<option value="${AMS_REPLACE_NO_OLD_RECORD}">Replaced with Old Asset (NO OLD RECORD) - no old mobile record in the system</option>`);
    sel.innerHTML = options.join("");
    if (candidates.some(a => a.id === prev) || prev === AMS_REPLACE_NO_OLD_RECORD) sel.value = prev;
    amsUpdateReplaceSelected();
}

/* Sentinel option value for replacing an old mobile that has no record in the
   system. The selected new mobile keeps its own assignment; no old row is created. */
const AMS_REPLACE_NO_OLD_RECORD = "__NO_OLD_ASSET_RECORD__";

/* Refreshes the read-only summary box showing the currently selected
   replacement asset's details. */
function amsUpdateReplaceSelected() {
    const info = document.getElementById("replSelectedInfo");
    if (!info) return;
    const id = document.getElementById("replSourceAsset").value;
    if (id === AMS_REPLACE_NO_OLD_RECORD) {
        info.innerHTML = `<div class="selected-asset-box"><span class="form-hint">No old mobile record in the system - the replacement mobile will be recorded as a new mobile without creating or linking an old record.</span></div>`;
        amsRenderReplaceAccessories();
        return;
    }
    const a = id ? AST_STATE.assets.find(x => x.id === id) : null;
    if (!a) {
        info.innerHTML = `<div class="selected-asset-box"><span class="form-hint">No replacement mobile selected yet.</span></div>`;
        amsRenderReplaceAccessories();
        return;
    }
    const acc = (a.accessories && a.accessories.length) ? a.accessories.join(", ") : "-";
    info.innerHTML = `<div class="selected-asset-box">
        <strong>${amsEsc(amsComputeFullId(a))}</strong> &mdash; ${amsEsc(a.type)} ${amsEsc(a.make)} ${amsEsc(a.model) || ""}
        <div class="form-hint">Serial: ${amsEsc(a.serialNumber) || "-"} &middot; Site: ${amsEsc(a.currentSite || a.site)} &middot;
        Purchase: ${amsFormatDate(a.purchaseDate) || "-"} &middot; Accessories: ${amsEsc(acc)}</div>
    </div>`;
    amsRenderReplaceAccessories();
}

/* Renders the optional Common / Supportive Accessories checklist in the
   Replace modal. Pre-fills from the selected replacement mobile, falling back
   to the old mobile's accessories when the replacement has none recorded. */
function amsRenderReplaceAccessories() {
    const container = document.getElementById("replAccessories");
    if (!container) return;
    const sel = document.getElementById("replSourceAsset");
    const newAsset = sel && sel.value ? AST_STATE.assets.find(x => x.id === sel.value) : null;
    const old = AST_STATE.assets.find(x => x.id === AST_STATE.editingId);
    const type = (newAsset && newAsset.type) || (old ? old.type : "") || document.getElementById("replType").value;
    const prefill = (newAsset && newAsset.accessories && newAsset.accessories.length)
        ? newAsset.accessories
        : ((old && old.accessories) ? old.accessories : []);
    amsRenderAccessoriesChecklist("replAccessories", type, prefill);
}

/* Opens the standard Add Asset modal from inside the Replace modal. When the new
   asset is saved it is re-selected in the Replace modal so the user can complete
   the replacement. */
function amsOpenReplaceAddAsset() {
    AST_STATE.replOldKey = AST_STATE.editingId;
    AST_STATE.replAwaitingAdd = true;
    amsOpenAddModal();
}

/* After a new asset is added from the Replace modal, re-opens the Replace modal
   with the freshly added asset pre-selected as the replacement. */
function amsResumeReplaceAfterAdd() {
    const oldKey = AST_STATE.replOldKey;
    const newKey = AST_STATE.replNewKey;
    AST_STATE.replAwaitingAdd = false;
    AST_STATE.replOldKey = null;
    AST_STATE.replNewKey = null;
    if (!oldKey) return;
    amsOpenReplaceModal(oldKey);
    const sel = document.getElementById("replSourceAsset");
    if (sel && newKey) { sel.value = newKey; amsUpdateReplaceSelected(); }
    amsNotify("Mobile added - select it to complete the replacement.", "info");
}

function amsSubmitReplaceForm(e) {
    e.preventDefault();
    const old = AST_STATE.assets.find(x => x.id === AST_STATE.editingId);
    if (!old) return;
    const srcId = document.getElementById("replSourceAsset").value;
    if (!srcId) {
        alert("Select an In-Store mobile to use as the replacement - or click + (Add Mobile) to create one first.");
        return;
    }
    if (srcId === AMS_REPLACE_NO_OLD_RECORD) {
        amsSubmitReplaceNoOldRecord(old);
        return;
    }
    const newAsset = AST_STATE.assets.find(x => x.id === srcId);
    if (!newAsset || newAsset.assignedTo || newAsset.status !== "In Store") {
        alert("That mobile is no longer In-Store. Pick another In-Store mobile (or add one).");
        return;
    }

    const today = new Date().toISOString().slice(0, 10);
    const issueDate = document.getElementById("replIssueDate").value || today;
    const replacesReason = document.getElementById("replReason").value;
    const replacesNote = document.getElementById("replNote").value.trim();
    const replDetail = `Reason: ${replacesReason}${replacesNote ? ` - ${replacesNote}` : ""}`;
    const oldEmp = old.assignedTo ? amsGetEmployeeByAmsId(old.assignedTo) : null;
    /* Optional Common / Supportive Accessories handed over with the replacement
       (pre-filled from the replacement, or the old mobile when it had none). */
    const replAccessories = amsGetCheckedAccessories("replAccessories");
    if (document.getElementById("replAccessories")) newAsset.accessories = replAccessories.slice();

    /* ---- The selected In-Store asset takes over the old asset's assignment ---- */
    newAsset.assignedTo = old.assignedTo || null;
    newAsset.assignedToSubordinate = old.assignedToSubordinate || null;
    newAsset.assignedSubText = old.assignedSubText || null;
    newAsset.assignedDepartment = old.assignedDepartment || null;
    newAsset.assignedDeptText = old.assignedDeptText || null;
    newAsset.usageNote = old.usageNote || null;
    newAsset.dept = old.dept || "";
    newAsset.status = old.assignedTo ? "Assigned" : "In Store";
    newAsset.replacesAssetId = amsBaseDisplayId(old);
    newAsset.replacesReason = replacesReason;
    newAsset.replacesNote = replacesNote;
    newAsset.replacesPurchaseDate = old.purchaseDate || "";
    amsAppendLifecycleNote(newAsset, amsReplacementRemark(old, issueDate, replacesReason, replacesNote), "replace");
    newAsset.id = amsComputeFullId(newAsset);

    newAsset.assignedDate = issueDate;
    const replSubId = newAsset.assignedToSubordinate || null;
    const replSubText = newAsset.assignedSubText || null;
    amsPushItemHistory(newAsset, "mobile", {
        date: issueDate, action: `Assigned (Replacement for ${amsBaseDisplayId(old)})`,
        empId: old.assignedTo || "", empName: oldEmp ? oldEmp.name : "", empDept: old.dept || "", assetIdFull: newAsset.id, statusLabel: newAsset.status,
        accessories: (newAsset.accessories && newAsset.accessories.length) ? newAsset.accessories.join(", ") : "",
        note: replDetail,
        assignedToSubordinate: replSubId,
        assignedSubText: replSubText,
    });

    /* ---- Mark the old asset Replaced, clear its assignment, link to the new asset ---- */
    const oldPrevEmp = old.assignedTo ? amsGetEmployeeByAmsId(old.assignedTo) : null;
    const oldPrevSubId = old.assignedToSubordinate || null;
    const oldPrevSubText = old.assignedSubText || null;
    const oldWasNotWorking = String(old.status || "").trim() === "Not Working";
    old.status = "Replaced";
    if (oldWasNotWorking) old.previousStatus = "Not Working";
    if (typeof amsUnlinkMobileSim === "function" && amsUnlinkMobileSim(old, false)) amsDbSaveAsync("simCards");
    old.assignedTo = null; old.assignedToSubordinate = null; old.assignedSubText = null; old.assignedDepartment = null; old.assignedDeptText = null; old.usageNote = null; old.dept = ""; old.assignedDate = "";
    old.replacedByAssetId = amsBaseDisplayId(newAsset);
    old.id = amsComputeFullId(old);
    if (typeof amsSyncMobileToSimNumber === "function") {
        if (amsSyncMobileToSimNumber(newAsset, newAsset.simMobileNo, newAsset.assignedTo, issueDate)) amsDbSaveAsync("simCards");
    }
    amsPushItemHistory(old, "mobile", {
        date: today, action: `Replaced by ${amsBaseDisplayId(newAsset)}`, note: replDetail,
        empId: oldPrevEmp ? oldPrevEmp.empId : "", empName: oldPrevEmp ? oldPrevEmp.name : "", empDept: oldPrevEmp ? oldPrevEmp.dept : "",
        assetIdFull: old.id, statusLabel: "Replaced",
        assignedToSubordinate: oldPrevSubId,
        assignedSubText: oldPrevSubText,
    });
    amsNotify(`Mobile replaced: ${amsBaseDisplayId(old)} \u2192 ${amsComputeFullId(newAsset)}`, "warning");

    amsCloseModal("modalReplace");
    amsDbSaveAsync("mobiles");
    renderAssetTable();
}

/* Replace when the old mobile has NO record in the system. The current mobile
   is the replacement record: its assignment/status is kept, and only its own
   history gets the Replaced (NO OLD RECORD) event. */
function amsSubmitReplaceNoOldRecord(asset) {
    const today = new Date().toISOString().slice(0, 10);
    const issueDate = document.getElementById("replIssueDate").value || today;
    const replacesReason = document.getElementById("replReason").value;
    const replacesNote = document.getElementById("replNote").value.trim();
    const replAccessories = amsGetCheckedAccessories("replAccessories");
    if (document.getElementById("replAccessories")) asset.accessories = replAccessories.slice();

    asset.id = amsComputeFullId(asset);
    const holderEmp = asset.assignedTo ? amsGetEmployeeByAmsId(asset.assignedTo) : null;
    amsApplyNoOldRecordReplacement(asset, {
        date: issueDate,
        reason: replacesReason,
        note: replacesNote,
        kind: "mobile",
        event: {
            empId: asset.assignedTo || "", empName: holderEmp ? holderEmp.name : (asset.assignedSubText || ""), empDept: asset.dept || "",
            assetIdFull: asset.id, statusLabel: asset.status,
            accessories: (asset.accessories && asset.accessories.length) ? asset.accessories.join(", ") : "",
            assignedToSubordinate: asset.assignedToSubordinate || null,
            assignedSubText: asset.assignedSubText || null,
        },
    });
    amsNotify(`Replacement recorded for ${amsBaseDisplayId(asset)} (no old mobile record)`, "success");

    amsCloseModal("modalReplace");
    amsDbSaveAsync("mobiles");
    renderAssetTable();
}

/* =============================================================================
   18b) SWAP MOBILE (exchange holders of two Assigned / In Store phones)
   =========================================================================== */
function amsMobileHasSim(m) {
    const n = String((m && m.simMobileNo) || "0").trim();
    return !!n && n !== "0" && n !== "__personal__";
}

function amsMobileHolderSummary(m) {
    if (!m || !m.assignedTo) return "In Store (unassigned)";
    const e = typeof amsGetEmployeeByAmsId === "function" ? amsGetEmployeeByAmsId(m.assignedTo) : null;
    const name = e ? e.name : m.assignedTo;
    const sub = m.assignedToSubordinate
        ? ((typeof amsGetEmployeeByAmsId === "function" && amsGetEmployeeByAmsId(m.assignedToSubordinate))
            ? amsGetEmployeeByAmsId(m.assignedToSubordinate).name
            : m.assignedToSubordinate)
        : (m.assignedSubText || "");
    return sub ? `${name} -> ${sub}` : name;
}

function amsMobileSimSummary(m) {
    return amsMobileHasSim(m) ? String(m.simMobileNo).trim() : "none";
}

function amsMobileAssignmentSnapshot(m) {
    return {
        assignedTo: m.assignedTo || null,
        assignedToSubordinate: m.assignedToSubordinate || null,
        assignedSubText: m.assignedSubText || null,
        assignedDepartment: m.assignedDepartment || null,
        assignedDeptText: m.assignedDeptText || null,
        usageNote: m.usageNote || null,
        dept: m.dept || "",
        assignedToFlag: !!m.assignedTo,
    };
}

function amsApplyMobileAssignmentSnapshot(m, snap) {
    m.assignedTo = snap.assignedTo || null;
    m.assignedToSubordinate = snap.assignedToSubordinate || null;
    m.assignedSubText = snap.assignedSubText || null;
    m.assignedDepartment = snap.assignedDepartment || null;
    m.assignedDeptText = snap.assignedDeptText || null;
    m.usageNote = snap.usageNote || null;
    m.dept = snap.dept || "";
    if (snap.assignedToFlag) m.status = "Assigned";
    else if (m.status === "Assigned") m.status = "In Store";
    m.id = amsComputeFullId(m);
}

function amsRelinkSimAfterSwap(mobile, simNumber, date, note) {
    const num = String(simNumber == null ? (mobile.simMobileNo || "0") : simNumber).trim() || "0";
    mobile.simMobileNo = num;
    if (num === "0" || num === "__personal__") {
        if (num === "0" && typeof amsUnlinkMobileSim === "function") return amsUnlinkMobileSim(mobile, false);
        return false;
    }
    const s = typeof amsFindSimByMobileNumber === "function" ? amsFindSimByMobileNumber(num) : null;
    if (!s) return false;
    if (typeof amsMobileStableId === "function") s.linkedMobileId = amsMobileStableId(mobile);
    s.personalMobile = false;
    const empId = mobile.assignedTo;
    if (empId) {
        if (typeof amsIssueSimToEmployee === "function") {
            amsIssueSimToEmployee(s, empId, date, note || "Linked after mobile swap",
                mobile.assignedToSubordinate || null, mobile.assignedSubText || null);
        }
    } else if (s.assignedTo && s.status !== "Retired") {
        const emp = typeof amsGetEmployeeByAmsId === "function" ? amsGetEmployeeByAmsId(s.assignedTo) : null;
        amsPushItemHistory(s, "sim", {
            date: date || new Date().toISOString().slice(0, 10),
            action: "Returned",
            empId: emp ? emp.empId : "",
            empName: emp ? emp.name : "",
            empDept: emp ? emp.dept : "",
            remarks: note || "Returned with mobile swap (phone In Store)",
            statusLabel: "In Store",
        });
        s.assignedTo = null;
        s.assignedDate = "";
        s.assignedToSubordinate = null;
        s.assignedSubText = null;
        s.status = "In Store";
    }
    return true;
}

function amsPushSimSwapHistory(simNumber, date, action, remarks) {
    const s = typeof amsFindSimByMobileNumber === "function" ? amsFindSimByMobileNumber(simNumber) : null;
    if (!s) return;
    const emp = s.assignedTo && typeof amsGetEmployeeByAmsId === "function" ? amsGetEmployeeByAmsId(s.assignedTo) : null;
    amsPushItemHistory(s, "sim", {
        date: date,
        action: action,
        empId: emp ? emp.empId : "",
        empName: emp ? emp.name : "",
        empDept: emp ? emp.dept : "",
        remarks: remarks || "",
        statusLabel: s.status || "",
    });
}

function amsOpenSwapModal(key) {
    const src = AST_STATE.assets.find(x => x.id === key);
    if (!src) return;
    if (!(src.status === "Assigned" || src.status === "In Store")) {
        alert("Swap is only available for Assigned or In Store mobiles.");
        return;
    }
    AST_STATE.editingId = key;
    const label = document.getElementById("swapSourceLabel");
    if (label) {
        label.textContent = `${amsComputeFullId(src)} (${src.type} - ${src.make} ${src.model || ""}${src.modelNumber ? ` [${src.modelNumber}]` : ""}) · ${amsMobileHolderSummary(src)} · SIM ${amsMobileSimSummary(src)}`;
    }
    amsFillTypeSelect(document.getElementById("swapType"), amsPageKind(), "", src.type);
    const hint = document.getElementById("swapTypeHint");
    if (hint) hint.textContent = "Assigned or In Store mobiles of this type are listed below. Change the type to browse other mobiles.";
    document.getElementById("swapDate").value = new Date().toISOString().slice(0, 10);
    document.getElementById("swapNote").value = "";
    document.querySelectorAll('input[name="swapSimChoice"]').forEach(r => { r.checked = false; });
    amsPopulateSwapTarget();
    amsOpenModal("modalSwap");
}

function amsPopulateSwapTarget() {
    const sel = document.getElementById("swapTargetMobile");
    if (!sel) return;
    const typeEl = document.getElementById("swapType");
    const type = typeEl ? typeEl.value : "";
    const prev = sel.value;
    const src = AST_STATE.assets.find(x => x.id === AST_STATE.editingId);
    const srcAssigned = !!(src && src.assignedTo);
    const candidates = AST_STATE.assets.filter(a => {
        if (a.id === AST_STATE.editingId) return false;
        if (a.type !== type) return false;
        if (!(a.status === "Assigned" || a.status === "In Store")) return false;
        if (!srcAssigned && !a.assignedTo) return false;
        return true;
    }).sort((x, y) => String(amsComputeFullId(x)).localeCompare(String(amsComputeFullId(y))));
    sel.innerHTML = candidates.length
        ? candidates.map(a => {
            const detail = [a.make, a.model].filter(Boolean).join(" ");
            const num = a.modelNumber ? ` [${a.modelNumber}]` : "";
            return `<option value="${amsEsc(a.id)}">${amsEsc(amsComputeFullId(a))} - ${amsEsc(detail)}${amsEsc(num)} · ${amsEsc(amsMobileHolderSummary(a))} · SIM ${amsEsc(amsMobileSimSummary(a))}</option>`;
        }).join("")
        : `<option value="">(No matching Assigned / In Store mobiles of this type)</option>`;
    if (candidates.some(a => a.id === prev)) sel.value = prev;
    amsUpdateSwapSelected();
}

function amsUpdateSwapSelected() {
    const info = document.getElementById("swapSelectedInfo");
    if (!info) return;
    const src = AST_STATE.assets.find(x => x.id === AST_STATE.editingId);
    const id = (document.getElementById("swapTargetMobile") || {}).value;
    const tgt = id ? AST_STATE.assets.find(x => x.id === id) : null;
    if (!tgt) {
        info.innerHTML = `<div class="selected-asset-box"><span class="form-hint">No swap partner selected yet.</span></div>`;
        amsRefreshSwapSimChoice(src, null);
        amsRenderSwapAccessories();
        return;
    }
    info.innerHTML = `<div class="selected-asset-box">
        <strong>${amsEsc(amsComputeFullId(tgt))}</strong> &mdash; ${amsEsc(tgt.type)} ${amsEsc(tgt.make)} ${amsEsc(tgt.model) || ""}${tgt.modelNumber ? ` [${amsEsc(tgt.modelNumber)}]` : ""}
        <div class="form-hint">Holder: ${amsEsc(amsMobileHolderSummary(tgt))} &middot; Status: ${amsEsc(tgt.status)} &middot;
        SIM: ${amsEsc(amsMobileSimSummary(tgt))} &middot; Site: ${amsEsc(tgt.currentSite || tgt.site)}</div>
    </div>`;
    amsRefreshSwapSimChoice(src, tgt);
    amsRenderSwapAccessories();
}

function amsRenderSwapAccessories() {
    const container = document.getElementById("swapAccessories");
    if (!container) return;
    const sel = document.getElementById("swapTargetMobile");
    const tgt = sel && sel.value ? AST_STATE.assets.find(x => x.id === sel.value) : null;
    const src = AST_STATE.assets.find(x => x.id === AST_STATE.editingId);
    const type = (tgt && tgt.type) || (src ? src.type : "") || ((document.getElementById("swapType") || {}).value || "");
    const prefill = (tgt && tgt.accessories && tgt.accessories.length)
        ? tgt.accessories
        : ((src && src.accessories) ? src.accessories : []);
    amsRenderAccessoriesChecklist("swapAccessories", type, prefill);
}

function amsRefreshSwapSimChoice(src, tgt) {
    const wrap = document.getElementById("swapSimChoiceWrap");
    const hint = document.getElementById("swapSimChoiceHint");
    const needs = !!(src && amsMobileHasSim(src)) || !!(tgt && amsMobileHasSim(tgt));
    if (wrap) wrap.style.display = needs ? "" : "none";
    if (hint) {
        if (!needs) hint.textContent = "";
        else {
            const bits = [];
            if (src) bits.push(`This phone SIM: ${amsMobileSimSummary(src)}`);
            if (tgt) bits.push(`Other phone SIM: ${amsMobileSimSummary(tgt)}`);
            hint.textContent = bits.join(" · ") + ". Move SIM with holder exchanges the SIM cards with the people. Keep SIM in this phone leaves each SIM in its current handset.";
        }
    }
}

function amsSubmitSwapForm(e) {
    e.preventDefault();
    if (typeof amsGuardViewOnlyWrite === "function" && amsGuardViewOnlyWrite()) return;
    const src = AST_STATE.assets.find(x => x.id === AST_STATE.editingId);
    if (!src) return;
    const tgtId = (document.getElementById("swapTargetMobile") || {}).value;
    if (!tgtId) {
        alert("Select a mobile to swap with.");
        return;
    }
    const tgt = AST_STATE.assets.find(x => x.id === tgtId);
    if (!tgt || tgt === src) {
        alert("Select a different Assigned or In Store mobile.");
        return;
    }
    if (!(src.status === "Assigned" || src.status === "In Store") || !(tgt.status === "Assigned" || tgt.status === "In Store")) {
        alert("Both mobiles must be Assigned or In Store.");
        return;
    }
    if (!src.assignedTo && !tgt.assignedTo) {
        alert("Swap needs at least one Assigned mobile (Assigned with Assigned, or Assigned with In Store).");
        return;
    }
    const needsSim = amsMobileHasSim(src) || amsMobileHasSim(tgt);
    const choiceEl = document.querySelector('input[name="swapSimChoice"]:checked');
    const simChoice = choiceEl ? choiceEl.value : "";
    if (needsSim && simChoice !== "move" && simChoice !== "keep") {
        alert("Choose whether to Move SIM with holder or Keep SIM in this phone.");
        return;
    }
    const today = new Date().toISOString().slice(0, 10);
    const swapDate = (document.getElementById("swapDate") || {}).value || today;
    const note = ((document.getElementById("swapNote") || {}).value || "").trim();
    const srcIdLabel = amsBaseDisplayId(src);
    const tgtIdLabel = amsBaseDisplayId(tgt);
    const srcSnap = amsMobileAssignmentSnapshot(src);
    const tgtSnap = amsMobileAssignmentSnapshot(tgt);
    const srcEmp = src.assignedTo && typeof amsGetEmployeeByAmsId === "function" ? amsGetEmployeeByAmsId(src.assignedTo) : null;
    const tgtEmp = tgt.assignedTo && typeof amsGetEmployeeByAmsId === "function" ? amsGetEmployeeByAmsId(tgt.assignedTo) : null;
    const simSrc = String(src.simMobileNo || "0").trim() || "0";
    const simTgt = String(tgt.simMobileNo || "0").trim() || "0";
    const move = needsSim && simChoice === "move";
    const simModeLabel = !needsSim ? "no SIM" : (move ? "SIM moved with holder" : "SIM kept in phone");
    const noteBit = note ? ` - ${note}` : "";

    if (typeof amsUnlinkMobileSim === "function") {
        amsUnlinkMobileSim(src, false);
        amsUnlinkMobileSim(tgt, false);
    }

    amsApplyMobileAssignmentSnapshot(src, tgtSnap);
    amsApplyMobileAssignmentSnapshot(tgt, srcSnap);

    const swapAccessories = amsGetCheckedAccessories("swapAccessories");
    if (document.getElementById("swapAccessories")) tgt.accessories = swapAccessories.slice();
    const swapAccNote = swapAccessories.length ? swapAccessories.join(", ") : "";

    const srcSimAfter = move ? simTgt : simSrc;
    const tgtSimAfter = move ? simSrc : simTgt;
    let simsChanged = false;
    if (amsRelinkSimAfterSwap(src, srcSimAfter, swapDate, `Linked after swap with ${tgtIdLabel}`)) simsChanged = true;
    if (amsRelinkSimAfterSwap(tgt, tgtSimAfter, swapDate, `Linked after swap with ${srcIdLabel}`)) simsChanged = true;

    amsPushItemHistory(src, "mobile", {
        date: swapDate,
        action: `Swapped with ${tgtIdLabel}`,
        note: `${simModeLabel}${noteBit}`,
        empId: srcEmp ? srcEmp.empId : "",
        empName: srcEmp ? srcEmp.name : "",
        empDept: srcEmp ? srcEmp.dept : "",
        assetIdFull: src.id,
        statusLabel: src.status,
        assignedToSubordinate: src.assignedToSubordinate || null,
        assignedSubText: src.assignedSubText || null,
    });
    amsPushItemHistory(tgt, "mobile", {
        date: swapDate,
        action: `Swapped with ${srcIdLabel}`,
        note: `${simModeLabel}${noteBit}`,
        empId: tgtEmp ? tgtEmp.empId : "",
        empName: tgtEmp ? tgtEmp.name : "",
        empDept: tgtEmp ? tgtEmp.dept : "",
        assetIdFull: tgt.id,
        statusLabel: tgt.status,
        accessories: swapAccNote,
        assignedToSubordinate: tgt.assignedToSubordinate || null,
        assignedSubText: tgt.assignedSubText || null,
    });

    if (move) {
        if (simSrc && simSrc !== "0") amsPushSimSwapHistory(simSrc, swapDate, "Swapped (moved with holder)", `Moved from ${srcIdLabel} to ${tgtIdLabel}${noteBit}`);
        if (simTgt && simTgt !== "0") amsPushSimSwapHistory(simTgt, swapDate, "Swapped (moved with holder)", `Moved from ${tgtIdLabel} to ${srcIdLabel}${noteBit}`);
    } else if (needsSim) {
        if (simSrc && simSrc !== "0") amsPushSimSwapHistory(simSrc, swapDate, "Swapped (kept in phone)", `Stayed in ${srcIdLabel}${noteBit}`);
        if (simTgt && simTgt !== "0") amsPushSimSwapHistory(simTgt, swapDate, "Swapped (kept in phone)", `Stayed in ${tgtIdLabel}${noteBit}`);
    }

    amsNotify(`Mobiles swapped: ${srcIdLabel} \u2194 ${tgtIdLabel} (${simModeLabel})`, "success");
    amsCloseModal("modalSwap");
    amsDbSaveAsync("mobiles");
    if (simsChanged || needsSim) amsDbSaveAsync("simCards");
    renderAssetTable();
}

/* =============================================================================
   19) ASSET ID RECORD (lifecycle history popup)
   ===========================================================================*/
function amsHistoryEventType(action) {
    if (action.indexOf("Transferred") === 0) return { label: "Transfer", cls: "badge-transfer" };
    if (action.indexOf("Reassigned") === 0) return { label: "Reassign", cls: "badge-amber" };
    if (action === "Assignment updated") return { label: "Edit Mobile Issue", cls: "badge-amber" };
    if (action === "Assigned - New") return { label: "Assign", cls: "badge-green" };
    if (action === "Returned") return { label: "Return", cls: "badge-grey" };
    if (action === "Added to Inventory" || action.indexOf("Added to Inventory (Import") === 0) return { label: "New Entry", cls: "badge-green" };
    if (action.indexOf("Swapped with") === 0) return { label: "Swap", cls: "badge-blue" };
    if (action.indexOf("Replaced by") === 0 || action.indexOf("Replaced old asset") === 0 || action.indexOf("Replacement") !== -1) return { label: "Replace", cls: "badge-transfer" };
    if (action === "Retired / Scrapped") return { label: "Retire", cls: "badge-red" };
    if (action === "Not Working") return { label: "Fault", cls: "badge-red" };
    return { label: "Other", cls: "badge-grey" };
}

function amsOpenHistoryModal(key) {
    const a = AST_STATE.assets.find(x => x.id === key);
    if (!a) return;
    AST_STATE.historyKey = key;
    const rows = a.history.length
        ? a.history.map(h => {
            const evt = amsHistoryEventType(h.action);
            return `<tr>
                <td class="mono-cell">${amsFormatDate(h.date)}</td>
                <td><span class="badge ${evt.cls}">${evt.label}</span></td>
                <td>${amsEsc(h.action)}${h.note ? `<div class="form-hint" style="font-size:12px;margin-top:2px;">${amsEsc(h.note)}</div>` : ""}</td>
                <td class="mono-cell">${amsEsc(amsHistoryEmpDisplayId(h)) || "-"}</td>
                <td>${amsEsc(h.empName) || "-"}</td>
                <td>${amsEsc(h.empDept) || "-"}</td>
                <td>${amsEsc(amsHistoryActualUserText(h)) || "-"}</td>
                <td class="mono-cell">${amsEsc(h.assetIdFull || amsComputeFullId(a))}</td>
                <td>${amsEsc(h.statusLabel)}</td>
                <td>${amsEsc(typeof amsAccessoriesText === "function" ? amsAccessoriesText(h.accessories) : h.accessories) || "-"}</td>
            </tr>`;
        }).join("")
        : `<tr><td colspan="10" class="empty-note" style="text-align:center;">No lifecycle events recorded yet</td></tr>`;

    document.getElementById("historyModalBody").innerHTML = `
        <p class="form-hint" style="margin-bottom:10px;">
            Full record from creation to end-of-life for <strong>${amsEsc(amsComputeFullId(a))}</strong> - every assign, reassign, return, transfer, and status change (${a.history.length} event${a.history.length === 1 ? "" : "s"}).
        </p>
        <div class="table-wrap"><table class="table">
            <thead><tr><th>Date</th><th>Type</th><th>Action</th><th>Emp Code</th><th>Emp Name</th><th>Department</th><th>Assign To (Subordinate / Actual User)</th><th>Mobile ID (Full)</th><th>Status</th><th>Accessories</th></tr></thead>
            <tbody>${rows}</tbody>
        </table></div>`;
    amsOpenModal("modalHistory");
}

/* =============================================================================
   20) PRINT ASSET ISSUE FORM (per-row, Assigned assets only - self-contained
   so the admin never navigates away from the Asset Master page)
   ===========================================================================*/
function amsOwnedAssetsForEmp(empId) {
    return AST_STATE.assets.filter(a => a.assignedTo === empId && (a.status === "Assigned" || a.status === "In Repair"));
}

function amsSubordinateAssetsForEmpDetailed(empId) {
    const directReports = AMS_STATE_EMPLOYEES_REF().filter(e => e.reportsTo === empId);
    let list = [];
    directReports.forEach(r => {
        amsOwnedAssetsForEmp(r.empId).forEach(a => {
            /* Only assets the subordinate PERSONALLY holds. Skip ones they are
               merely custodian of (real user is a deeper subordinate/free text),
               so an asset does not cascade onto every manager up the chain. */
            if (amsAssetIsDeptOrSub(a)) return;
            list.push({
                ...a, subName: r.name, subEmpId: amsGetEmployeeDisplayId(r),
            });
        });
    });
    return list;
}

function amsGenerateAssetFormNo() {
    const seq = (AST_STATE.formCounters.AIF = (AST_STATE.formCounters.AIF || 0) + 1);
    return `AIF-${String(seq).padStart(6, "0")}`;
}

/* Builds the "Remarks / Notes" section body: live remarks only. */
function amsBuildRemarksLinesHtml(assetsList) {
    const lines = [];
    assetsList.forEach(oa => {
        const text = typeof amsItemPrintRemarksText === "function" ? amsItemPrintRemarksText(oa) : (typeof amsLiveRemarksOnly === "function" ? amsLiveRemarksOnly(oa.remarks) : (oa.remarks || ""));
        if (text) lines.push(`<div><strong>${amsEsc(typeof amsPrintRemarkId === "function" ? amsPrintRemarkId(oa) : amsPrintAssetId(oa))} - Remarks (on record):</strong> ${typeof amsFormatRemarksHtml === "function" ? amsFormatRemarksHtml(text) : amsEsc(text)}</div>`);
    });
    if (!lines.length) lines.push(`<div class="pf-notes-empty">No remarks recorded against the asset(s) in the system.</div>`);
    return lines.join("");
}

/* Builds the separate "Additional Remarks/Notes (IT/HR/Admin)" section: the
   note typed into the pre-print modal (or blank space if nothing was typed),
   with a signature line for the IT/HR/Admin representative. */
function amsBuildAdditionalRemarksHtml(extraRemarks) {
    const content = extraRemarks
        ? amsEsc(extraRemarks)
        : `<span class="pf-notes-empty">(Blank - to be filled in writing by IT / HR / Admin, if applicable)</span>`;
    return `
        <div class="pf-additional-box">
            <div class="pf-additional-content">${content}</div>
            <div class="pf-additional-sign">
                <span>Name &amp; Signature (IT / HR / Admin): _______________________________</span>
                <span>Date: ________________</span>
            </div>
        </div>`;
}

function amsPrintAssetIssueForm(key) {
    const a = AST_STATE.assets.find(x => x.id === key);
    if (!a || a.status !== "Assigned" || !a.assignedTo) {
        alert("Mobile Issue Form is only available for mobiles currently marked Assigned.");
        return;
    }
    const emp = amsGetEmployeeByAmsId(a.assignedTo);
    if (!emp) return;
    AST_STATE.printIssueKey = key;
    document.getElementById("printScopeEmpLabel").textContent = emp.name || getEmployeeFullName(emp);
    const directRadio = document.querySelector('#modalPrintScope input[name="printScopeChoice"][value="direct"]');
    if (directRadio) directRadio.checked = true;
    amsOpenModal("modalPrintScope");
}

function amsConfirmPrintScope() {
    const chosen = document.querySelector('#modalPrintScope input[name="printScopeChoice"]:checked');
    const scope = chosen ? chosen.value : "direct";
    const key = AST_STATE.printIssueKey;
    const a = AST_STATE.assets.find(x => x.id === key);
    const emp = a && a.assignedTo ? amsGetEmployeeByAmsId(a.assignedTo) : null;
    if (!emp) {
        amsCloseModal("modalPrintScope");
        return;
    }
    const includeDirect = scope !== "team";
    const includeTeam = scope !== "direct";
    const owned = amsOwnedAssetsForEmp(emp.empId);
    const splitOwned = amsSplitDirectVsSubordinateAssets(owned);
    const directCount = includeDirect ? splitOwned.direct.length : 0;
    const teamCount = includeTeam
        ? (splitOwned.subordinate.length + amsSubordinateAssetsForEmpDetailed(emp.empId).length)
        : 0;
    const simPrint = typeof amsCollectPrintSimsForEmp === "function"
        ? amsCollectPrintSimsForEmp(emp.amsId || emp.empId)
        : { direct: [], subordinate: [] };
    const simCount = (includeDirect ? simPrint.direct.length : 0)
        + (includeTeam ? simPrint.subordinate.length : 0);
    if (directCount + teamCount + simCount === 0) {
        alert("No holdings match the selected print scope for " + (emp.name || getEmployeeFullName(emp)) + ".");
        return;
    }
    amsCloseModal("modalPrintScope");
    amsGenerateAssetIssueFormPrint(key, "", scope);
}

function amsGenerateAssetIssueFormPrint(key, extraRemarks, printScope) {
    const a = AST_STATE.assets.find(x => x.id === key);
    if (!a || a.status !== "Assigned" || !a.assignedTo) {
        alert("Mobile Issue Form is only available for mobiles currently marked Assigned.");
        return;
    }
    const emp = amsGetEmployeeByAmsId(a.assignedTo);
    if (!emp) return;
    const scope = printScope || "both";
    const includeDirect = scope !== "team";
    const includeTeam = scope !== "direct";
    const owned = amsOwnedAssetsForEmp(emp.empId);
    const subAssetsAll = amsSubordinateAssetsForEmpDetailed(emp.empId);

    /* Assets issued directly to the employee (assigned to them with no
       subordinate/team actual user) stay in "Assets Issued". Assets whose actual
       user is a subordinate/team member (User master record or free text) show
       in the "For Reference" section instead, since they are not personally held
       by the employee. */
    const splitOwned = amsSplitDirectVsSubordinateAssets(owned);
    const directOwned = includeDirect ? splitOwned.direct : [];
    const subOwned = includeTeam ? splitOwned.subordinate : [];
    const subAssets = includeTeam ? subAssetsAll : [];
    const simPreview = typeof amsCollectPrintSimsForEmp === "function"
        ? amsCollectPrintSimsForEmp(emp.amsId || emp.empId)
        : { direct: [], subordinate: [] };
    const simDirect = includeDirect ? simPreview.direct : [];
    const simTeam = includeTeam ? simPreview.subordinate : [];
    const assignmentType = amsAssignmentTypeLabel(
        directOwned.length + simDirect.length,
        subOwned.length + subAssets.length + simTeam.length);

    const title = "Mobile Issue Form";
    const formNo = amsGenerateAssetFormNo();
    const today = amsFormatDate(new Date().toISOString().slice(0, 10));
    const managerEmp = emp.reportsTo ? amsGetEmployeeByAmsId(emp.reportsTo) : null;
    const managerName = managerEmp ? managerEmp.name : "-";

    const termsHtml = typeof amsBuildPrintTermsHtml === "function"
        ? amsBuildPrintTermsHtml("Mobile Issue Form")
        : "";

    const conditionRow = () => ["Good", "Needs Repair / Service", "Damaged"].map(o => `
        <label class="pf-check-inline"><input type="checkbox" disabled> ${o}</label>`).join("");
    const infoBox = (label, value) => `<div class="pf-box"><div class="pf-box-label">${amsEsc(label)}</div><div class="pf-box-value">${value || "&nbsp;"}</div></div>`;

    const infoBoxesHtml = `
        <div class="pf-box-grid cols-2">
            ${infoBox("Employee ID", amsEsc(amsGetEmployeeDisplayId(emp)))}
            ${infoBox("Full Name", amsEsc(emp.name))}
            ${infoBox("Department", amsEsc(emp.dept))}
            ${infoBox("Designation", amsEsc(emp.designation))}
            ${infoBox("Reporting Manager", amsEsc(managerName))}
            ${infoBox("Assignment Type", amsEsc(assignmentType))}
        </div>
        <div class="pf-box-grid cols-2">
            ${infoBox("Expected Return", "Not Specified")}
            ${infoBox("Issued By", "IT / Admin")}
        </div>`;

    const assetTableHtml = `
        <table class="pf-asset-table">
            <thead>
                <tr>
                    <th style="width:30px;">#</th><th>Mobile ID</th><th>Type / Make / Model</th>
                    <th>IMEI No 1</th><th>IMEI No 2</th><th>Battery No</th><th>Charger No</th>
                    <th>Mobile No</th><th>Site</th><th>Date of Issue</th><th>Physical Condition at Issue</th>
                </tr>
            </thead>
            <tbody>
                ${directOwned.length ? directOwned.map((oa, i) => {
                    const mm = typeof amsAssetMakeModel === "function" ? amsAssetMakeModel(oa) : (oa.makeModel || "");
                    const mobileNo = (oa.simMobileNo && oa.simMobileNo !== "0")
                        ? (typeof amsFormatMobileSimNo === "function" ? amsFormatMobileSimNo(oa.simMobileNo) : oa.simMobileNo)
                        : "-";
                    return `
                    <tr>
                        <td>${i + 1}</td>
                        <td class="mono">${amsPrintAssetId(oa)}</td>
                        <td>${amsEsc(oa.type || "-")}${mm ? ` (${amsEsc(mm)})` : ""}</td>
                        <td class="mono pf-wrap">${amsEsc(oa.imei1 || "-")}</td>
                        <td class="mono pf-wrap">${amsEsc(oa.imei2 || "-")}</td>
                        <td class="mono pf-wrap">${amsEsc(oa.batteryNo || "-")}</td>
                        <td class="mono">${amsEsc(oa.chargerNo || "-")}</td>
                        <td class="mono">${amsEsc(mobileNo)}</td>
                        <td>${amsEsc(oa.currentSite || oa.site || "-")}</td>
                        <td>${typeof amsPrintItemIssueDate === "function" ? amsPrintItemIssueDate(oa) : "-"}</td>
                        <td>${conditionRow()}</td>
                    </tr>`;
                }).join("")
                    : `<tr><td colspan="11" style="text-align:center; color:#777;">No mobiles currently on record for this employee</td></tr>`}
            </tbody>
        </table>`;

    const accessoryItems = includeDirect
        ? ((typeof amsPrintDirectHoldingsForAccessories === "function")
            ? amsPrintDirectHoldingsForAccessories(emp.amsId || emp.empId, directOwned)
            : directOwned)
        : [];
    const accessoriesHtml = (typeof amsBuildPrintAccessoriesHtml === "function")
        ? amsBuildPrintAccessoriesHtml(accessoryItems)
        : "";

    const mobileSimPrint = {
        html: typeof amsBuildPrintSimCardsSectionHtml === "function"
            ? amsBuildPrintSimCardsSectionHtml(simDirect, simTeam)
            : "",
        mobileDirect: 0,
        mobileTeam: 0,
        simDirect: simDirect.length,
        simTeam: simTeam.length,
    };

    const subRows = subAssets.map(sa => ({
        id: amsPrintAssetId(sa), type: sa.type, makeModel: sa.makeModel || (typeof amsAssetMakeModel === "function" ? amsAssetMakeModel(sa) : ""),
        site: sa.currentSite || sa.site, holder: sa.subName, holderId: sa.subEmpId,
        imei1: sa.imei1, simMobileNo: sa.simMobileNo,
        issueDate: typeof amsPrintItemIssueDate === "function" ? amsPrintItemIssueDate(sa) : "-",
    }));
    subOwned.forEach(oa => {
        const holderEmp = oa.assignedToSubordinate ? amsGetEmployeeByAmsId(oa.assignedToSubordinate) : null;
        subRows.push({
            id: amsPrintAssetId(oa), type: oa.type, makeModel: oa.makeModel || (typeof amsAssetMakeModel === "function" ? amsAssetMakeModel(oa) : ""),
            site: oa.currentSite || oa.site,
            holder: holderEmp ? holderEmp.name : (oa.assignedSubText || amsAssetHolderLabel(oa)),
            holderId: holderEmp ? amsGetEmployeeDisplayId(holderEmp) : "",
            imei1: oa.imei1, simMobileNo: oa.simMobileNo,
            issueDate: typeof amsPrintItemIssueDate === "function" ? amsPrintItemIssueDate(oa) : "-",
        });
    });
    const subordinateHtml = subRows.length ? `
        <div class="pf-section-bar">Mobiles Currently Assigned to Subordinates (For Reference)</div>
        <table class="pf-asset-table">
            <thead><tr><th style="width:30px;">#</th><th>Mobile ID</th><th>Type</th><th>IMEI No 1</th><th>Mobile No</th><th>Held By</th><th>Employee ID</th><th>Site</th><th>Date of Issue</th></tr></thead>
            <tbody>
                ${subRows.map((sa, i) => {
                    const mm = sa.makeModel || (typeof amsAssetMakeModel === "function" ? amsAssetMakeModel(sa) : "");
                    const mobileNo = (sa.simMobileNo && sa.simMobileNo !== "0")
                        ? (typeof amsFormatMobileSimNo === "function" ? amsFormatMobileSimNo(sa.simMobileNo) : sa.simMobileNo)
                        : "-";
                    return `<tr><td>${i + 1}</td><td class="mono">${sa.id}</td><td>${amsEsc(sa.type || "-")}${mm ? ` (${amsEsc(mm)})` : ""}</td><td class="mono pf-wrap">${amsEsc(sa.imei1 || "-")}</td><td class="mono">${amsEsc(mobileNo)}</td><td>${amsEsc(sa.holder)}</td><td class="mono">${sa.holderId ? amsEsc(sa.holderId) : "-"}</td><td>${amsEsc(sa.site || "-")}</td><td>${amsEsc(sa.issueDate || "-")}</td></tr>`;
                }).join("")}
            </tbody>
        </table>` : "";

    const headerHtml = amsBuildPrintHeader(title, `
        <div class="pf-form-title pf-title-issue">${title.toUpperCase()}</div>
        <div><strong>Form No:</strong> ${formNo}</div>
        <div><strong>Date Generated:</strong> ${today}</div>`, "Asset Management System · IT Infrastructure Department");

    const printContent = `
        <div id="printArea">
            ${headerHtml}

            <div class="pf-section-bar">Issued To</div>
            ${infoBoxesHtml}

            ${includeDirect ? `<div class="pf-section-bar">Mobiles Issued</div>
            ${assetTableHtml}` : ""}

            ${accessoriesHtml}
            ${subordinateHtml}
            ${mobileSimPrint.html}

            <div class="pf-section-bar">Remarks / Notes</div>
            <div class="pf-notes-box">
                ${amsBuildRemarksLinesHtml(directOwned)}
            </div>

            <div class="pf-section-bar pf-bar-accent">Additional Remarks/Notes (IT/HR/Admin)</div>
            ${amsBuildAdditionalRemarksHtml(extraRemarks)}

            ${termsHtml}

            <div class="pf-sign-grid">
                <div class="pf-sign-box">
                    <div class="pf-sign-line"></div>
                    <div class="pf-sign-label">Authorised By<br>Signature &amp; Date</div>
                </div>
                <div class="pf-sign-box">
                    <div class="pf-sign-line"></div>
                    <div class="pf-sign-label">Issued By (IT / Admin)<br>Signature &amp; Date</div>
                </div>
                <div class="pf-sign-box">
                    <div class="pf-sign-line"></div>
                    <div class="pf-sign-label">Employee<br>Signature &amp; Date</div>
                </div>
            </div>

            <div class="pf-footer">
                <span>AMS v4 - Generated electronically</span>
                <span>Internal Ref: ${formNo} &middot; ${directOwned.length} mobile(s) issued &middot; ${directOwned.length} direct, ${subOwned.length + subAssets.length} team${mobileSimPrint.mobileDirect || mobileSimPrint.mobileTeam ? ` &middot; ${mobileSimPrint.mobileDirect} mobile(s), ${mobileSimPrint.mobileTeam} team` : ""}${mobileSimPrint.simDirect || mobileSimPrint.simTeam ? ` &middot; ${mobileSimPrint.simDirect} SIM(s), ${mobileSimPrint.simTeam} team` : ""}</span>
            </div>
        </div>
    `;

    /* ---- Open the print window directly (shared engine from js/print-docs.js) ----
       Landscape orientation gives the multi-column asset table room to breathe. */
    amsPrintDocument(printContent, title, "landscape");
}

/* =============================================================================
   21) IMPORT / EXPORT / TEMPLATE (bulk upload + download - Mobile Master's own
   version, since its fields differ from the generic Master Table engine)
   ===========================================================================*/
const AST_EXPORT_HEADERS = [
    "displayId", "amsAssetId", "type", "category", "make", "model", "modelNumber", "name", "serialNumber",
    "imei1", "imei2", "batteryNo", "chargerNo", "simMobileNo",
    "purchaseSite", "currentSite", "purchaseDate", "warrantyEnd", "status",
    "assignedToEmpId", "assignedToSubordinateEmpId", "vendor", "purchaseCost", "remarks",
    "replacesAssetId", "replacedByAssetId", "fullAssetId",
];
/* Import template deliberately excludes amsAssetId and fullAssetId - both are ALWAYS
   auto-generated by the system and must never be typed in manually. */
const AST_IMPORT_HEADERS = [
    "displayId", "type*", "category*", "make*", "model", "modelNumber", "name", "serialNumber",
    "imei1", "imei2", "batteryNo", "chargerNo", "simMobileNo",
    "purchaseSite*", "currentSite*", "purchaseDate*", "warrantyEnd", "status",
    "assignedToEmpId", "assignedToSubordinateEmpId", "vendor", "purchaseCost", "remarks",
];

function amsExportAssets() {
    const source = typeof amsFilterRows === "function"
        ? amsFilterRows("assetTable", amsToolbarFilteredAssets(), amsAssetTableGetters())
        : amsToolbarFilteredAssets();
    const rows = source.map(a => [
        amsBaseDisplayId(a), a.amsAssetId, a.type, a.category || "", a.make, a.model || "", a.modelNumber || "", a.name || "", a.serialNumber || "",
        a.imei1 || "", a.imei2 || "", a.batteryNo || "", a.chargerNo || "", a.simMobileNo || "0",
        a.purchaseSite, a.currentSite || a.site, amsFormatDate(a.purchaseDate), amsFormatDate(a.warrantyEnd), a.status,
        a.assignedTo || "", a.assignedToSubordinate || "", a.vendor || "", a.purchaseCost || "", a.remarks || "",
        a.replacesAssetId || "", a.replacedByAssetId || "", amsComputeFullId(a),
    ]);
    amsExportXlsx("Mobile_Master_export", AST_EXPORT_HEADERS, rows);
}

function amsDownloadAssetTemplate() {
    const sample = [
        "LT00099", "Laptop", "IT Hardware", "Dell", "Latitude 5430", "", "", "SN-EXAMPLE-001",
        "", "", "", "", "0",
        "Mumbai HO", "Mumbai HO", "13-07-2026", "13-07-2028", "In Store",
        "", "", "Dell India Pvt Ltd", "65000", "Example row - delete before importing",
    ];
    amsWriteWorkbook("Mobile_Master_import_template.xlsx", [
        { name: "Instructions", cols: [{ wch: 90 }], aoa: [
            ["Mobile Master Import Template - Instructions"],
            ["Fields marked with * are required."],
            ["AMS Mobile ID and Full Mobile ID are always auto-generated - do not add them."],
            ["displayId blank = auto-generated, or type an existing legacy ID."],
            ["Dates use DD-MM-YYYY format."],
        ] },
        { name: "Template", aoa: [AST_IMPORT_HEADERS, sample] },
    ]);
}

function amsShowImportSummary(results) {
    const banner = document.getElementById("importSummaryBanner");
    if (!banner) return;
    banner.style.display = "block";
    const added = results.filter(r => r.result === "added").length;
    const updated = results.filter(r => r.result === "updated").length;
    const skipped = results.filter(r => r.result === "skipped").length;
    const errors = results.filter(r => r.result === "error").length;
    banner.textContent = `Import complete: ${added} added, ${updated} updated, ${skipped} skipped, ${errors} error(s). Skipped/error reasons are listed in the report.`;
    amsShowImportReport(results);
}

function amsImportAssetsFile(file) {
    amsReadImportRows(file).then((rows) => {
        rows = rows.filter(r => !(r[0] || "").trim().startsWith("#")); /* drop instruction/comment lines */
        if (!rows.length) { alert("File is empty or unreadable."); return; }
        const headers = rows[0].map(h => h.trim().replace(/\*$/, "")); /* strip the required-marker * before matching */
        const results = [];
        const seenDisplayIds = new Set(); /* within-file duplicate detection */

        if (typeof amsDbSuspendSaves === "function") amsDbSuspendSaves();
        try {
        for (let i = 1; i < rows.length; i++) {
            const raw = rows[i];
            if (!raw.length || raw.every(c => !c)) continue;
            const obj = {};
            headers.forEach((h, idx) => { obj[h] = raw[idx] !== undefined ? raw[idx].trim() : ""; });
            const line = i + 1;
            const record = obj.displayId || obj.type || "(unnamed)";

            /* ---- Reference validation (same lookup tables as the Add form) ---- */
            const typeValid = obj.type && amsTypeBelongsToPage(obj.type, amsPageKind())
                && AMS_DUMMY_ASSET_TYPES.some(t => t.name === obj.type && (!obj.category || t.category === obj.category));
            const siteValid = obj.currentSite && AMS_DUMMY_SITES.some(s => s.name === obj.currentSite);
            const categoryValid = obj.category && amsCategoryMatchesPage(obj.category, amsPageKind());
            if (!typeValid || !siteValid || !categoryValid) {
                const bad = [];
                if (!typeValid) bad.push(`Type "${obj.type}" not in Asset Type Master`);
                if (!categoryValid) bad.push(`Category "${obj.category}" not in Category Master`);
                if (!siteValid) bad.push(`Current Site "${obj.currentSite}" not in Site Master`);
                results.push({ row: line, record, result: "skipped", reason: bad.join("; ") });
                continue;
            }

            /* ---- Within-file duplicate detection on the identity field ---- */
            const identity = (obj.displayId || "").toLowerCase();
            if (identity && seenDisplayIds.has(identity)) {
                results.push({ row: line, record, result: "error", reason: `Duplicate displayId "${obj.displayId}" already used earlier in this file` });
                continue;
            }
            if (identity) seenDisplayIds.add(identity);

            const purchaseDate = obj.purchaseDate ? amsParseDMY(obj.purchaseDate) : "";
            const warrantyEnd = obj.warrantyEnd ? amsParseDMY(obj.warrantyEnd) : "";
            const status = AMS_ASSET_STATUS_OPTIONS.includes(obj.status) ? obj.status : "In Store";

            const existing = obj.displayId ? AST_STATE.assets.find(a => amsBaseDisplayId(a) === obj.displayId) : null;
            if (existing) {
                Object.assign(existing, {
                    type: obj.type, category: obj.category || existing.category, make: obj.make || existing.make, model: obj.model, modelNumber: obj.modelNumber || "", name: obj.name,
                    serialNumber: obj.serialNumber, purchaseSite: obj.purchaseSite || existing.purchaseSite,
                    currentSite: obj.currentSite, site: obj.currentSite,
                    imei1: obj.imei1 || "", imei2: obj.imei2 || "", batteryNo: obj.batteryNo || "",
                    chargerNo: obj.chargerNo || "", simMobileNo: obj.simMobileNo || "0",
                    purchaseDate: purchaseDate || existing.purchaseDate, warrantyEnd: warrantyEnd || existing.warrantyEnd,
                    status, vendor: obj.vendor, purchaseCost: obj.purchaseCost, remarks: obj.remarks,
                });
                if (obj.assignedToEmpId && AMS_STATE_EMPLOYEES_REF().some(emp => emp.empId === obj.assignedToEmpId)) existing.assignedTo = obj.assignedToEmpId;
                if (["Transfer", "Not Working", "Retired / Scrapped", "Replaced"].includes(status)) {
                    if (typeof amsUnlinkMobileSim === "function") amsUnlinkMobileSim(existing, false);
                    existing.assignedTo = null; existing.assignedToSubordinate = null; existing.assignedSubText = null; existing.assignedDepartment = null; existing.assignedDeptText = null; existing.dept = "";
                } else if (typeof amsSyncMobileToSimNumber === "function") {
                    amsSyncMobileToSimNumber(existing, existing.simMobileNo, existing.assignedTo);
                }
                existing.id = amsComputeFullId(existing);
                results.push({ row: line, record, result: "updated", reason: "Existing mobile updated" });
            } else {
                const typeShort = amsTypeShort(obj.type);
                const asset = {
                    amsAssetId: "", displayId: "", isLegacyId: !!obj.displayId, id: "",
                    type: obj.type, category: obj.category || "", make: obj.make, model: obj.model || "", modelNumber: obj.modelNumber || "", name: obj.name || "", serialNumber: obj.serialNumber || "",
                    imei1: obj.imei1 || "", imei2: obj.imei2 || "", batteryNo: obj.batteryNo || "", chargerNo: obj.chargerNo || "", simMobileNo: obj.simMobileNo || "0",
                    purchaseSite: obj.purchaseSite || obj.currentSite, currentSite: obj.currentSite, site: obj.currentSite,
                    purchaseDate, warrantyEnd, status, dept: "", assignedTo: null, assignedToSubordinate: null,
                    vendor: obj.vendor || "", purchaseCost: obj.purchaseCost || "", remarks: obj.remarks || "",
                    history: [],
                };
                AST_STATE.assets.push(asset);
                /* Generate the ID AFTER the push so a max+1 scan sees this row:
                   two new mobiles in the same import then get distinct IDs instead
                   of colliding on the server's record_key (409 -> nothing saves). */
                asset.displayId = obj.displayId || amsGenerateDisplayId(typeShort);
                asset.id = asset.displayId;
                asset.amsAssetId = amsGenerateAmsAssetId(typeShort);
                asset.history = [{ date: new Date().toISOString().slice(0, 10), action: "Added to Inventory (Import)", empId: "", empName: "", empDept: "", assetIdFull: asset.displayId, statusLabel: status }];
                if (typeof amsSyncMobileToSimNumber === "function") amsSyncMobileToSimNumber(asset, asset.simMobileNo, asset.assignedTo);
                results.push({ row: line, record, result: "added", reason: "New mobile added" });
            }
        }
        } finally {
            if (typeof amsDbResumeSaves === "function") amsDbResumeSaves();
        }

        renderAssetTable();
        amsDbSaveAsync("mobiles"); /* persist the imported/updated rows (wholesale PUT) */
        amsDbSaveAsync("simCards");
        amsShowImportSummary(results);
        const fileInput = document.getElementById("assetImportFileInput");
        if (fileInput) fileInput.value = "";
    }).catch((err) => {
        alert("Could not read import file: " + (err && err.message ? err.message : err));
    });
}

/* =============================================================================
   22) SMALL SHARED FORM HELPERS (same pattern as employees.js)
   ===========================================================================*/
function showFormError(id, message) {
    const el = document.getElementById(id);
    if (!el) return;
    el.textContent = message;
    el.classList.add("show");
}

function hideFormError(id) {
    const el = document.getElementById(id);
    if (el) el.classList.remove("show");
}

/* =============================================================================
   23) PAGE INIT
   ===========================================================================*/
async function initMobiles() {
    /* Initial render (waits for the DB-backed collections to load first) */
    if (typeof amsDbEnsureLoaded === "function") await amsDbEnsureLoaded();
    if (typeof amsYieldToBrowser === "function") await amsYieldToBrowser();
    amsSortRegisterRenderer("assetTable", renderAssetTable);
    renderAssetTable();
    if (typeof amsOnDataRefresh === "function") amsOnDataRefresh(renderAssetTable);

    /* Toolbar */
    document.getElementById("searchBox").addEventListener("input", renderAssetTable);
    ["siteFilter", "statusFilter"].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.addEventListener("change", renderAssetTable);
    });
    const astClear = document.getElementById("btnClearFilters");
    if (astClear) astClear.addEventListener("click", () => amsFilterClearAndRender("assetTable"));

    document.getElementById("btnAddAsset").addEventListener("click", amsOpenAddModal);
    document.getElementById("btnAssetExport").addEventListener("click", amsExportAssets);
    document.getElementById("btnAssetTemplate").addEventListener("click", amsDownloadAssetTemplate);
    document.getElementById("btnAssetImport").addEventListener("click", () => document.getElementById("assetImportFileInput").click());
    document.getElementById("assetImportFileInput").addEventListener("change", (e) => {
        if (e.target.files[0]) amsImportAssetsFile(e.target.files[0]);
    });

    /* Detail report downloads (View + Mobile ID Record modals) */
    document.getElementById("btnViewCsv").addEventListener("click", amsDownloadAssetView);
    document.getElementById("btnHistoryCsv").addEventListener("click", amsDownloadAssetHistory);

    /* Row actions + dropdowns */
    amsWireRowActions();
    amsWireQuickAddPopovers();
    amsWireAccessoryAndDeptQuickAdds();

    /* Add/Edit form */
    document.getElementById("fCategory").addEventListener("change", () => {
        amsFillTypeSelect(document.getElementById("fType"), amsPageKind(), document.getElementById("fCategory").value, "");
        amsFillMakeSelect(document.getElementById("fMake"), document.getElementById("fType").value, "");
        amsUpdateAssetIdPreview();
    });
    document.getElementById("fType").addEventListener("change", () => {
        amsFillMakeSelect(document.getElementById("fMake"), document.getElementById("fType").value, "");
        amsUpdateAssetIdPreview();
    });
    document.getElementById("assetForm").addEventListener("submit", amsSubmitAssetForm);

    /* Assign / Edit Mobile Issue */
    document.getElementById("btnConfirmAssign").addEventListener("click", amsConfirmAssign);
    amsWireAssignOtherToggles();
    amsWireAssignNoOldRecord();

    /* Transfer */
    document.getElementById("btnConfirmTransfer").addEventListener("click", amsConfirmTransfer);
    document.getElementById("btnConfirmPrintScope").addEventListener("click", amsConfirmPrintScope);

    /* Replace */
    document.getElementById("replType").addEventListener("change", amsPopulateReplaceSource);
    document.getElementById("replSourceAsset").addEventListener("change", amsUpdateReplaceSelected);
    document.getElementById("btnReplaceAddAsset").addEventListener("click", amsOpenReplaceAddAsset);
    document.getElementById("replaceForm").addEventListener("submit", amsSubmitReplaceForm);

    /* Swap */
    document.getElementById("swapType").addEventListener("change", amsPopulateSwapTarget);
    document.getElementById("swapTargetMobile").addEventListener("change", amsUpdateSwapSelected);
    document.getElementById("swapForm").addEventListener("submit", amsSubmitSwapForm);

    /* Quick-add employee (inline, from the Assign modal) */
    document.querySelectorAll("[data-open-add-employee]").forEach(btn => {
        btn.addEventListener("click", () => amsOpenAddEmployeeModal(btn.getAttribute("data-open-add-employee")));
    });
    document.getElementById("qaEmpSave").addEventListener("click", amsSaveQuickAddEmployee);

    /* Close buttons inside modals + clicking the dark overlay */
    document.querySelectorAll("[data-close]").forEach(btn => btn.addEventListener("click", () => amsCloseModal(btn.getAttribute("data-close"))));
    document.querySelectorAll(".modal-overlay").forEach(overlay => {
        overlay.addEventListener("click", function (e) {
            if (e.target === overlay) amsCloseModal(overlay.id);
        });
    });
}

/*------------------------------------------------------------------------------
#-------------- End of the code : MOBILE MASTER PAGE LOGIC ---------------------
#------------------------------------------------------------------------------*/
