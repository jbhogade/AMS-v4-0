# Asset Management System (Web Portal) - v4.0

A web portal for recording company **assets**, **consumables**, **spare parts** and **equipment accessories**.

> **This is AMS-v4-0** - the live portal backed by SQL Server database `AMS-v4-0`. Masters and business records start empty. Login accounts are seeded. Use **AMS-Test** (`AMS-TEST`) for testing and upgrades.

## Live Mode (SQL Server + Django)

The portal is gated by `login.html`. On a Windows machine with SQL Server:

1. **Setup DB** (once): double-click `database\Setup-AMS-v4-0.bat` (or let the backend auto-create the DB on first run).
2. **Connection**: copy `server\ams_django\.env.example` to `.env` and set `AMS_DB_SERVER` to your SQL Server instance (default `localhost` or `localhost\SQLEXPRESS`).
3. **Run the backend**:
   ```
   cd server\ams_django
   run-django.bat
   ```
   The backend serves BOTH the API and the frontend on one URL (open it in your browser).
4. **Log in** with a seeded account:
   - `operator.sys` / `Sr#Ops@2026` (Supreme Root - for system administration)
   - `testadmin` / `Admin@#$12345` (Super Root - the everyday admin account; use this so end users never need the Supreme Root login)

Live cut: lookups, employees, assets and other masters start empty. Only login accounts are seeded.

How it works: business data is stored in per-entity SQL tables (plus `data_json` on each row). The frontend loads every collection at startup and PUTs a collection back whenever the in-memory data changes (`js/dummy-data.js` data layer). Login accounts live in `dbo.ams_users` (PBKDF2-SHA256 hashed passwords, JWT sessions). User profiles live in `dbo.ams_user_profiles`.

Live data refresh: already-open pages sync from SQL Server automatically - a 30 s ETag-conditional check plus tab focus/visibility and the topbar refresh button pull in rows saved from other tabs, browsers or workstations and repaint the page without a hard reload. Refreshes wait while a save is in flight or a modal is open; saves trigger a follow-up refresh so edits converge across tabs. See `docs/superpowers/specs/2026-12-21-live-data-refresh-design.md`.

Error Log: Log Report (`pages/log-report.html`) has an **Error Log** tab next to Activity Log (Super Root / Supreme Root only). Server and browser errors are stored in `dbo.ams_error_log` with **Actor Role `System Log`**. Database-unavailable messages that previously appeared in the Activity Log under the signed-in role are re-filed as System Log. See `docs/superpowers/specs/2026-12-24-error-log-design.md`.


Account management: the **User Master** page (`pages/user-master.html`) now has a password field - new accounts are synced to `dbo.ams_users` via the API so they can actually log in. The topbar user chip (display name, **My Profile**, **Logout**) opens the profile page (`pages/profile.html`) to edit profile fields or change the password.

## Folder Structure

```
AMS-v4-0/                       <- live portal (SQL Server database AMS-v4-0)
├── login.html                 <- sign-in gate (live session required everywhere)
├── index.html                 <- Dashboard page (main landing page)
├── pages/                     <- All other pages (added one-by-one)
│   ├── _page-template.html    <- Template / cheat-sheet for building new pages
│   ├── employees.html         <- Employee Master (built)
│   ├── assets.html            <- Asset Master (built - Phase 5)
│   ├── mobiles.html           <- Mobile Master (phones / handhelds, linked to SIM)
│   ├── asset-distribution.html<- Per-employee Direct vs Team asset holdings
│   ├── consumables.html       <- Consumable Master (built - Phase 6A)
│   ├── spare-parts.html       <- Spare Parts Master (built - Phase 6B)
│   ├── accessories.html       <- Accessory Master (built - Phase 9A)
│   ├── sim-cards.html         <- SIM Card Master - mobile SIMs issued to employees (phone tracked separately as an Asset)
│   ├── masters.html           <- lookup masters (Asset Type/Category/Make, Site, Department, Designation) - embedded in the hub
│   ├── system-admin.html      <- System Administrator hub - tabs lazy-load the lookup masters + Company via ?embed=1
│   ├── company.html           <- Company Master - single-record form (default hub tab)
│   ├── user-master.html       <- User Master - roles/guards via the "Viewing As" simulator
│   ├── access-rights.html     <- Access Rights Control Master - per-user page access (Supreme Root, hub tab)
│   ├── role-access.html       <- Role Access Master - Role x Page default access matrix (Supreme Root, hub tab)
│   ├── log-report.html        <- Log Report - activity audit trail (Super Root / Supreme Root, hub tab)
│   ├── reports.html           <- Report Master - 7 tabs (lifecycle, issue/handover forms, consumable & spare-parts stock reports)
│   ├── vendors.html           <- Vendor Master - CRUD + "Used By" guard (built, hub tab)
│   ├── profile.html           <- My Profile (display name, contact, password)
│   └── settings.html          <- Settings - portal preferences hub (Appearance/General/Notifications/Data)
├── server/ams_django/         <- Django backend (SQL Server, JWT, serves the UI)
├── database/AMS-v4-0.sql      <- SSMS setup script (idempotent)
├── database/Setup-AMS-v4-0.bat<- sqlcmd setup script (Windows)
├── css/
│   ├── themes.css          <- 7 glass palettes + bundled DM Sans/Manrope (Obsidian default)
│   ├── ui-styles.css       <- unused leftover (not linked; Apple/macOS styles removed)
│   ├── main.css            <- shared layout & components (incl. font-size attr)
│   ├── dashboard.css       <- dashboard-only styles
│   ├── master-table.css    <- generic master-table engine styles
│   ├── assets.css          <- asset-master-only styles
│   ├── embed-mode.css      <- ?embed=1 hides sidebar/topbar for hub iframes
│   ├── system-admin.css    <- hub tab styling
│   ├── company.css         <- company form layout
│   ├── reports.css         <- report tab bar + filter rows
│   ├── role-gate.css       <- shared role-gated page styles (viewing-as bar, access-denied, actor badges)
│   ├── access-rights.css   <- access-rights checklist modal styles
│   ├── role-access.css     <- role-access matrix styles
│   └── settings.css        <- Settings page tab strip, theme gallery, stat rows
├── js/
│   ├── dummy-data.js       <- DB/API layer + in-memory cache + helpers
│   ├── theme.js            <- Theme dropdown (per-user map; Obsidian default)
│   ├── login.js            <- login submit + session + first-login Theme seed
│   ├── app.js              <- shared helpers (escape, badges, formatting)
│   ├── layout.js           <- sidebar + header; per-user sidebar Show/Hide pin
│   ├── dashboard.js        <- renders the dashboard page
│   ├── employees.js        <- Employee Master page logic
│   ├── assets.js           <- Asset Master page logic
│   ├── mobiles.js          <- Mobile Master page logic
│   ├── master-table.js     <- generic CRUD engine for lookup masters
│   ├── master-configs.js   <- AMS_MASTER_CONFIGS registry (drives masters.html)
│   ├── consumables.js      <- Consumable Master config + Restock/Used/report actions
│   ├── spare-parts.js      <- Spare Parts Master config + Restock/Used/report actions
│   ├── sim-cards.js        <- SIM Card Master page logic
│   ├── embed-mode.js       <- adds embed-mode class when ?embed=1 (hub iframes)
│   ├── system-admin.js     <- System Administrator hub logic (AMS_ADMIN_TABS, tab switching)
│   ├── company.js          <- Company Master form logic
│   ├── access-rights.js    <- Access Rights Control Master logic (per-user allowedPages)
│   ├── role-access.js      <- Role Access Master logic (Role x Page matrix)
│   ├── log-report.js       <- Log Report logic (visibility split, filters, CSV, clear)
│   ├── reports.js          <- Report Master logic (7 report tabs, print/CSV/Excel export)
│   ├── settings.js         <- Settings hub logic (tabs, theme gallery, prefs)
│   ├── print-docs.js       <- shared A4 print engine (open tab + .pf-* stylesheet)
│   ├── print-forms.js      <- Asset Issue (AIF) / Handover (AHF) forms for print
│   └── under-construction.js <- placeholder panel for future pages
└── assets/                 <- images / icons (currently unused)
```

## How to Run

**Live (recommended)** - requires SQL Server on Windows (see "Live Mode" above); run the Django backend.

**Static / demo only** - no backend (collections stay empty because there is no
SQL Server to load from):

1. Double-click `index.html`, or
2. Serve the folder with a simple static server:

   ```
   npx serve .
   ```

**Django Server** - HTTP or HTTPS. Open a terminal **inside**
`server/ams_django/` (or `server\ams_django\` on Windows).

On Windows you can instead double-click `run-django.bat` after creating `.env`
(see `server/ams_django/SETUP-WINDOWS.md`). Manual setup (any OS):

```bash
cd server/ams_django

# Create a virtual environment
python -m venv venv

# Activate it (Windows)
venv\Scripts\activate

# Activate it (Linux / macOS)
# source venv/bin/activate

python -m pip install --upgrade pip
pip install -r requirements.txt

# Copy env and edit AMS_DB_SERVER / driver if needed
copy .env.example .env

python manage.py migrate
python manage.py runserver
```

On Linux / macOS use `cp .env.example .env` instead of `copy`.

HTTP (`runserver` is HTTP only; `runserver_plus` is not installed). From
VS Code or any terminal this still works:

```bash
run-django.bat
python manage.py runserver
python manage.py runserver 0.0.0.0:8010
```

`0.0.0.0` is only the bind address (listen on all NICs). Do not put
`0.0.0.0` in the browser. Open **http://127.0.0.1:8010/** on this PC, or
**http://YOUR_LAN_IP:8010/** from other devices (`ipconfig` -> IPv4 Address).
Allow the port in Windows Firewall.

HTTPS cannot use `manage.py runserver`. Use `run-django-https.bat` or
uvicorn. From VS Code (creates `cert.pem` / `key.pem` if missing; recreate
with `python make_https_cert.py --force` after a LAN IP change):

```bash
run-django-https.bat
run-django-https.bat 0.0.0.0:8010
python make_https_cert.py
python -m uvicorn ams_django.asgi:application --host 0.0.0.0 --port 8010 --ssl-certfile cert.pem --ssl-keyfile key.pem
```

Open **https://127.0.0.1:8010/** on this PC, or **https://YOUR_LAN_IP:8010/**
from other devices (not `https://0.0.0.0:8010`). The browser will warn on
the self-signed cert; click Advanced, then Continue. Do not run HTTP and
HTTPS on the same port at the same time.

Sign in, then use the Theme dropdown (top-right, also on the login page).
Default Theme is **Obsidian** (glass). Theme and desktop sidebar Show/Hide are
stored per signed-in username in SQL Server (`ams_user_preferences`), not
browser storage. Apple / macOS / iOS / iPadOS Style UI is removed.

## Themes

One Theme dropdown. Seven glass palettes. Default is **Obsidian**. Old saved
names map in `js/theme.js` (`graphite` -> obsidian, `forest` -> emerald,
`plum` -> amethyst, `gold` -> copper, `ice`/`paper` -> arctic, plus older
aliases). Signed-in users keep their own Theme and sidebar pin in SQL Server
(`dbo.ams_user_preferences`, served by `GET/PUT /api/auth/preferences`); legacy
`ams-theme-by-user` / `ams-sidebar-show-by-user` keys are migrated once and
removed. Login uses the shared Theme picker until someone signs in.

Panels are translucent with a `backdrop-filter` blur; the frozen table columns
(first two + Actions) use opaque `--bg-card-solid` / `--bg-elevated-solid`
tokens so pinned cells stay readable while scrolling. Typography is DM Sans
(body) and Manrope (headings), bundled locally in `css/fonts/`.

| Theme    | Type  | Accent  | Notes                        |
| -------- | ----- | ------- | ---------------------------- |
| Obsidian | dark  | #a78bfa | **Default** (glass, purple)  |
| Slate    | dark  | #9fb5cc | Blue-grey                    |
| Midnight | dark  | #8e9dff | Deep indigo                  |
| Emerald  | dark  | #7ed2ae | Green                        |
| Amethyst | dark  | #d09cf2 | Violet                       |
| Copper   | dark  | #e4a77e | Warm copper                  |
| Arctic   | light | #526fa8 | Cool blue (light)            |

## Build Roadmap (step by step)

- [x] Project setup + folder structure
- [x] Theme system (7 glass themes, Obsidian default)
- [x] Shared layout (sidebar + header)
- [x] Dashboard page (dummy data)
- [x] Employee Master (AMS IDs, assets owned/team, Issue & Handover forms, Exit with facility check-off + immutable exit snapshot)
- [x] Assets page (full lifecycle: Add/Edit/View, Assign/Reassign/Return/Transfer/Not Working/Retire/Replace, history popup, quick-add masters, Asset Issue Form print, CSV Import/Export/Template)
- [x] Print reconciliation (shared `print-docs.js` engine; Asset Issue Form, Employee Assign Report = AIF, Employee Exit Report = Handover Form built from the exit snapshot)
- [x] Consumables page (generic CRUD engine + Restock / Used-Assign with movement log, low-stock badge, Restock/Assign-Used reports)
- [x] Spare Parts page (same engine + Used/Assign links parts to the asset they were fitted on, with permanent AMS Asset ID link + display-ID snapshot in the log)
- [x] Accessories page (auto accCode, quick-add asset types, delete guarded while an asset has the accessory issued)
- [x] System Administrator hub (Company + lookup masters embedded via ?embed=1, tabs)
- [x] Company Master (single-record form feeding print letterheads)
- [x] User Master (roles + delete guards driven by the "Viewing As" role simulator, no password field)
- [x] Access Rights Control Master (Supreme Root - per-user page checklists, hub tab)
- [x] Role Access Master (Supreme Root - Role x Page default-access matrix, hub tab)
- [x] Log Report (Super Root / Supreme Root - activity audit trail, visibility split, CSV export, hub tab)
- [x] Report Master (7 tabs: asset lifecycle, AIF/AHF click-to-print, consumable & spare-parts restock/used; CSV + Excel export on every panel)
- [x] Vendors page (Vendor Master over the generic CRUD engine - contact, phone, email, city, supplies category, GSTIN; "Used By" guards delete while an asset/consumable/spare part references the vendor; live vendor list feeds the vendor fields on the Asset / Consumable / Spare Parts forms; System Admin hub tab)
- [x] Bulk CSV hardening (employee Template/Export cover every Add-Employee field incl. Reports-To-Manager + Manager ID; required fields marked with \*; empId enforced unique against the system AND within the file; every master-table + Asset + Employee import shows a per-row Import Report - added/updated/skipped/error with reasons; within-file duplicate identities rejected; dashboard quick actions removed). Employees use a single **Full Name** (no First/Middle/Last split) - the form, CSV template/export/import and the asset quick-add all take one `name` column; legacy split-name records are auto-migrated to `name` on load. Bulk import saves the reporting manager's **name and ID as typed** (`managerName`/`managerId`) without requiring the manager to exist - if the manager is found (by empId, AMS ID or full name) the `managerAmsId` link is set immediately; otherwise the raw reference is kept and `amsResolvePendingManagers()` links it automatically once that manager is added.
- [x] UX round 2 (Reporting Manager ID shows only the company ID; Import Report Download button + Supreme-Root quick-add of missing Department/Designation; Asset Stock-by-Type bar chart + 20-row scrollable/paginated list; all three-dot menus replaced with "Actions" buttons; Vendor fields are pick-lists with a (+) quick-add that creates + selects a new vendor)
- [x] UX round 3 (Consumable & Spare Parts Add/Edit modal's Vendor field upgraded from free-text to the same pick-list + (+) quick-add as Assets; the master-table engine now supports optional pick-list fields with in-modal quick-add and preserves legacy values no longer in the master when editing)
- [x] Settings page (portal preferences hub: Appearance - 11-theme gallery with live CSS-var previews + font size sm/md/lg; General - portal name shown in the sidebar brand + default list page size wired into the Asset table + currency note; Notifications - toast popup toggle, clear the bell / activity log; Data - "Viewing As" role shortcut + Reset Demo Data. Every choice is localStorage-backed and applies on all pages)
- [x] Report round (Company Master gains a Slogan + rectangular banner image upload; the Reports page has a Report Appearance editor - header style classic/banner, show/hide logo/name/slogan/address, live white-paper preview - persisted portal-wide via `ams_report_header_prefs`; every printable form now uses the shared `amsBuildPrintHeader` letterhead engine so Company + Appearance changes apply uniformly)
- [x] Assign fix (Asset Assign/Reassign: the Subordinate select gains "Other / Not in the Master..." free-text that stores ONLY in `assignedSubText` - never in the Direct User field, which still requires a real User Master entry. In the printable Asset Issue Form, assets whose actual user was typed as free text go to the "Subordinates (For Reference)" section, while assets directly issued to the employee - including ones whose actual user is a User master record - stay in "Assets Issued". The "Assign to Department" and "Actual Usage / Team Details" fields were removed from the Assign/Reassign modal in the 15.7 cleanup round. The Asset Handover Form's Exit Reason is now a full-width box with a ruled writing line beneath it, and its signature order is Employee | Received By (IT/Admin) | Authorised By)
- [x] SQL Server migration (Phase 15) - Django backend (`server/ams_django`), relational per-entity tables (legacy `dbo.ams_collections` rows auto-migrated), relational `dbo.ams_users` + JWT login, login.html gate, every page loads from and saves to the DB. Live-testing copy = this project; original dummy-data version = `../AMS-Backup/`.
- [x] 15.7 cleanup round (profile page uses the app-wide `.field`/`.input` form styling; Assign/Reassign modal no longer collects Department or Actual Usage/Team details; Assign Report is gated for employees holding no assets with the menu item shown disabled; Assign/Reassign removed from the employee Actions menu (header button remains); Asset Issue Form's "Accessories / Items Included" section now lists the accessories recorded on the assets; unused `DUMMY_ACTIVITY_LOG`/`AMS_DUMMY_ACTIVITY` arrays removed so the dashboard shows only real activity; the actions-menu overflow fix from the master tables now applies to the Asset and Employee lists too)
- [x] 15.8 access-round (System Administrator's hub now hides the Supreme-Root-exclusive tabs - Access Rights Control Master + Role Access Master - from every non-Supreme role, and Log Report from everyone below Super Root, so a Super Root never sees a button that would lead to a lock-out; those two pages no longer show an "Access Denied" wall - a non-Supreme role opening them directly is sent back to the dashboard instead. Asset Issue Form asset IDs now always print with the department suffix via the shared `amsPrintAssetId()` helper - the full Smart ID (base + site + dept, e.g. `BKMP00001SLIT`) shows even when the stored id is an older base+site form, in both the Employee Master and Asset Master form generators)
- [x] SIM Card Master (`pages/sim-cards.html` + `js/sim-cards.js`) - a separate record type for mobile SIM cards issued to employees, mirroring the Asset Master: auto SIM ID (`SIM-000001`), ICCID/serial, mobile number, operator + plan pick-lists, status (In Store / Issued / Blocked / Retired), assign/reassign/return/block/retire with lifecycle history in the View modal, stock summary tiles, search + status filter, CSV Template/Export/Import, and a DB-backed `simCards` collection (server whitelist updated)
- [x] Department / Designation Master sync fix - the Department & Designation Masters now reflect lookups created anywhere in the system (Employee form quick-add, bulk Employee import, Import Report quick-add) instead of dropping them on the next page load: departments/designations live in ONE unified view across the hardcoded seeds and the DB-backed masters, every mutation persists to SQL Server, the Employee import reference check accepts lookups from either source, and newly imported employees register their department/designation into both masters automatically
- [x] Mobile Master (`pages/mobiles.html` + `js/mobiles.js`) - phones / handhelds with SIM link via `amsAssetId`
- [x] Glass appearance (7 glass palettes, Obsidian default; DM Sans/Manrope typography; Apple/macOS Style UI removed; split login)
- [x] Per-user Theme and desktop sidebar Show/Hide (keyed by signed-in username)
- [x] Themed date picker (viewport-fixed glass calendar for every `input type="date"`)
- [x] Actions menus under glass (card blur via `::before` so `position:fixed` stays on the viewport)
- [x] Auto IDs = `max + 1`; import date parse (`amsParseDMY`); For Reference = direct subordinates only
- [x] SQL database backup (Super Root / Supreme Root) - SQL Server writes the `.bak` straight into `SQL-DB-Backup` (temporary write grant to the SQL service account, revoked after)

- [x] Live data refresh (auto-sync open pages from SQL Server: ETag-conditional poll + focus/visibility/manual refresh, topbar refresh button, deferred while saving/modal open, post-save convergence, per-page repaint hooks)
- [x] Assign modal NO OLD RECORD checkmark (Assets + Mobiles: "Replaced with Old Asset (NO OLD RECORD) - no old asset record in system" checkbox reveals a required Reason for Replacement + optional Replacement Note; confirming records the normal assignment and marks the record as the replacement (`noOldRecord`, reason/note, lifecycle remark, `Replaced old asset (NO OLD RECORD) - replacement recorded` history); shared `amsApplyNoOldRecordReplacement` helper; Edit mode prefills and unticking clears the replacement fields while keeping history)

## Code Comments Convention

Every file has clear comment blocks like:

```
#-------------- Start Code for : SECTION NAME ----------------
... code ...
#-------------- End of the code : SECTION NAME ----------------
```

so you can find and edit any section easily.
