# Security Hardening Design

Date: 2026-12-08

## Goal

Close the security findings from the backend review without breaking the
existing single-page application or the two interchangeable backends
(`server/ams_django`).

Both backends must keep identical behavior: same status codes, payloads,
role gates and error messages.

## 1. Server-side RBAC on collection writes

The frontend's role checks are cosmetic; the server is authoritative.

- Reads (`GET /api/collections`, `GET /api/collection/{key}`): any
  authenticated user.
- Writes (`PUT` / `DELETE /api/collection/{key}`): the caller's role must meet
  the tier required by the collection.

Role ranks: Viewer `0`, Standard User `1`, Admin `2`, Super Root `3`,
Supreme Root `4`.

| Tier required | Collections |
| --- | --- |
| Standard User+ | assets, employees, consumables, spareParts, accessories, mobiles, simCards, vendors, exitRecords, consumableLog, sparePartLog, assignmentEvents, activityLog, reportPrefs, portalPrefs |
| Admin+ | assetTypes, assetMakes, assetCategories, sites, departments, designations, simOperators, simPlans, consumableCategories, consumableUnits, sparePartCategories, vendorCategories, printTerms |
| Super Root+ | company, users |
| Supreme Root | roleAccess, accessRights |

Unknown collections stay `404`. Insufficient role returns
`403 {"error":"You do not have permission to modify this data."}`.

## 2. Production fail-fast on seed passwords

- Production (`IsProduction()` / `AMS_DEBUG=0`) refuses to start when
  `AMS_SEED_OPERATOR_PASSWORD` or `AMS_SEED_ADMIN_PASSWORD` is unset/blank.
- Development keeps the documented defaults and the startup warning.

## 3. Login throttling and timing equalization

- In-memory throttle: 5 failures per 15-minute window, then a 15-minute lock.
- Keyed by normalized username and by client IP. Either key locked returns
  `429 {"error":"Too many failed login attempts. Try again later."}` with a
  `Retry-After` header.
- A successful login clears the username counter (the IP counter persists).
- The lock is checked before password verification so Argon2 cannot be used as
  a CPU/memory DoS.
- Every login performs exactly one password verification. Missing/inactive
  users are verified against a per-process dummy Argon2 hash so timing does not
  reveal whether a username exists.

## 4. Password policy

Length 8-128 with at least one lowercase, one uppercase, one digit and one
symbol. Applied to create-user, admin password reset and self password change.

Failure: `400 {"error":"Password must be 8-128 characters and include an
uppercase letter, a lowercase letter, a digit and a symbol."}`.

The client-side profile check is aligned to the same rule.

## 5. Security headers and optional HTTPS

Always sent (when the endpoint has not set its own value):

- `X-Content-Type-Options: nosniff`
- `X-Frame-Options: DENY`
- `Referrer-Policy: no-referrer`
- `Cache-Control: no-store` (an endpoint-provided `Cache-Control`, such as the
  collections `private, no-cache` ETag behavior, is preserved)

Only when `AMS_FORCE_HTTPS=1`:

- Django HTTPS is served via the `run-django-https.bat` local certificate (see `SETUP-WINDOWS.md`).
- Django: `SECURE_SSL_REDIRECT`, `SECURE_HSTS_SECONDS=31536000`,
  `SECURE_HSTS_INCLUDE_SUBDOMAINS`, secure cookie flags.

Django keeps `AMS_DEBUG=1` for local development and remains fail-closed at
`AMS_DEBUG=0`.

## 6. Security audit log, token revocation and logout

Schema (idempotent):

- `dbo.ams_security_log`:
  `log_id BIGINT IDENTITY PRIMARY KEY`, `event_time DATETIME2 DEFAULT
  SYSUTCDATETIME()`, `event_type NVARCHAR(50)`, `username NVARCHAR(100) NULL`,
  `actor NVARCHAR(100) NULL`, `detail NVARCHAR(500) NULL`,
  `ip_address NVARCHAR(64) NULL`; index on `event_time`.
- `dbo.ams_users.token_version INT NOT NULL DEFAULT 0`.

JWT includes a `token_version` claim. Authentication looks up the user,
requires the account to be active, and requires the claim to equal the stored
version; otherwise `401`.

`token_version` is bumped on password change and on logout. Admin resets
invalidate the target's sessions. A self password change returns a fresh token
so the current session continues.

`POST /api/auth/logout` (authenticated) bumps the version, writes a `logout`
audit row and returns `{"ok":true}`. The client calls it best-effort before
clearing the local session.

Logged events: `login_success`, `login_failure`, `login_locked`, `logout`,
`password_change`, `user_create`, `user_update`, `user_delete`, `backup`.
Audit writes are best-effort and never block the operation. No secrets are
logged.

## Testing

- Django unit tests for password policy, role tiers, throttle, security
  headers and token-version validation.
- Django test run.
- `node --check` on modified JavaScript.
- Behavior parity check between the two backends, then the same port to
  AMS-v4-0.
