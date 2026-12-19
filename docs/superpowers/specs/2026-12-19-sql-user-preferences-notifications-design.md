# SQL-Backed User Preferences and Notifications Design

Date: 2026-12-19

## Goal

Remove the last authoritative UI state from browser `localStorage`: each
signed-in user's Theme, desktop sidebar pin, and the bell notification list
must persist in SQL Server. `localStorage` becomes a one-time migration input
only (plus the documented login-page shared Theme fallback).

## Background

The Theme dropdown and sidebar pin were stored in per-user localStorage maps
(`ams-theme-by-user`, `ams-sidebar-show-by-user`) and the notification bell in
`ams_notifications` (dummy files / browser storage). That state was lost on a
new browser, could not follow the user across devices, and did not satisfy the
rule that SQL Server is the single source of truth for authoritative data.

## Data Model

Two new SQL Server tables, created idempotently by `db.py` DDL and mirrored in
`database/AMS-v4-0.sql`:

- `dbo.ams_user_preferences`
  - `username NVARCHAR(150) PRIMARY KEY`
  - `theme NVARCHAR(40) NOT NULL DEFAULT 'obsidian'`
  - `sidebar_pinned BIT NOT NULL DEFAULT 0`
  - `updated_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()`
- `dbo.ams_notifications`
  - `row_id INT IDENTITY(1,1) PRIMARY KEY`
  - `record_key NVARCHAR(64) NOT NULL`
  - `notif_time NVARCHAR(40)`, `notif_type NVARCHAR(20)`,
    `message NVARCHAR(MAX)`, `actor_username NVARCHAR(150)`,
    `actor_role NVARCHAR(80)`, `page NVARCHAR(255)`,
    `data_json NVARCHAR(MAX)`, `updated_at DATETIME2`
  - index `IX_ams_notifications_time`

`get_user_preferences` / `save_user_preferences` read/write the first table
(UPDATE then INSERT when missing). A stored theme not in `VALID_THEMES`
(normalised via `THEME_ALIASES`) reads back as `DEFAULT_THEME` (`obsidian`).
An unknown theme in a PUT is rejected with HTTP 400.

## API

- `GET /api/auth/preferences` -> `{ "theme": "...", "sidebarPinned": bool }`
  for the authenticated user.
- `PUT /api/auth/preferences` accepts `theme` and/or `sidebarPinned`, validates
  the theme against the seven supported names, and returns the saved
  preferences.
- `POST /api/auth/login`, `GET /api/auth/me` and `PUT /api/auth/me` include
  `theme` and `sidebarPinned` in their responses so a page can render the right
  appearance immediately after sign-in.
- `notifications` is a Standard+ business collection (`key_field=None`), one
  row per notification, exposed through the existing
  `GET/PUT /api/collection/notifications` route.

## Frontend Behaviour

- `amsSaveUserPreferences({ theme, sidebarPinned })`: optimistic session
  update, then `PUT /api/auth/preferences`. Signed-in writes never touch the
  legacy localStorage maps.
- `amsLoadUserPreferences()`: one memoised GET per page/user; applies
  `theme`/`sidebarPinned` to the session and DOM (`amsApplyThemeToDom`,
  `amsApplySidebarMode`) and runs the one-time legacy migration. A stale
  response for a previous user is ignored.
- `amsMigrateLegacyPreferences()`: seeds a legacy per-user Theme or sidebar pin
  only when the SQL row still holds the default; an existing non-default SQL
  preference is never overwritten. On successful PUT (or when nothing needs
  migrating) the legacy keys are removed.
- Bell list: `AMS_DUMMY_NOTIFICATIONS` is an in-memory mirror of the
  `notifications` collection (max 50), persisted through the existing
  collection save path. The legacy `ams_notifications` key is migrated once
  asynchronously and removed only after a successful save. Notifications are
  never written back to localStorage.
- Login page without a session keeps the shared `ams-theme` fallback for
  display only.

## Verification

- `python3 -m unittest discover -s ams/tests -t .` -> 70 tests OK (DB-backed
  tests skip without SQL Server/ODBC Driver 18 in the sandbox).
- `manage.py check` and `node --check` on modified JS files pass.
- JSDOM preference harnesses cover legacy seeding, non-overwrite of existing
  SQL preferences, sidebar pin PUT, theme PUT without localStorage writes,
  session mirror, and in-memory notification storage.
- Live DB-backed verification must be repeated on the Windows host with
  SQL Server/ODBC available before the AMS-v4-0 mirror.
