# Live Data Refresh (auto-sync already-open pages from SQL Server)

Date: 2026-12-21
Status: Implemented (AMS-Test, mirrored to AMS-v4-0)

## Problem

The portal loads every collection once at startup and saves each collection
with a wholesale `PUT /api/collection/<key>`. A record added or edited from
another tab, browser or workstation (e.g. a Mobile added on the Mobiles page
of another system, or an imported row from another site) did not appear on
already-open pages: the page kept rendering its in-memory arrays until the
user manually reloaded or ran `migrate`.

Root cause: `amsDbLoadAll()` paints from the session cache
(`sessionStorage` `ams_collections_cache_v2:<user>`) and sets
`AMS_DB_READY = true`. After that `amsDbEnsureLoaded()` short-circuits, so
no further network fetch happened. There were no focus/visibility/poll
triggers, and nothing re-rendered a page after data changed elsewhere.

The backend already supported cheap change detection: `GET /api/collections`
returns an `ETag` derived from `db.get_collections_version()` and answers
`304 Not Modified` when the client's `If-None-Match` matches. No backend
change was needed.

## Design

Keep the existing in-memory arrays and wholesale-PUT model. Add an
ETag-conditional refresh loop in `js/dummy-data.js` with page repaint hooks.

### Core (`js/dummy-data.js`)

- `amsFetchAllCollectionsFresh()` - conditional GET returning
  `{ notModified, etag, data }` and distinguishing `304` from `200`. Used by
  live refresh.
- `amsFetchAllCollectionsMeta()` - wraps the fresh fetch for the initial
  load and writes the session cache when the response is new (`200`).
- **Cache-write ordering is critical**: live refresh writes
  `amsWriteCollectionsCache(etag, data)` only *after* the payload has been
  applied (`amsDbApplyPayload`) and the page repainted. Writing the cache at
  fetch time would make the next refresh answer `304` and permanently hide
  data that was skipped because a modal opened or a save was in flight.
- `amsDbRefresh(opts)` - coalesced refresh (`AMS_REFRESH_PROMISE`,
  `AMS_REFRESH_RERUN`). Applies a `200` payload in place (array identity is
  preserved so `const` page references stay valid), bumps accessor/vendor
  code sequences, updates the sync stamp and repaints the current page.
- `amsOnDataRefresh(fn)` - pages register repaint callbacks; each callback is
  isolated in try/catch so one page error cannot stop others.
- `amsRefreshCurrentPage()` - runs registered callbacks, then refreshes the
  notification bell and freeze panes if available.
- `amsStartLiveRefresh()` - wires once: 30 s `setInterval`
  (`AMS_LIVE_REFRESH_MS`), `visibilitychange` (when visible), window `focus`,
  and a `MutationObserver` on `document.body` that watches `class` changes on
  `.modal-overlay` to flush a deferred refresh when the last modal closes.
- `amsManualRefresh()` - topbar refresh button entry (`force: true`).

### Deferral rules (never clobber local edits)

`amsRefreshDeferReason()` returns a reason the refresh must wait:
- `not-ready` - initial load not finished
- `hidden` - tab is hidden
- `saving` - `AMS_DB_INFLIGHT_SAVES > 0` or `AMS_DB_SAVE_SUSPEND > 0`
- `modal` - any `.modal-overlay.open` (also re-checked after the GET returns,
  so a modal opened mid-flight defers the applied result)
- `pending` - a pending-write stash exists for the signed-in user; it is
  replayed first and the refresh aborts if replay fails

`amsRefreshDefer(reason)` records the reason; `amsRefreshFlushDeferred()`
runs a deferred refresh once the blocker clears.

### Post-save convergence

`amsPersistCollection()` calls `amsRefreshFlushDeferred("save")` and then
`amsDbRefresh({ reason: "save" })` after a successful PUT, so a saved edit
repaints the saving page and pulls in rows added elsewhere.

### Topbar button (`js/layout.js`, `css/main.css`)

`renderTopbar()` adds `#liveRefreshBtn` between the spacer and the
notification bell: a 34x34 icon button with an inline refresh SVG,
`aria-label` / `title` "Refresh data from the database". `initLayout()` wires
the click to `amsManualRefresh()`. While a refresh runs the button carries
`.is-busy` and its icon spins (`ams-refresh-spin`); after a successful sync
the `title` shows `last synced HH:MM`.

### Page repaint hooks

All page hooks are guarded with `typeof amsOnDataRefresh === "function"` so a
page stays safe if it loads an older `dummy-data.js`.

- `dashboard.js`: composite callback re-running all six dashboard renderers
- `assets.js` / `mobiles.js`: `renderAssetTable`
- `employees.js`: repopulate selects, stats and table
- `sim-cards.js`: `amsPopulateSimFormSelects()` + `renderSimTable()`
- `master-table.js`: `amsRenderMasterTable` (covers consumables, spare
  parts, accessories, vendors, user master and the inline master configs)
- `access-rights.js`: `renderAccessTable`
- `role-access.js`: `renderRoleAccessTable`
- `log-report.js`: repopulate log filters and re-apply the access gate
- `reports.js`: refactored init into `amsRenderAllReports()`; the refresh
  hook `amsRefreshReportsPage()` saves/restores the 11 filter select values
  around repopulating site/issue filters so user selections survive
- `asset-distribution.js`: `distRerenderFromData()` rebuilds rows, summary
  and table
- `company.js`: `amsLoadCompanyForm`
- `label-pass-print.js`: remounts the display ID and gate pass previews

### Cache-busting

`dummy-data.js?v=sql3`, `layout.js?v=sql2`, `main.css?v=glass2` and the
bumped page script versions across `index.html`, `login.html` and
`pages/*.html`.

## Behaviour

- Within 30 s of a save anywhere, or immediately on tab focus / becoming
  visible / clicking the topbar refresh button, an open page checks the
  server ETag. Unchanged data is a `304` no-op (no repaint). New data is
  applied in place and the page redraws without a hard refresh.
- Edits made on the current page are preserved while a save is in flight and
  re-applied from the server after the save.
- Open modals pause the repaint and resume when closed.
- Filter selections on Reports and Master pages survive a repaint.

## Known limitation

Collections are saved with wholesale `PUT /api/collection/<key>` (last
write wins). Two systems that edit the same collection within one refresh
window can overwrite each other's rows; this is the existing persistence
model, not introduced by live refresh.

## Verification

Offline JSDOM harness (`31/31` passing): boot readiness and wiring,
single no-cache fetch, `304` no-op, `200` repaint with array identity
preserved, modal-open deferral and flush on close, mid-flight modal deferral,
in-flight save abort, pending-write replay, own-save repaint, cache-paint
then network repaint, manual refresh/busy/title stamp, focus and visibility
triggers. Page-level JSDOM smoke on all 17 pages confirms callbacks register,
the refresh button renders and a simulated remote change appears in memory.

Manual verification on a machine with SQL Server and the Django server:
1. Start the backend (`server/ams_django`, `run-django.bat` or
   `python manage.py runserver`).
2. Open the portal in two browsers (or two tabs) and log in.
3. On the Assets page of one, add a Mobile (or import rows).
4. Within ~30 s (or immediately on focusing the other window) the Mobiles
   page of the other tab should show the new row without reloading.
5. Open an Add/Edit modal in the second tab while a change arrives; the
   table must not change underneath, and should update when the modal closes.
6. Click the topbar refresh button; it should spin, then show a
   "last synced HH:MM" tooltip.
