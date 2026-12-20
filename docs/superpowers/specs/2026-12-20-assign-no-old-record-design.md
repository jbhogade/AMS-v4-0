# Assign Modal: "Replaced with Old Asset (NO OLD RECORD)" Checkmark Design

Date: 2026-12-20
Status: Implemented in AMS-Test and mirrored to AMS-v4-0

## Goal

Allow a new asset or mobile to be marked as a replacement for an old asset that
has no record in the system, at the moment it is assigned. This complements the
existing Replace-flow option (`__NO_OLD_ASSET_RECORD__` / `AMS_REPLACE_NO_OLD_RECORD`)
without navigating to the Replace modal.

## User Scenario

A printer that belonged to the RAW Store team / an ex-employee was never
recorded. The manager approved a new printer, which was added in In-Store and
now needs to be assigned to the RAW Store team. While assigning it, the user
ticks "Replaced with Old Asset (NO OLD RECORD) - no old asset record in system"
and records the replacement reason/note on the same form.

## Behaviour

Applies to both `pages/assets.html` (`js/assets.js`) and `pages/mobiles.html`
(`js/mobiles.js`).

### Shared helper (`js/dummy-data.js`)

`amsApplyNoOldRecordReplacement(item, opts)` is the single source of truth for
the no-old-record replacement semantics. `opts` carries `date`, `reason`,
`note`, and `event` (the employee/asset/status/accessory fields for the history
entry).

- Sets `item.replacesAssetId = ""`, `item.replacesPurchaseDate = ""`,
  `item.replacesReason = reason`, `item.replacesNote = note`,
  `item.noOldRecord = true`.
- Appends the lifecycle remark `amsReplacementRemark({ id: "" }, date, reason, note)`
  with kind `"replace"`.
- Pushes one history event via `amsPushItemHistory` with action
  `"Replaced old asset (NO OLD RECORD) - replacement recorded"` and note
  `"Reason: <reason> - <note>"` (matches the Replace flow).
- Returns the normalized replacement fields.

`amsSubmitReplaceNoOldRecord` in both pages is refactored to call this helper,
keeping the Replace-flow output identical.

### Assign modal UI

Inside `#modalAssign` in both pages, after the accessories block:

- A checkbox `#assignNoOldRecord` labelled
  "Replaced with Old Asset (NO OLD RECORD) - no old asset record in system".
- A hint: "Tick when the previous asset has no record in the system (e.g. an old
  printer held by a team or ex-employee). This record becomes the replacement."
- A hidden block `#assignNoOldWrap` (shown when the checkbox is ticked) with
  `#assignReplReason` (same 6 options as the Replace modal, required when shown)
  and `#assignReplNote` (optional text).

### Modal open (`amsOpenAssignModal`)

- `assignNoOldRecord.checked = !!a.noOldRecord`.
- `assignReplReason` prefilled with `a.replacesReason || ""`;
  `assignReplNote` prefilled with `a.replacesNote || ""`.
- `#assignNoOldWrap` visibility synced to the checkbox.

### Wiring

- Checkbox `change` calls `amsSyncAssignNoOldRecordFields()` to toggle the
  reason/note block and the reason `required` attribute. Wired once during page
  init (`initAssets` / mobile init) via a small `amsWireAssignNoOldRecord()`
  helper alongside `amsWireAssignOtherToggles()`.

### Confirm (`amsConfirmAssign`)

- Normal assignment updates run as before (assignment fields, status, dept,
  accessories, mobile SIM sync, normal Assign/Edit history event).
- If the checkbox is ticked:
  - Require `assignReplReason` (alert "Select a reason for the replacement."
    and abort without saving if empty).
  - After the normal assignment event, call
    `amsApplyNoOldRecordReplacement(a, { date: assignDate, reason, note, event })`
    where `event` carries the new employee/asset/status/accessory fields.
  - Notification mentions the replacement was recorded.
- If the checkbox is unticked and `a.noOldRecord` was previously true (Edit
  mode): clear `noOldRecord`, `replacesReason`, `replacesNote`,
  `replacesAssetId`, `replacesPurchaseDate`. Existing history entries are left
  intact.

### Persistence and classifiers

- `noOldRecord` and replacement fields already persist through the collections'
  `data_json` payload; no backend or schema change.
- History classifiers already map actions starting with `"Replaced old asset"`
  to Replace (`amsHistoryEventType`, `amsClassifyEvent`, `distHistoryEventType`).
- View modal already renders the `Replacement: Replaced with Old Asset (NO OLD RECORD)`
  row when `noOldRecord` is set.

## Non-goals

- No SQL Server schema or Django API change.
- No change to the Replace modal's no-old-record behaviour.
- No changes to the exported/imported column sets.

## Verification

- `node --check` on `js/dummy-data.js`, `js/assets.js`, `js/mobiles.js`.
- JSDOM harness `/tmp/opencode/assign_no_old_record.mjs`: checkbox toggles
  fields, missing reason aborts, ticked assign records `noOldRecord` + reason +
  lifecycle remark + both history events (normal Assign then Replace) on assets
  and mobiles, View dialog shows the replacement row, unticking in edit mode
  clears replacement fields while keeping history, unticked assign behaves as
  before.
- `python3 -m unittest discover -s ams/tests -t .` (Django suite) unchanged.
- Manual verification by the user in `AMS-Test` before mirroring to
  `AMS-v4-0`.
