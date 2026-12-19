# Replace With Old Asset (NO OLD RECORD) Design

Date: 2026-12-19
Status: Implemented in AMS-Test and mirrored to AMS-v4-0

## Goal

Support replacing a current asset when the previous asset has no record in the
system at all (a printer held by a team or an ex-employee before the portal
existed). The replacement record is the current asset itself, and no old asset
row is created or linked.

## User Scenario

An ex-employee assigned a printer to the RAW Store team; the manager approved a
new printer. The new printer is added first in In-Store, then Replace is opened
on it and the "Replaced with Old Asset (NO OLD RECORD)" option is selected.

## Behaviour

Applies to both `pages/assets.html` (`js/assets.js`) and `pages/mobiles.html`
(`js/mobiles.js`).

- A sentinel option `__NO_OLD_ASSET_RECORD__` (`AMS_REPLACE_NO_OLD_RECORD`) is
  always appended to the Replace Source dropdown, after the In-Store candidates
  (and after the placeholder when there are none). The hint text mentions the
  option.
- Selecting the sentinel renders a hint in `replSelectedInfo` and hides the
  replacement accessory checklist (no new asset selected).
- Submitting with the sentinel calls `amsSubmitReplaceNoOldRecord(asset)`:
  - keeps the current asset's assignment/status/department (the new printer
    stays with the RAW Store team);
  - sets `noOldRecord = true`, `replacesReason`, `replacesNote`, clears
    `replacesAssetId`/`replacesPurchaseDate`;
  - appends the lifecycle replacement remark and pushes history action
    `"Replaced old asset (NO OLD RECORD) - replacement recorded"`;
  - recomputes the full id via `amsComputeFullId`, notifies, saves, re-renders.
  - the old asset (if any) is untouched.
- View modal shows a `Replacement: Replaced with Old Asset (NO OLD RECORD)` row
  when `noOldRecord` is set.
- History classifiers treat `"Replaced old asset"` as a Replace event:
  `amsHistoryEventType` (`js/assets.js`, `js/mobiles.js`), `amsClassifyEvent`
  (`js/reports.js`), `distHistoryEventType` (`js/asset-distribution.js`).

## Non-goals

- No dummy old asset row is created.
- No change to the normal Replace flow (selecting an In-Store replacement).
- No backend schema change.

## Verification

- `node --check` on `js/assets.js`, `js/mobiles.js`, `js/reports.js`,
  `js/asset-distribution.js`.
- JSDOM harness `/tmp/opencode/replace_unit.mjs`: 30 passed, 0 failed (sentinel
  present with and without candidates, hints, submit semantics, view modal row,
  classifiers on both pages).
