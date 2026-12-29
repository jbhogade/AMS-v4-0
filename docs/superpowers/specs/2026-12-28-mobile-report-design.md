# Mobile Report (Report Master) Design

Date: 2026-12-28
Status: Approved for implementation in AMS-Test (AMS-v4-0 awaits user confirmation)

## Goal

Add a **Mobile Report** panel to Report Master so HR / Admin can answer, for the
whole mobile fleet and for any date window:

- How many mobiles are purchased / in the system
- How many are assigned
- How many were replaced with a reason vs without a reason
- How many are spare (in stock)
- How many are scrap / damaged / not working (to send for e-scrap)

It must work on **existing (old) mobile records as well as future entries** -
no manual backfill file, no stored counters. Everything is computed live from
the SQL-backed mobile collection (`DUMMY_MOBILES`, loaded from
`dbo.ams_mobiles` / `ams_collections`) and each mobile's `history[]` and
`lifecycleNotes[]`, the same way Asset Lifecycle already reads `DUMMY_ASSETS`.

## Confirmed decisions

1. **Purchased** = every mobile record ever added (all rows in the mobile
   collection), including old rows without a `purchaseDate`. Not restricted to
   rows with a purchase date.
2. **Replaced** = each replacement event counted once: normal Replace (old
   mobile status `Replaced`, linked to the new mobile) **plus**
   `Replaced old asset (NO OLD RECORD)` records. A replacement event whose
   recorded reason is missing/blank counts under **Without reason**.

## Where it lives

- New Report Master tab: `data-report="mobile"`, label **Mobile Report**,
  panel `panel-mobile`, placed after the Asset Distribution tab.
- Permission key `report.mobile` in `AMS_PAGE_REGISTRY` (label
  "Report: Mobile") and in `AMS_ROLE_ACCESS_RECOMMENDED` with the same levels as
  the other report panels (Standard User full, Viewer view, Admin full, Super
  Root full, Supreme Root full). Existing rows in a saved `roleAccess` document
  that do not mention `report.mobile` fall back to the recommended defaults.
- New source file `js/mobile-report.js` loaded only by `pages/reports.html`
  (keeps `js/reports.js` manageable and lets the same file be copied to
  AMS-v4-0 later). `js/reports.js` calls its initialise/render hooks.
- `pages/reports.html`: tab button + panel markup, cache-bust query bumps.

## Panel layout

1. **KPI strip** (read-only cards, recomputed from the same filtered rows as
   the table):
   - Purchased (all mobiles)
   - Assigned (status Assigned / In Repair)
   - Spare (`In Store`, unassigned)
   - Replaced - With reason
   - Replaced - Without reason
   - E-scrap (`Not Working` + `Retired / Scrapped`)
   Clicking a card is not required; the table Category dropdown covers filtering.

2. **Filter bar**: Search (Mobile ID, IMEI, serial, make/model, holder),
   Category (All / Purchased / Assigned / Replaced - With Reason /
   Replaced - Without Reason / Spare / E-scrap), Site, From Date, To Date,
   Apply, Clear filters, Print, Export CSV, Export Excel.

3. **Detail table** (one row per mobile or per event as described below) with
   sortable columns and a per-column filter row, using the existing
   `amsSortableTh` / `amsFilterHeadRow` / `amsFilterRows` / `amsSortRows`
   helpers.

## Classification rules

All checks are defensive: missing fields are treated as blank, statuses are
compared case-insensitively after trimming, so old records with partial data
still classify.

**Site** for a mobile: `currentSite || site || purchaseSite`.

**History helper**: read `a.history` (array, may be missing). Date compare is
string ISO (`yyyy-mm-dd`); rows with no parseable date never match a
From/To filter but remain visible when no date filter is set.

### Purchased
- Counted: every mobile row.
- Row date: `purchaseDate` if present, else the date of the first
  `Added to Inventory*` history entry, else blank.
- Detail row: one per mobile (Mobile ID, Type/Make/Model, IMEI, Site, Status
  and current category, Purchase Date, Amount if present).

### Assigned
- Counted: current `status` is `Assigned` or `In Repair` (or `assignedTo` is
  set), i.e. currently held by an employee.
- Row date: `assignedDate` if present, else date of the most recent
  `Assigned*` / `Assignment updated` / `Reassigned*` history entry.
- Holder column: direct employee name (via `amsGetEmployeeByAmsId`) and
  subordinate/team text when present, matching the Mobiles page display.

### Spare
- Counted: `status` is `In Store` and no `assignedTo`.
- Row date: date of the most recent `Returned` or
  `Added to Inventory*` history entry.
- Note: `Transfer` mobiles in transit are not counted as spare (they are not
  assignable In Store); they remain in Purchased and appear under All.

### Replaced
- **Normal replace**: a mobile whose status is `Replaced` (or that has a
  `replacedByAssetId` / a history action starting with `Replaced by` / action
  containing `Replacement`). One event per such old mobile.
  - Event date: date of the `Replaced by ...` history entry, else
    `amsItemReplacementDate`-style lookup, else blank.
  - Replacement mobile ID: `replacedByAssetId` or parsed from the history
    action text.
  - Reason = the `Reason:` text from the history `note` or from the lifecycle
    note `Replacement for ... Reason: ...`. If the reason text is empty or is
    only the literal `Reason:` with nothing after it, the event is
    **Without reason**.
- **No-old-record replacement**: a mobile with `noOldRecord === true` or a
  history action starting with `Replaced old asset`. One event per such
  mobile.
  - Event date: date of that history entry, else `assignedDate`, else blank.
  - Reason = `replacesReason` / `replacesNote` (or parsed from the history
    `note`). Empty reason → **Without reason**.
- The two groups are mutually exclusive per event; a mobile can be both a
  replacement (new side) and later replaced (old side) - those are two separate
  events and each is counted once.

### E-scrap
- Counted: current `status` is `Not Working` or `Retired / Scrapped`.
  - `Not Working` labelled **Not Working**; `Retired / Scrapped` labelled
    **Retired / Scrapped**.
- Row date: date of the matching `Not Working` / `Retired / Scrapped` history
  entry, else blank.
- Reason/Remark column: history `note`/`remarks`, lifecycle notes, or
  `remarks` text if present; otherwise `-`. (The Mobiles page does not ask for
  a separate scrap reason today, so old rows may show `-`; this column simply
  surfaces whatever reason text exists.)
- E-scrap is shown as its own category; these mobiles are not counted as
  Spare/Assigned.

## Table columns (detail table)

Category | Event/Status Date | Mobile ID | Type | Make / Model | IMEI 1 | Site |
Status / Event | Holder / Replacement | Purchase Date | Reason / Remark

- Mobile ID uses `amsComputeFullId(a)` (falls back to stored `id`).
- IMEI uses `imei1` (append `imei2` as ` / <imei2>` when present).
- Type / Make / Model from `type`, `make`, `model`, `modelNumber`.
- Replacement rows show `old → new` in the Replacement column; no-old-record
  rows show `No old record`.
- All text is escaped with `amsEsc`.

## Date filtering

- From/To compares against each row's **event date** as defined above.
- Rows whose event date is blank are always excluded when From or To is set
  (cannot be proven inside the window) and shown when no date filter is set.
- Purchased rows therefore follow purchase date (or first inventory entry).

## Print / Export

- Print: `amsPrintReport("Mobile Report", table)` (existing letterhead engine)
  preceded by a small summary block (counts, filter range, generated date) so
  the printed sheet carries the KPI numbers as well as the table.
- Export CSV / Excel: reuse `amsExportTableToCsv` / `amsExportTableToXlsx` on
  the detail table.
- All three buttons are disabled only if the panel is hidden by access rights
  (same behaviour as other panels).

## Refresh

- Registered with `amsOnDataRefresh` so live SQL refresh updates the panel;
  filter selections (search, category, site, dates) are preserved, same as
  other report panels.

## Verification

- `node --check js/mobile-report.js js/reports.js`.
- New JSDOM harness `/tmp/opencode/mobile_report_unit.mjs` covering:
  - classification of old rows (no dates, no status casing) and new rows;
  - purchased = all rows; assigned; spare; e-scrap; replaced with and without
    reason (normal + no-old-record);
  - date window filtering including blank dates;
  - table columns, KPI counts, CSV row extraction;
  - permission key `report.mobile` present and applied.
- Existing Django tests unchanged (no backend change).
- Manual check after user restart of Django and hard refresh.

## Non-goals

- No backend / SQL schema change, no new API endpoint.
- Not ported to AMS-v4-0 until the user confirms.
