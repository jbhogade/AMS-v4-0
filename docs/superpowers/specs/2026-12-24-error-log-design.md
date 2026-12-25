# Error Log (server + browser errors in a separate tab)

Date: 2026-12-24
Status: Proposed
Repo: AMS-v4-0 (mirrored from AMS-Test)

## Goal

Record application errors - internal and external - so a developer can see what
broke, where and why:

- Database connectivity errors (SQL Server down, timeout, login failed).
- Missing database / missing table / missing column (schema not updated).
- Data type mismatches, truncation, constraint violations (duplicate keys, etc.).
- Unexpected API/backend exceptions.
- Browser-side failures: API call failures, collection save failures, uncaught
  JS errors and unhandled promise rejections.

Errors are shown in a new **Error Log** tab next to the existing Activity Log
inside Log Report (`pages/log-report.html`). Access is the same as Log Report:
Super Root and Supreme Root only.

System / project errors (database failures, schema/data-type/constraint errors,
unexpected backend exceptions, API failures, browser JS/save/API failures) are
filed under **Actor Role = `System Log`**, never under the signed-in user's
role. The real operator (`actor_username`) is still stored for traceability.
This keeps system errors separate from user activity and lets them be sorted
and filtered apart. Existing user-activity logging stays exactly as it is.

## Approaches considered

1. **Dedicated table + endpoint + tab inside Log Report (chosen)** - new
   `dbo.ams_error_log` table, `GET/POST/DELETE /api/errors`, server + browser
   capture, second tab in Log Report.
2. Reuse the activityLog collection - rejected: wholesale PUT overwrites rows
   from other tabs, a DB-down error cannot be stored in the same DB anyway,
   and activity rows have no technical detail column.
3. Dedicated table but a separate hub page - rejected in favour of a tab inside
   the existing Log Report page (same access model, less navigation).

## Architecture

### Database (`server/ams_django/ams/db.py`, `database/AMS-v4-0.sql`)

New table `dbo.ams_error_log`:

| column | type | notes |
| --- | --- | --- |
| `error_id` | `BIGINT IDENTITY(1,1) PK` | |
| `error_time` | `DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()` | |
| `source` | `NVARCHAR(20) NOT NULL` | `server` or `browser` |
| `level` | `NVARCHAR(20) NOT NULL` | `error` or `warning` |
| `category` | `NVARCHAR(50) NOT NULL` | see categories below |
| `page` | `NVARCHAR(200) NULL` | page or URL path |
| `actor_username` | `NVARCHAR(100) NULL` | signed-in user, if known |
| `actor_role` | `NVARCHAR(50) NULL` | always `System Log` for error rows |
| `endpoint` | `NVARCHAR(200) NULL` | API path or client script/function |
| `message` | `NVARCHAR(1000) NOT NULL` | short human summary |
| `detail` | `NVARCHAR(MAX) NULL` | exception text / stack / SQLSTATE |
| `ip_address` | `NVARCHAR(64) NULL` | |

Index `IX_ams_error_log_time` on `(error_time DESC)`.

The table is created with plain guarded `IF OBJECT_ID(...) IS NULL CREATE TABLE`
DDL only - no `ALTER` + data statement in the same batch. `db.py` runs it in its
own `exec`, and `AMS-v4-0.sql` wraps it in its own `GO` batch.

DB methods (`AmsDb`):

- `log_error(source, level, category, message, detail=None, page=None,
  actor_username=None, actor_role="System Log", endpoint=None, ip_address=None)` -
  inserts one row. Never raises. If the insert fails (e.g. SQL Server is down),
  appends a JSON line to `server/ams_django/error-log-fallback.jsonl` and logs
  through the Python logger and does not raise.
- `list_errors(limit=500)` - newest first from `dbo.ams_error_log`.
- `clear_errors()` - deletes all rows from `dbo.ams_error_log`.

Fallback file (`server/ams_django/error-log-fallback.jsonl`, outside the
frontend root so the static-file guard never serves it): one JSON object per
line with the same fields plus `error_time`. `GET /api/errors` merges parsed
fallback entries with DB rows (fallback first marked `source` as stored,
`fallback: true`). `DELETE /api/errors` clears both.

### Error classification (`server/ams_django/ams/errors.py`, new module)

Pure helpers, unit-testable without a database:

- `classify_db_error(ex)` -> category from `pyodbc.Error` SQLSTATE/text:
  - `db_connection`: timeout/login timeout, unable to connect, TCP/named pipe,
    network-related, login failed (`HYT00`, `08001`, `08S01`, `28000`, ...).
  - `db_missing`: `Cannot open database`, database does not exist.
  - `schema`: `Invalid object name`, `Invalid column name`, missing stored
    procedure / wrong object shape (`42S02`, error 207, ...).
  - `data_type`: `Conversion failed`, `Error converting data type`,
    `Operand type clash`, `truncated`, arithmetic overflow.
  - `db_constraint`: primary key / unique / foreign key / check violation.
  - `db_error`: everything else from pyodbc.
- `summarize_exception(ex)` -> `(message, detail)` where message is the first
  line / main error message (truncated to 1000 chars) and detail holds the full
  text with SQLSTATE and exception class name.

### Backend capture (`server/ams_django/ams/views.py`, `errors.py`, `middleware.py`)

- `_db_error(ex=None, request=None, context=None)` keeps returning the existing
  503 JSON `DB_UNAVAILABLE_MSG` to the client (no SQL details leaked), and now
  records the real error via `_record_server_error(request, category, message,
  detail, level)` before returning. Every `except pyodbc.Error:` call site is
  updated to pass the caught exception and request.
- `_record_server_error()` resolves the actor from `request.user` when present
  (`username`, `role`), the endpoint from `request.path`, the page from
  `Referer` when available, and the client IP from `REMOTE_ADDR`; it swallows
  all logging failures.
- `errors.ErrorLogMiddleware` (wrapped around views): catches exceptions that
  escape a view, records them as `source=server`, `category=unexpected`,
  `level=error` with traceback detail, then re-raises so Django still answers
  500. Also records API failures that return 4xx/5xx responses (only for paths
  starting with `/api/`) as `category=api_error` / `level=warning` for 4xx and
  `level=error` for 5xx, skipping `/api/errors` itself to avoid loops and
  skipping normal 401 unauth responses.
- Login failures continue to use `ams_security_log` as before (security log is
  not duplicated here except actual DB errors).

### API endpoints (`urls.py`, `views.py`)

- `GET /api/errors` - `require_auth`; allowed only for Super Root and Supreme
  Root. Returns `{errors: [...]}` newest first (default limit 500, max 1000),
  merging DB rows with fallback-file rows.
- `GET /api/errors` and the fallback file row builder force `actorRole` to
  `System Log` for every error row (including legacy/imported fallback lines).
- `DELETE /api/errors` - `require_auth`; Supreme Root only; clears the table and
  fallback file; logs a security event `error_log_clear`.
- `POST /api/errors` - browser error reporting. Accepts a JSON object with
  `category`, `message`, optional `detail`, `page`, `endpoint`, `level`;
  authenticated callers get `actor_username` from their token user; the stored
  `actor_role` is forced to `System Log` (the caller's real role is ignored);
  unauthenticated callers (e.g. login screen) are accepted only when the body
  is small (<= 16 KB) and are rate-limited per IP (new small throttle limit,
  e.g. 30 reports / 5 minutes) - excess returns 429 without logging.
  Every field is truncated to its column limit; `source` is always forced to
  `browser`. Returns `{ok: true, id}`.
- Classification happens server-side for browser reports too: `category` is
  normalized to a fixed list (`client_api`, `client_save`, `client_js`,
  `client_other`); unknown categories become `client_other`.

### Frontend capture (`js/dummy-data.js`, new `js/error-log.js` loaded on every page)

- `js/error-log.js` (included in every HTML page, including `login.html`):
  - `amsReportError(info)` - POSTs to `/api/errors` with `keepalive: true`,
    deduplicates identical category+message within 5 seconds, caps in-page
    queue (e.g. 20 per page), never reports failures of `/api/errors` itself
    (no recursion), and never throws.
  - `window.addEventListener("error", ...)` -> `client_js` with filename, line,
    column and stack; `window.addEventListener("unhandledrejection", ...)` ->
    `client_js` with reason stack.
- `js/dummy-data.js`:
  - `amsApiFetch`: on network failure (`catch` around fetch) reports
    `client_api`; on non-OK responses reports `client_api` for 5xx and for
    unexpected 4xx (skips `/api/errors`, skips 401 session-expired and 403
    `password_change_required` which are handled flows).
  - `amsPersistCollection` / `amsReplayPendingWrites` catch blocks report
    `client_save` with the collection key and error message.
- Request body uses the current session `username` for `actor_username` only;
  the actor role is always `System Log`. No secrets,
  passwords or tokens are ever included (strip any `password`/`token` keys from
  detail before sending).
- Cache-bust all pages to `v=el1` for the new/changed JS files.

### UI (`pages/log-report.html`, `js/log-report.js`, `css/role-gate.css` or `main.css`)

- Add a tab bar above the report content: **Activity Log** (existing content
  unchanged) and **Error Log**.
- Error Log tab contains:
  - Filters: Search (message/detail), Source (All/Server/Browser), Category
    dropdown, Page dropdown, From/To Date, Apply, Clear filters.
  - Buttons: Export Excel, Clear Error Log (Supreme Root only, hidden otherwise,
    same as Activity Clear Log).
  - Table columns: Time, Source, Category, Actor Role, Page, Endpoint, Message,
    Detail (button "View" opens a modal with the full detail text; copy-safe
    escaping). Actor Role always reads `System Log` for these rows.
  - Same role gate as the activity log (Super Root and Supreme Root only). No
    Super Root visibility-split filtering on the Error Log tab: `System Log`
    rows are system errors, visible to both Super Root and Supreme Root.
- Error data is fetched from `GET /api/errors` when the tab opens, on the
  existing live-refresh hook, and after clear. Errors from `amsFetchAll...`
  fetches use `amsApiFetch` so they are reported automatically.
- Role-gate access denied card stays shared for both tabs.

## Error handling

- Error logging must never break a user action: all server logging paths catch
  and swallow `Exception`; all client reporting is fire-and-forget.
- If the DB is down: server writes to fallback JSONL and Python logger; the
  Error Log tab can still show fallback entries (since `/api/errors` GET runs
  against the DB and would itself fail - in that case the endpoint returns
  fallback entries with a note `dbUnavailable: true` instead of failing the
  whole response).
- No SQL error text is sent to normal API clients; only the Error Log tab
  (root roles) sees detail.
- `POST /api/errors` always overrides `source` to `browser`, strips unknown
  fields, truncates strings, and rejects oversized bodies.

## Testing

Automated (sandbox, no SQL Server needed):

- `ams/tests/test_errors.py`: `classify_db_error` for connectivity, missing DB,
  invalid column/table, type mismatch/truncation, constraint and fallback
  categories; `summarize_exception`; `POST /api/errors` validation, source
  forcing, `actor_role` forced to `System Log` even for a Super Root/Supreme
  Root caller, truncation, auth/anonymous rate limit and endpoint gating using
  fake DB; `GET /api/errors` role gate (Super Root/Supreme Root allowed,
  Standard denied) and every returned row has `actorRole = "System Log"`;
  `DELETE /api/errors` Supreme Root only.
- Existing `test_security.py` / `test_engine.py` stay green; `node --check` all
  JS; JSDOM harness for the Error Log tab (tab switch, table render, detail
  modal, source/category filters, role gate) and for `amsReportError`
  deduplication / ignoring `/api/errors` recursion.
- Update `docs/CHANGELOG.md`, `docs/README.md`, `docs/MERGE_PLAN.md`,
  root `README.md`.

User-run (local machine with SQL Server):

1. Start the backend and open System Administrator -> Log Report; confirm the
   Error Log tab appears for `operator.sys` / `testadmin` and not for lower
   roles.
2. Stop SQL Server and try an action (or SQL Backup); confirm the Error Log tab
   shows a `db_connection` server error with detail (or fallback entry).
3. Bring SQL Server back, rename/remove a column temporarily or simulate a
   schema error; confirm it is recorded as `schema`.
4. Force a browser error (e.g. trigger a failed save) and confirm a `browser`
   `client_save` / `client_js` row appears.
5. Clear the Error Log as Supreme Root; confirm rows disappear.
