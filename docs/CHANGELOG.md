# AMS-v4-0 change log

## 2027-01-02 — Audit fixes: AMS-v4-0 user Site parity, SQL duplicate indexes, dead code

- **AMS-v4-0 user Site backend parity** (`server/ams_django/ams/db.py`, `views.py`, `database/AMS-v4-0.sql`): the v4 frontend already required a Site on User Master create/edit and read `sess.site`, but the v4 schema and API never stored or returned it. Added nullable `site NVARCHAR(200)` to `dbo.ams_users` and `dbo.ams_user_profiles` (CREATE + idempotent ALTER guards in both `db.py` and the SQL script), `site` in `_USER_COLUMNS`/`_row_to_user`/`users` TableDef, `create_user(..., site, display_name)` and `update_user(..., site=None)`, `site` in login / `profile_dict` / `user_summary` payloads, `site` required on `POST /api/auth/users`, and `site` persisted on user update. **Re-run `database/AMS-v4-0.sql` (or start the API, which applies the ALTER guards) to add the `site` columns to an existing AMS-v4-0 database.**
- **AMS-v4-0 SQL duplicate indexes** (`database/AMS-v4-0.sql`): removed a duplicated `IX_ams_mobiles_status` / `_type` / `_site` block and a duplicated `Employees` section comment.
- **Backup view dead code** (`server/ams_django/ams/views.py`): removed an unreachable duplicate `return` and duplicated `except Exception` block in `backup()`.
- **Tests**: new `UserSiteTests` (5) in both repos' `ams/tests/test_security.py`; Django sqlite suite now 134 tests (same 7 sandbox-only `PasswordChangeGateTests` failures, 7 skipped); idle harness 27/27 both repos; schema audit: `db.py` TableDefs vs SQL columns and SQL columns across both repos now identical, no duplicate indexes, no broken local HTML refs, all JS syntax OK.
- **Restart the Django** server on AMS-v4-0 and re-run `database/AMS-v4-0.sql` so existing databases get the `site` column.

## 2027-01-01 — Idle auto-logout (admin global 5-10 minutes) — parity with AMS-Test

- **Admin global setting** (`pages/settings.html`, `js/settings.js`, `js/dummy-data.js`): new `Auto-logout after inactivity (minutes)` select in Settings > General, visible only to Super Root / Supreme Root. Options 5..10 minutes (default 10); values are clamped to 5..10 on read and save. Stored in the SQL `portalPrefs` document (`idleTimeoutMinutes`) so one choice applies to every user and browser; the General form saves portal name + timeout in a single PUT.
- **Idle watcher** (`js/dummy-data.js`, started from `initLayout` in `js/layout.js`): listens for `mousemove`, `mousedown`, `keydown`, `wheel`, `scroll`, `touchstart`, `click`, `input`; throttled activity resets the countdown, and the last-activity stamp is shared across tabs via `localStorage` (`ams_idle_last_activity`, cleared on logout/session clear). On expiry it calls `amsLogout()` with no warning dialog. A reduced admin timeout takes effect on the next prefs refresh without a reload. The login page does not start the watcher.
- **API guard** (`server/ams_django/ams/views.py`): `PUT /api/collection/portalPrefs` only lets Super Root / Supreme Root change `idleTimeoutMinutes` (other roles keep the admin value), always clamps to 5..10, and preserves the stored timeout when the key is omitted.
- **Seeds**: `portalPrefs` default in `server/ams_django/ams/db.py` and `database/AMS-v4-0.sql` now includes `"idleTimeoutMinutes":10`.
- **Cache-bust**: `dummy-data.js?v=el6` / `?v=wr2` (assets, mobiles), `layout.js?v=pw3` (all pages), `settings.js?v=sql2`.
- **Tests**: new JSDOM harness `/tmp/opencode/idle_logout_unit.mjs` 27/27 on both repos; new `IdleTimeoutSettingTests` (5) in `ams/tests/test_security.py`; Django sqlite suite 129 tests (same 7 sandbox-only `PasswordChangeGateTests` failures, 7 skipped); existing harnesses all green on both repos.
- **Restart the Django** server, then hard-refresh (`Ctrl+F5`).

## 2026-12-31 — Warranty badges + Replaced-not-working status (Assets & Mobiles) — parity with AMS-Test

- **Shared helpers** (`js/dummy-data.js`, block `6a`): `amsTodayIsoDate` (local-timezone today, not UTC), `amsWarrantyInfo` -> `{ key, label, badge }` (`Warranty Expired` red / `Warranty Active` green / `No Warranty Date` grey), `amsWarrantyBadgeHtml`, `amsIsNotWorkingReason` (Damaged / Faulty, Not Working), `amsReplacedReasonOf` (reads `replacesReason` or the `Replaced by ...` history note `Reason: ...`), `amsWasNotWorkingBeforeReplace` (`previousStatus`), `amsIsReplacedNotWorking`, `amsExtraStatusBadgesHtml`, `amsAssetRowClass`, `amsIsWrittenOffAsset`, `amsIsInStockAssetItem`.
- **Assets + Mobiles tables** (`js/assets.js`, `js/mobiles.js`): Warranty End cell now shows the date plus a state pill; Status cell shows the existing pill plus a red **Not Working** pill beside **Replaced** when the old unit was replaced for Damaged / Faulty (or was already marked Not Working before it was replaced); the row gets a subtle tint (red for replaced-not-working, amber for warranty expired). View modal shows the warranty pill, the extra status pill and a `Replacement Condition` row.
- **Stock summary** (`renderAssetStockSummary`, both pages): `Retired/Scrapped + Not Working` now also counts the replaced-not-working units (they are never "In Stock"); plain `Replaced` (e.g. Upgrade) is unchanged.
- **Replace flow** (`js/assets.js`, `js/mobiles.js`): when the old unit was `Not Working` at replace time, `previousStatus = "Not Working"` is stored on it so old records without a reason note still classify correctly.
- **Styles** (`css/assets.css`): `.status-cell .badge + .badge`, `.warranty-cell .badge`, `.ams-row-replaced-nw` / `.ams-row-warranty-expired` row tints (+ hover variants).
- **Cache-bust**: `assets.css?wr1` (assets, mobiles, asset-distribution, sim-cards), `dummy-data.js?v=wr1` (same 4 pages), `assets.js?v=wr1`, `mobiles.js?v=wr1`.
- **Tests**: new JSDOM harnesses `/tmp/opencode/warranty_asset_unit.mjs` (23) and `warranty_mobile_unit.mjs` (15) pass on both repos; existing harnesses still green (assign_no_old_record 50, mobile_report 51, mobile_history 17, error_log 45, refresh 31, pw_checklist 37, password_gate 18); `node --check` clean.
- **Restart the Django** server, then hard-refresh (`Ctrl+F5`).

## 2026-12-31 — Warranty badges + Replaced-not-working status (Assets & Mobiles) (parity with AMS-Test

- **Shared helpers** (`js/dummy-data.js`, block `6a`): `amsTodayIsoDate` (local-timezone today, not UTC), `amsWarrantyInfo` -> `{ key, label, badge }` (`Warranty Expired` red / `Warranty Active` green / `No Warranty Date` grey), `amsWarrantyBadgeHtml`, `amsIsNotWorkingReason` (Damaged / Faulty, Not Working), `amsReplacedReasonOf` (reads `replacesReason` or the `Replaced by ...` history note `Reason: ...`), `amsWasNotWorkingBeforeReplace` (`previousStatus`), `amsIsReplacedNotWorking`, `amsExtraStatusBadgesHtml`, `amsAssetRowClass`, `amsIsWrittenOffAsset`, `amsIsInStockAssetItem`.
- **Assets + Mobiles tables** (`js/assets.js`, `js/mobiles.js`): Warranty End cell now shows the date plus a state pill; Status cell shows the existing pill plus a red **Not Working** pill beside **Replaced** when the old unit was replaced for Damaged / Faulty (or was already marked Not Working before it was replaced); the row gets a subtle tint (red for replaced-not-working, amber for warranty expired). View modal shows the warranty pill, the extra status pill and a `Replacement Condition` row.
- **Stock summary** (`renderAssetStockSummary`, both pages): `Retired/Scrapped + Not Working` now also counts the replaced-not-working units (they are never "In Stock"); plain `Replaced` (e.g. Upgrade) is unchanged.
- **Replace flow** (`js/assets.js`, `js/mobiles.js`): when the old unit was `Not Working` at replace time, `previousStatus = "Not Working"` is stored on it so old records without a reason note still classify correctly.
- **Styles** (`css/assets.css`): `.status-cell .badge + .badge`, `.warranty-cell .badge`, `.ams-row-replaced-nw` / `.ams-row-warranty-expired` row tints (+ hover variants).
- **Cache-bust**: `assets.css?wr1` (assets, mobiles, asset-distribution, sim-cards), `dummy-data.js?v=wr1` (same 4 pages), `assets.js?v=wr1`, `mobiles.js?v=wr1`.
- **Tests**: new JSDOM harnesses `/tmp/opencode/warranty_asset_unit.mjs` (23) and `warranty_mobile_unit.mjs` (15) pass on both repos; existing harnesses still green (assign_no_old_record 50, mobile_report 51, mobile_history 17, error_log 45, refresh 31, pw_checklist 37, password_gate 18); `node --check` clean.
- **Restart the Django** server, then hard-refresh (`Ctrl+F5`).

## 2026-12-29 — Forced password change + last-3 password reuse block (parity with AMS-Test)

Mirrored from AMS-Test (`89d9b82`, `565c876`) so both repos enforce the same password rules:

- **Schema**: `dbo.ams_users.must_change_password` (existing non-seed accounts flagged once via `EXEC(N'UPDATE ...')` dynamic SQL so SQL Server can compile the batch); new table `dbo.ams_password_history` (last 3 hashes per username) + `IX_ams_password_history_username_id`; one-time backfill of current hashes. Added to `server/ams_django/ams/db.py` (`SCHEMA_TABLES_SQL`, `SCHEMA_ALTERS_SQL`, `SCHEMA_INDEXES_SQL`) and `database/AMS-v4-0.sql`. Seed accounts (`operator.sys`, `testadmin`) stay unflagged.
- **API** (`ams/views.py`, `ams/passwords.py`, `ams/db.py`): `require_auth` returns `403 {"code":"password_change_required","error":"Password change required."}` for every endpoint while flagged except `GET/PUT /api/auth/me` (PUT must carry `newPassword`) and `POST /api/auth/logout` (refresh blocked). `login` and `profile_dict` return `mustChangePassword`. New users and admin password resets are flagged; a self change clears the flag. Reuse of the current password or any of the last 3 is rejected with `"New password cannot be the same as one of the last 3 passwords."`. Creating a user now requires Full Name (`displayName`).
- **Frontend**: blocking "Set a new password" overlay on every page (`js/layout.js` `amsPwGateNeeded` / `amsShowPwGate` + live red/green checklist + client-side strength check), `403 password_change_required` handling in `js/dummy-data.js` (`amsApiFetch`, `amsRefreshSessionToken`), `mustChangePassword` stored by `js/login.js`, CSS `.ams-pw-gate*` in `css/main.css`, User Master gains required Full Name field (`pages/user-master.html`).
- **Tests**: `server/ams_django/ams/tests/test_security.py` adds `PasswordReuseTests` and `PasswordChangeGateTests` (same as AMS-Test). Django sqlite suite: 124 tests, 117 OK, same 7 SQL-Server-only `PasswordChangeGateTests` failures as AMS-Test (mock signing key differs from settings `JWT_KEY` in the sandbox); `/tmp/opencode/pw_checklist_unit.mjs` 37/37 on this repo now includes the forced-change gate section; `password_gate_unit.mjs` 18/18; mobile_report 51, error_log 45, refresh 31 all green.
- Cache-bust: `dummy-data.js?v=pw2`, `layout.js?v=pw2`, `main.css?v=pw2`, `login.js?v=pw2` (all pages).
- Upgrade: run `database/Setup-AMS-v4-0.bat` (or let Django startup ALTER/create), **restart the Django** server, hard-refresh (`Ctrl+F5`). Existing non-seed accounts will be asked to set a new password on next login.

## 2026-12-29 — Live password condition checklist (red -> green)

Mirrored from AMS-Test:

- **Shared validator + checklist** (`js/dummy-data.js`): `amsPasswordChecks`, `amsIsValidPassword`, `AMS_PW_MESSAGE` (8-128 chars, uppercase, lowercase, digit, symbol), `amsPasswordChecklistHtml`, `amsPasswordChecklistUpdate`, `amsPasswordChecklistBind`. Each rule row is red until met, then turns green; the `Passwords match` row shows only where a confirm field exists (Profile).
- **Where shown**: Profile > Change Password (`pages/profile.html`, `js/profile.js`) and User Master Add / Edit password (`js/master-table.js`). User Master now blocks weak passwords client-side before calling the API.
- **Styles** (`css/main.css`): `.ams-pw-checks` / `.ams-pw-check`.
- **Tests**: `/tmp/opencode/pw_checklist_unit.mjs` 24/24 against this repo (forced-change gate section skipped - v4-0 has no gate yet); v4-0 harnesses re-run: mobile_report 51, mobile_history 17, error_log 45, refresh 31; Django sqlite 110 OK (7 skipped).
- Cache-bust: `dummy-data.js?v=el5`, `main.css?v=glass3`, `master-table.js?v=fz4`, `profile.js?v=us2` (all pages).
- **Restart the Django** server, then hard-refresh (`Ctrl+F5`).

## 2026-12-29 — Mobile Report + mobile history ledger + Assign To (Subordinate / Actual User)

Mirrored from AMS-Test (`5e01363`, `a2158f1`, `ad26ee0`):

- **Mobile Report** tab (`pages/reports.html`, `js/mobile-report.js`, `css/reports.css`, `report.mobile` registry key): Purchased / Assigned / Spare / Replaced (with + without reason) / E-scrap categories, KPI cards, search (ID / IMEI / make-model / holder / actual user / reason), category / site / date filters, sortable + column-filter table, Print, CSV and Excel export.
- **Table `dbo.ams_mobile_history`** (append-only mobile lifecycle ledger) + `IX_ams_mobile_history_mobile(mobile_id, event_date)` and `IX_ams_mobile_history_action(action)` in `server/ams_django/ams/db.py` and `database/AMS-v4-0.sql`; collection key `mobileHistory` (`ams/access.py` Standard User+); one-time backfill of each mobile's `data_json` `history[]` on Django start and in the SQL script (`backfill_mobile_history()`, idempotent while the table is empty); client-side `amsBackfillMobileHistory()` fallback.
- **Assign To (Subordinate / Actual User)**: `js/mobiles.js` history pushes (assign, no-old-record, replace old/new, swap, return, transfer, not-working, retired/scrapped, exit return, SIM-master issue) snapshot `assignedToSubordinate` / `assignedSubText` onto the ledger row at event time; `amsPushItemHistory` snapshots the current holder for any mobile event missing it. Mobile Report gains the sortable `Assign To (Subordinate / Actual User)` column (User Master `Name (EmpId)`, free text flagged `(Other / Not in User Master)`), holder shows `Direct -> Actual` when names differ, new KPI card + print summary line `Assigned - Other / Not in User Master`; Mobile ID Record modal + history Excel download gain the same column (`amsHistoryActualUserText`).
- **Tests**: Django sqlite suite engine tests 30 OK (`ams/tests/test_engine.py` adds `MobileHistoryTests`); JS harnesses extended for the actual-user column/KPI. `node --check` clean.
- **Restart the Django** server (`run-django.bat` / `python manage.py runserver`), run `database/Setup-AMS-v4-0.bat` on existing databases (or let Django create the table + backfill on start), then hard-refresh (`Ctrl+F5`). Cache-bust: `dummy-data.js?v=el4`, `reports.js?v=el4`, `mobile-report.js?v=el3`, `mobiles.js?v=anr3`.

## 2026-12-25 — Error Log (server + browser errors, Actor Role = System Log)

Mirrored from AMS-Test. Per `docs/superpowers/specs/2026-12-24-error-log-design.md`:

- New table `dbo.ams_error_log` + `IX_ams_error_log_time` in `db.py` and `database/AMS-v4-0.sql`. Schema init creates the table and backfills `actor_role = System Log` on existing error/activity rows whose message is a database-unavailable / 5xx system error.
- `ams/errors.py`, `/api/errors` GET/POST/DELETE, `ErrorLogMiddleware`, JSONL fallback `server/ams_django/error-log-fallback.jsonl`.
- Frontend `js/error-log.js` on every page; Log Report Activity / Error Log tabs; Actor Role forced to `System Log` for system errors even if they previously landed in the Activity Log under the signed-in user's role.
- Cache-bust `?v=el2`.


## 2026-12-21 — Live data refresh (auto-sync open pages from SQL Server)

Pages now refresh their data from SQL Server automatically, without a hard
reload, so a record saved on another tab, browser or workstation appears on
already-open pages. `js/dummy-data.js` adds an ETag-conditional refresh loop
(`amsDbRefresh`, `amsStartLiveRefresh`, `amsFetchAllCollectionsFresh`,
`amsRefreshDeferred` handling): 30 s interval plus tab focus,
visibilitychange and a manual topbar refresh button; `304` responses are a
cheap no-op, `200` payloads update the shared arrays in place and repaint the
current page through `amsOnDataRefresh` callbacks. Refreshes defer while a
save is in flight, a modal is open, the tab is hidden or pending writes need
replaying, and the session cache is now written only after a payload is
applied so a skipped render can never be hidden behind a `304`. Saves
(`amsPersistCollection`) trigger a follow-up refresh so edits converge across
tabs. `js/layout.js` adds the topbar `#liveRefreshBtn` (spinning busy state,
"last synced HH:MM" tooltip); `css/main.css` styles it. Repaint hooks added to
dashboard, assets, mobiles, employees, sim-cards, master-table (consumables,
spare parts, accessories, vendors, user master), access-rights, role-access,
log-report, reports (preserves filter selections), asset-distribution,
company and label-pass-print. Cache-bust: `dummy-data.js?v=sql3`,
`layout.js?v=sql2`, `main.css?v=glass2` and bumped page scripts. Spec:
`docs/superpowers/specs/2026-12-21-live-data-refresh-design.md`. Page/form width: `.app-content` max-width raised 1600 -> 1920 px (2400 px on screens from 2200 px), default modal 560 -> 720 px, `.modal-lg` 760 -> 1040 px, Company form card 760 -> 1180 px, `.form-sheet` 820 -> 1040 px (`main.css`, `company.css`, `employees.css`; cache-bust `employees.css?v=ex6`, `company.css?v=wide1`).

## 2026-12-20 — Assign modal: "Replaced with Old Asset (NO OLD RECORD)" checkmark

The Assign / Edit Assignment modal on Assets and Mobiles now has a
"Replaced with Old Asset (NO OLD RECORD) - no old asset record in system"
checkbox. Ticking it reveals a required Reason for Replacement (same 6
options as the Replace modal) and an optional Replacement Note. Confirming
records the normal assignment, then marks the asset/mobile as the
replacement record (`noOldRecord = true`, `replacesReason`, `replacesNote`,
cleared `replacesAssetId`/`replacesPurchaseDate`), appends the replacement
lifecycle remark and the history action `Replaced old asset (NO OLD RECORD) -
replacement recorded`. In Edit mode the checkbox and fields prefill from the
record; unticking clears the replacement fields while keeping existing
history. The shared helper is `amsApplyNoOldRecordReplacement` in
`js/dummy-data.js`, also used by the Replace flow's no-old-record option.
`js/assets.js` / `js/mobiles.js` cache-bust bumped to `?v=anr1`. Spec:
`docs/superpowers/specs/2026-12-20-assign-no-old-record-design.md`.

## 2026-12-19 — Replace with Old Asset (NO OLD RECORD)

The Replace flow on Assets and Mobiles now has a `Replaced with Old Asset
(NO OLD RECORD)` option for a previous asset that has no record in the
system (e.g. an old printer held by a team or ex-employee). Submitting it
keeps the current (new) asset's assignment/status, sets `noOldRecord`, records
the reason/note in lifecycle history (`Replaced old asset (NO OLD RECORD) -
replacement recorded`) and leaves the new asset as the replacement record. The
View modal shows the NO OLD RECORD marker and Reports/Distribution classify the
event as Replace. Spec:
`docs/superpowers/specs/2026-12-19-replace-old-asset-no-record-design.md`.

## 2026-12-19 — Theme, sidebar pin, notifications in SQL Server

Theme and desktop sidebar Show/Hide are no longer authoritative in
`localStorage`. Each user's preference lives in `dbo.ams_user_preferences`
(`GET/PUT /api/auth/preferences`, also returned by login and `/api/auth/me`),
validated against the 7 glass themes (`obsidian` default; unknown theme -> 400).
Sidebar pin is `sidebarPinned` in the same row. Session mirrors both so every
page renders the right appearance immediately; SQL is the source of truth.

The bell notification list is now a Standard+ collection (`notifications`,
`dbo.ams_notifications`, one row per notification) instead of browser storage.
The bell keeps only an in-memory mirror (max 50); `amsNotifications` is never
written back to `localStorage`.

Legacy localStorage keys (`ams-theme-by-user`, `ams-sidebar-show-by-user`,
`ams_notifications`) are one-time migration inputs: they seed the SQL row only
when it still holds defaults, are never allowed to overwrite an existing
non-default server preference, and are removed after a successful save. The
login page keeps the shared `ams-theme` fallback for display only.

Spec: `docs/superpowers/specs/2026-12-19-sql-user-preferences-notifications-design.md`.

## 2026-12-10 — SQL database backup

The SQL Database Backup tab is now visible to Super Root and Supreme Root
in System Administrator Master. SQL Server writes the `.bak` straight into
`SQL-DB-Backup` as `AMS-v4-0-<date-time>.bak`; the API grants the SQL
service account temporary write access to that folder for the backup and
revokes it afterwards, so no Program Files read is needed. Hard-refresh
(Ctrl+F5).

## 2026-12-08 — SIM/Mobile actual-holder sync

A mobile issued to a subordinate (or free-text actual user) now carries that
holder onto its company SIM, and the reverse link does the same. SIM Card Master
previously showed only the manager's name because the mobile-to-SIM sync copied
just the direct employee.

- Mobile Master -> SIM: `amsSyncMobileToSimNumber` copies
  `assignedToSubordinate` / `assignedSubText` when it issues the linked SIM.
- SIM Master -> Mobile: `amsSyncSimChoiceToMobile` copies the same fields onto
  the linked mobile (when it issues it to the same employee).
- Mobile swap relinks and SIM returns now carry/clear the holder fields, so a
  returned SIM cannot keep a stale subordinate.
- On load, `amsReconcileSimMobileAssignmentHolders()` repairs existing linked
  pairs by filling only the side that is missing holder data; it never
  overwrites an existing value, and the network load persists the fix.

## 2026-12-08 — Argon2id password hashing and static-file hardening

New passwords in the Django backend are hashed with
**Argon2id** (64 MiB memory, 3 passes, 2 lanes) instead of PBKDF2-SHA256.
Hashes are stored as a PHC string in `ams_users.password_hash`:
`$argon2id$v=19$m=65536,t=3,p=2$<salt>$<digest>` (base64, no padding). The
`password_salt` column still holds the 32-char hex salt for schema/seed
compatibility.

- Uses Python `argon2-cffi` 25.1.0; verified with a fixed test vector.
- **Legacy PBKDF2-SHA256 rows still verify** (100 000 iterations, 32-byte
  digest, upper-case hex), so existing logins keep working without a reset.
- Seed-account detection now recognises Argon2 hashes, so a real seeded
  password is not overwritten on every restart.
- `ams_django/requirements.txt` adds `argon2-cffi`.
- Django's frontend file view blocks `/server`, `/database`, `.git`, any
  dotfile segment and `SQL-DB-Backup`/`*.bak`. Previously
  `/server/ams_django/.env` and database dumps were downloadable same-origin.

## 2026-11-15 — Graphite Teal appearance and split login

Default Theme is **Graphite Teal**. Nine palettes (graphite, midnight,
slate-blue, forest, plum, gold, ice, paper, contrast). Inter font.
Dark sidebar + light content. Split login (hero left, form right).
Apple / macOS / iOS / iPadOS Style UI is unlinked (`css/ui-styles.css`
kept on disk, not loaded). Old saved names map: dark-grey -> graphite,
lite -> paper, purple -> plum, dark-gold -> gold. Cache-bust `?v=gt2`.
Hard-refresh (Ctrl+F5).

## 2026-11-12 — A4 sticker grid for Display ID labels

Display ID Number print uses a fixed A4 sheet: 7 columns x 16 rows.
Margins 0.7cm top/bottom and 0.5cm left/right, 0.3cm gaps between
the 7 columns (6 gaps), no row gaps, rounded sticker cells.
Sticker size is 26mm x 17.6875mm so the grid fills A4 exactly
(ruler 2.5cm x 1.7cm). Gate Pass print is unchanged.

## 2026-11-12 — Company address on Gate Pass only

Company address prints only on Laptop Gate Pass. It is not shown on
Asset / Mobile / SIM Issue Forms, Asset Handover Form, Report Master
prints, or Report Appearance.

## 2026-11-12 — SQL Server instance auto-detect (removed)

The startup auto-detect feature was removed. The backend now reads
`AMS_DB_SERVER` from `.env`.

## 2026-11-11 — Dropdown A-Z sort with PIN-first

Dropdowns sort alphabetically. Assign To (Subordinate) keeps None and
Other / Not in User Master pinned at the top. Same for SIM Assign
Subordinate. Other name lists (sites, types, departments, vendors,
employees, master-table selects) are A-Z.

## 2026-11-11 — Laptop Gate Pass print text

Gate Pass print uses: Laptop Gate Pass; Serial No., Asset Code No.
(Display ID), Employee Name, Employee ID, Company Address from Company
Master; Stamp & Signature.

## 2026-11-11 — Asset Issue Form remark Display IDs

Remarks on Asset Issue Form now use the full Display ID (Site +
Department shortnames) for assigned non-legacy assets and mobiles.
Legacy / custom IDs stay unchanged.

## 2026-11-11 — Full Display ID site/department shortnames

Assigned non-legacy assets and mobiles now show Site + Department
shortnames on the Display ID (including Label/Pass Print). Lookup is
case-insensitive and uses Department Master plus the employee AMS ID
when needed. Legacy / custom IDs stay unchanged.

## 2026-11-11 — Label/Pass Print Master

Label/Pass Print Master (System Admin) has Display ID Number and Gate
Pass tabs. Display IDs are tiles with Select all, Copies, hover
details, Excel Download, and Print. Display ID Number: Asset Master by
type plus Mobiles. Gate Pass: laptops only.

## 2026-10-28 — Default Style is Apple

Default Theme stays **Dark Grey**. Default Style is now **Apple**
(was Plain). HTML `data-ui-style="apple"`. Users with no saved Style
get Apple. Saved per-user Style is unchanged. Cache-bust `?v=v40u`.
Hard-refresh (Ctrl+F5). If Style still shows Plain, pick Apple once.

## 2026-10-27 — Nine themes (Dark Grey default) + Appearance Style

Same nine palettes as AMS-Test. Default Theme is **Dark Grey**. Default
Style is **Apple**. Optional Styles: Plain, macOS, iOS, iPadOS.

- Topbar and login: Theme + Style dropdowns.
- Settings > Appearance: Theme gallery (9) and Style gallery.
- Saved per signed-in username (`ams-theme-by-user`, `ams-ui-style-by-user`).
- Removed names map: platinum/blue -> dark-grey, obsidian -> midnight,
  teal -> ice, emerald -> forest, violet -> purple, wine/rose-gold/amber/copper
  -> dark-gold, crimson -> contrast.
- `applyTheme` no longer forces `data-ui-style="plain"`.
- Cache-bust `?v=v40u` on `css/themes.css`, `css/ui-styles.css`, `js/theme.js`.

Hard-refresh (Ctrl+F5). Try Dark Grey + Apple, then Plain.

## 2026-10-23 — Django HTTPS packages

`server/ams_django/requirements.txt` now includes `uvicorn==0.34.2` and
`cryptography==50.0.2` so HTTPS can be installed with
`pip install -r requirements.txt`. `runserver` stays HTTP-only;
`runserver_plus` is not available. Also added `cryptography` (and
`PyJWT` where it was missing) to `requirements-2*.txt`.
`run-django.bat` upgrades pip first when a newer release is available.
HTTPS: run `run-django-https.bat` (creates `cert.pem` / `key.pem`) and open
`https://127.0.0.1:8000/`.

## 2026-10-21 — Mobile Master labels, Model Number, Swap Mobile

Mobile Master user-facing text now says Mobile (not Asset): IDs, types,
stock, transfer/replace/history, issue form, notifications. Internal field
IDs are unchanged.

Optional **Model Number** sits beside Mobile Model on Add/Edit. It shows in
View, CSV, table Make/Model, print Type/Make/Model, import/export. SQL column
`ams_mobiles.model_number`.

New **Swap** action (Replace is unchanged): Assigned↔Assigned or Assigned↔In
Store. Holders are exchanged. If either phone has a SIM, you must choose
**Move SIM with holder** or **Keep SIM in this phone**. History is written
on both phones and on SIMs when a SIM is involved. Swap includes optional
**Common / Supportive Accessories**, saved on the mobile the original holder
receives.

Hard-refresh (Ctrl+F5).

## 2026-10-20 — SIM Assign To (Subordinate / Actual User)

SIM Assign / Reassign / Edit Issue now has **Assign To (Subordinate /
Actual User)** matching Asset Assign: optional employee, Other (free
text), and + quick-add. Table shows `Direct → Holder`. View, CSV, print
(Issued vs For Reference), owned/team counts, and Exit follow the same
rules as assets and mobiles.

Hard-refresh (Ctrl+F5).

## 2026-10-20 — Exit checklist includes mobiles and SIMs; print remarks use base IDs

Employee Exit now lists mobiles and SIM cards to return (same as assets),
and counts them on subordinate handover. Issue / Handover **Remarks /
Notes** use the base ID (`LT25SLPD`, `SIM-000001`) instead of appending
site/department (`LT25SLPDSLPRD`, `undefinedPRD`).

Hard-refresh (Ctrl+F5).

## 2026-10-20 — Mobile Issue Form print scope

Mobile Master **Print Issue Form** now asks Direct / Team / Both before
printing, matching Asset Master: directly assigned mobiles only, plus
team mobiles, or team only. SIM sections follow the same choice.

Hard-refresh (Ctrl+F5).

## 2026-10-19 — Print mobile remarks with asset remarks

When an employee also has mobiles assigned, the Issue Form **Remarks /
Notes** section now lists each mobile's on-record remarks in the same
style as assets (`Mobile ID - Remarks (on record)`). Applies to Asset
Master and Employee Master prints. Handover already included returned
mobiles.

Hard-refresh (Ctrl+F5).

## 2026-10-19 — One SIM Card per mobile

Mobile Master no longer lists a SIM that is already linked to another
phone. Add / Edit **Mobile No (SIM Card)** and Assign hide those numbers
(the current phone's own SIM stays selectable). Saving a taken number is
blocked.

Hard-refresh (Ctrl+F5).

## 2026-10-19 — Print Date of Issue on issued and subordinate holdings

The Issue Form header no longer has a single **Date of Issue** box. Each
issued and subordinate (For Reference) row now has its own **Date of Issue**
column, taken from that item's last assignment date.

- Asset / Mobile / SIM issued tables and subordinate tables.
- **Date Generated** in the letterhead is unchanged. Handover Form is unchanged.

Hard-refresh (Ctrl+F5).

## 2026-10-19 — Print accessories are only those selected at assignment

The Issue Form **Accessories / Items Included** section now lists only the
accessories ticked in Assign / Replace **Common / Supportive Accessories
(optional)**. If none were selected, the section is omitted.

Hard-refresh (Ctrl+F5).

## 2026-10-18 — Print Date of Issue uses the assignment date

Asset Issue Form / SIM Card Issue Form previously put today's date in
**Date of Issue**, so a print taken later than the assignment showed the
wrong handover date.

- **Date of Issue** now comes from the item's last assignment (`assignedDate`
  / `issueDate`, else the newest "Assigned" / "Reassigned" / "Assignment
  updated" history row).
- **Date Generated** in the letterhead is still the day the form is printed.
- Applies to Asset Master, Mobile Master, SIM Card Master, and Employee
  Master issue prints. Handover Form is unchanged (Date of Exit + Form
  Generated).

Hard-refresh (Ctrl+F5).

## 2026-10-18 — Plain solid surfaces (theme / UI style)

The portal now uses opaque, plain surfaces instead of frosted glass, matching
AMS-Test and cutting GPU/RAM use on older machines.

- Every page, `index.html`, and `login.html` now set `data-ui-style="plain"`;
  `applyTheme()` / `applyUiStyle()` pin it to plain, so a previously saved
  "glass" value is overwritten.
- `css/ui-styles.css` is the flattened plain stylesheet: no `backdrop-filter`,
  no Halo streaks/lattice, no `color-mix` glass fills. Cards, sidebar, topbar,
  modals, menus, inputs, and table headers use the theme's solid tokens.
- Login pane uses the solid card/field/button tokens (gold-to-charcoal gradient
  and blurred pane removed). Colour palettes in `css/themes.css` are unchanged,
  and the Theme dropdown still works exactly as before.

Hard-refresh (Ctrl+F5) so the browser drops the cached stylesheet.

## 2026-10-18 — Faster startup data load and Replace accessories

Startup no longer pays ~28 sequential queries for the business collections.

- **Bulk endpoint:** `GET /api/collections` returns every collection in a
  single SQL round-trip (`db.get_all_collections`). The frontend uses it once
  and falls back to per-collection loads if it fails.
- **ETag / 304:** the bulk response carries an `ETag` built from row counts and
  newest `updated_at`, and the frontend keeps the payload in `sessionStorage`,
  so moving between pages revalidates with a 304 instead of re-downloading.
- **Parallel account load:** `/api/auth/users` is fetched at the same time as
  the collections instead of after them.
- **Earlier kickoff:** the load starts as soon as `dummy-data.js` runs when a
  session exists, overlapping the rest of the page boot.
- **Response compression:** gzip/brotli enabled for API and static responses.
- **Seed accounts:** startup skips the two expensive PBKDF2 re-hashes when the
  seeded rows already verify, so the API reaches "ready" noticeably sooner.
- **Replace Accessories:** the Replace modal on Assets and Mobiles now has an
  optional Common / Supportive Accessories checklist with the usual quick-add.
  It pre-fills from the selected replacement asset (falling back to the old
  asset) and is saved onto the replacement record.

Restart the backend, then hard-refresh (Ctrl+F5).

## 2026-09-27 — Unused connections and page links

Sidebar, Profile, and login redirects now resolve from both the dashboard
and `/pages/` (`amsHref`). Unused CORS policy removed (UI is same-origin).
Settings no longer has Reset Demo Data. Stale "not connected" comments
updated. Hard-refresh (Ctrl+F5).

## 2026-09-24 — Vector glassy login pane, gold-to-charcoal backdrop

Login card uses Vector pane glass (theme tokens, no Halo SVG field).
Backdrop is a smooth accent-to-charcoal gradient instead of the lattice.
Username / password only. Hard-refresh (Ctrl+F5).

## 2026-09-23 — Platinum default, clearer glass, Django migrate

Default Theme stays Platinum. Glass panels are more transparent.
Django `DATABASES.OPTIONS` includes `extra_params: TrustServerCertificate=yes`
so `python manage.py migrate` works with ODBC Driver 18. README Django
steps include migrate. Hard-refresh (Ctrl+F5).

## 2026-09-21 — Lookup seeds and role-locked Access Rights

Empty master tables now seed SIM operators/plans, consumable
categories/units, spare-part categories, and vendor categories (same
lists as AMS-Test). Access Rights checklists lock Log / Access Rights /
Role Access to the role floor. SQL backup stays off live. Hard-refresh
(Ctrl+F5).

## 2026-09-19 — Theme already live; API errors show server text

Glass Platinum Theme stays the default. Failed API calls now show the
server message instead of a bare "API error 500". Role Access fills
missing page keys. SQL Database Backup is not on live. Hard-refresh
(Ctrl+F5).

## 2026-09-18 — Date field typing and month/year jump

Glass calendar stays. Type in the date box as before. Open the calendar
from the icon on the right (or Alt+ArrowDown). Click the month or year
in the calendar header to jump, then pick a day. Hard-refresh (Ctrl+F5).

## 2026-09-17 — Port AMS-Test UI to live AMS-v4-0

Glass Theme (Platinum default, Blue removed), login Theme dropdown,
per-user Theme and sidebar Show/Hide, Actions menus, themed date picker,
max+1 IDs, import date parse, For Reference cascade. Live cut stays
blank except logins. Database remains `AMS-v4-0`. Hard-refresh (Ctrl+F5).

## 2026-09-11 — Live blank cut (AMS-v4-0)

Live database is `AMS-v4-0`. Masters and business records start empty.
Login accounts are kept: `operator.sys` / `Sr#Ops@2026` and
`testadmin` / `Admin@#$12345`. AMS-Test stays on `AMS-TEST`.

## 2026-09-11 — Desktop sidebar hide (icon-only)

Desktop sidebar can collapse to a 64px icon rail so lists get more width.
Hover or keyboard focus peeks master names over the page; the peek
closes on leave unless Show is pinned (`localStorage` `ams-sidebar-show`).
Collapsed and peek keep Main / People / Inventory / Admin as a short
line so icons do not jump. Default is collapsed. Mobile hamburger
drawer is unchanged.

Hard-refresh (Ctrl+F5). Use the topbar rail button next to the page title.

## 2026-09-10 — Load speed + light chrome (Approach C)

List pages skip SheetJS until Import / Export / Template. Shared scripts
use `defer`. Type-in column filters wait ~150ms before re-drawing.

- Menu, bell, caret, lock, and dashboard KPI icons are SVG, not emoji.
- List toolbar and stock/KPI tiles are a little tighter.
- Dashboard KPI row shows a skeleton until numbers load.
- Import / Export / Template headers were checked against form fields;
  no header changes. Spec:
  `docs/superpowers/specs/2026-09-10-ui-performance-c-design.md`.

Hard-refresh (Ctrl+F5). Open Assets, type in a column filter, then use
Template / Export once (first Excel click may pause while the library
loads).

## 2026-09-09 — Excel filters: type-in only

Column filters keep the type-in row under headers. The funnel dropdown
button and unique-values checklist are removed. Click-to-sort on the
header is unchanged. Clear filters still empties the type-in row.
Hard-refresh (Ctrl+F5).

## 2026-09-09 — Appearance Style (surface look)

Color Theme and Style are independent. Mix any of the 11 themes with a
surface look: Default, Liquid Glass, Glassmorphism, Claymorphism,
Neomorphism, Skeuomorphism, Minimalism.

- Topbar: Style dropdown next to Theme. Settings > Appearance: Style gallery.
- Saved in the browser as `ams-ui-style`. Default is the current solid look.
- Layout, tables, Excel filters, and Role Access are unchanged.
- Quick-add (+) popovers stay opaque. Excel type-in filter inputs
  follow Theme and Style.
- Spec: `docs/superpowers/specs/2026-09-09-appearance-style-design.md`.

Hard-refresh (Ctrl+F5). Try Dark Grey + Glassmorphism, then Default.

## 2026-09-08 — Excel-style column filters

Every list table can be filtered by any data column.

- Type-in row under headers (contains; numbers also accept = > < >= <= != and n-m).
- Funnel on each header: unique-values checklist, like Excel AutoFilter.
- Toolbar keeps Status + Site (Active on lookup masters). Extra dropdowns
  (Department, Type, Make, Operator, Plan) moved into the columns.
- Click-to-sort is unchanged. Actions columns are not filterable.
- Settings, Company, Profile, Add/Edit forms, and Role Access (edit
  matrix) are unchanged. Spec:
  `docs/superpowers/specs/2026-09-08-excel-column-filters-design.md`.

Hard-refresh (Ctrl+F5). On Employees, type a designation or use the
funnel on Owned / Team. Clear filters resets the column row. Funnel
Select All / OK uses the full unique list (not only the search-visible
boxes). Unchecking every value hides all rows. Exports and report print
follow the on-screen column filters. Log, Access Rights, and each
Report panel have Clear filters.

## 2026-09-08 — Opaque quick-add (+) popovers

Department / Designation (+) on Add/Edit Employee used `--bg-surface`,
which was removed in the theme rename. The popover had no background and
showed the form through it.

- Employee popover and import banner now use `--bg-elevated`.
- Same solid panel on Assets, Mobiles, SIM, Vendor, and master-table (+)
  popovers so they sit above the modal instead of blending into it.
- Replace-modal selected-asset box: leftover `--primary` / `--bg-soft`
  mapped to `--accent` / `--bg-elevated`.

Hard-refresh (Ctrl+F5). Open Add Employee and click + beside Department
or Designation; the small panel should be fully opaque.

## 2026-09-08 — Role Access Recommended matrix (None / View / Full)

Role Access Master uses the Recommended sheet from
`docs/AMS-Role-Access-Matrix.xlsx`. No SQL schema change: the matrix is
JSON in `ams_documents` (`record_key` = `roleAccess`).

- Levels: **None** (hidden), **View** (open, cannot save), **Full**.
- Viewer is View on operational pages; Settings stays Full (theme/font).
- Admin gets lookup masters + User Master; not Company, Log, or security pages.
- Super Root adds Company + Log. Supreme Root only: Access Rights and Role Access.
- Legacy true/false maps migrate to this matrix on next load and are saved
  back to `ams_documents`. Hard-refresh (Ctrl+F5). Sign in as Supreme Root
  and open Role Access Master to confirm. Reset to Suggested Defaults if a
  custom map should be replaced.

## 2026-09-08 — Asset Type by Category (Used on)

Assets Master and Mobile Master only offer Asset Types that belong to
Categories tagged for that page.

- **Asset Type Master:** required **Asset Category**. SQL `ams_asset_types.category`.
- **Asset Category Master:** required **Used on** (`Assets` / `Mobiles` / `Both`).
  SQL `ams_asset_categories.used_on`.
- **Assets Master:** Types whose Category Used on is Assets or Both
  (IT Hardware, IT Materials). **Mobile Master:** Mobiles or Both
  (Communication).
- Add/Edit cascade: Category (page-scoped) → Type → Make. Category sits
  above Type on the form.
- **Plus (+):** `+ Category` saves Used on for the current page.
  `+ Type` inherits the selected Category. `+ Make` still inherits Type.
- Untagged Types/Categories stay in their master lists but are hidden on
  Assets/Mobiles until tagged.
- Spec: `docs/superpowers/specs/2026-09-08-asset-type-by-category-design.md`.

Restart the API or re-run `database/AMS-v4-0.sql`, then hard-refresh
(Ctrl+F5). Tag Categories (Used on) and Types (Category) before they
appear on Add Asset / Add Mobile.

## 2026-09-08 — Asset Make by Asset Type

Asset Make Master works like Accessory Master: each Make belongs to one
Asset Type. Add Asset / Add Mobile Make lists only Makes for the selected
Type.

- Uniqueness: Make Name + Asset Type (Dell + Desktop and Dell + Laptop
  are two rows). Hidden `makeCode` (`MAKE-000001`).
- Untagged legacy Makes stay in Make Master but are hidden in dropdowns
  until you pick a Type.
- SQL: `ams_asset_makes.make_code`, `asset_type`; `record_key` is
  `makeCode`. Index `IX_ams_asset_makes_asset_type`.
- Spec: `docs/superpowers/specs/2026-09-08-asset-make-by-type-design.md`.
