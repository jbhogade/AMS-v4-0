# User Password Management, Full Name and Forced Password Change Design

Date: 2026-12-20
Status: Approved

## Goal

1. Add a required **Full Name** field when a login account is created (and edited)
   in User Master.
2. Force a password change on a user's first login.
3. Force a password change whenever another user resets that account's password
   from User Master (only the account owner should know the new password).
4. Reject a new password that matches the account's current password or any of
   its previous passwords (last 3 stored entries, current included).
5. Keep the existing password strength policy and report it to the user.

## Current Password Requirements (unchanged)

Enforced by `server/ams_django/ams/passwords.py` (`is_valid`) on profile change,
user create and user edit:

- Length 8-128 characters
- At least one uppercase letter, one lowercase letter, one digit, one symbol
- Message: `Password must be 8-128 characters and include an uppercase letter, a lowercase letter, a digit and a symbol.`

## Decisions (agreed)

- **Full Name** maps to the existing `dbo.ams_users.display_name` column (no new
  column). Login/display already prefer `display_name` over linked employee and
  username.
- **Forced change UX**: login succeeds with a `mustChangePassword` flag; the API
  blocks every endpoint until the password changes; the frontend shows a
  blocking "Set a new password" screen on every page.
- **Existing accounts**: migration flags every existing account except the two
  seed accounts (`operator.sys`, `admin`); newly created and admin-reset
  accounts start flagged.
- **Reuse history**: every password the account receives (create, admin reset,
  self change) is recorded; the candidate must not verify against the current
  hash or any of the last 3 stored history entries.

## Architecture

### Database (`server/ams_django/ams/db.py`, `database/AMS-TEST.sql`)

- `dbo.ams_users` gains `must_change_password BIT NOT NULL DEFAULT 0`.
- New table `dbo.ams_password_history`:
  - `id INT IDENTITY(1,1) PRIMARY KEY`
  - `username NVARCHAR(100) NOT NULL`
  - `password_hash NVARCHAR(256) NOT NULL`
  - `password_salt NVARCHAR(100) NOT NULL`
  - `set_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()`
  - index `IX_ams_password_history_username_id` on `(username, id DESC)`.
- `SCHEMA_ALTERS_SQL` migration (single guarded block):
  - When `must_change_password` column is absent: add the column and set
    `must_change_password = 1` for all users except `operator.sys` and `admin`.
  - Create the history table/index when missing.
  - Backfill the history table once (only when it is empty) from every user's
    current `password_hash` / `password_salt` so the current password counts
    against reuse immediately.
- `_USER_COLUMNS` / `_row_to_user` include `must_change_password`
  (`must_change_password`, default `False` if missing).

### DB methods (`db.py`)

- `create_user(..., display_name=None, must_change_password=True)`:
  - insert with `must_change_password`, `display_name` (fallback to
    `linked_employee` when not supplied by direct callers);
  - record the initial password hash/salt in history;
  - trim history to the latest 3 rows for the username.
- `update_user(..., new_password, display_name, ..., must_change_password=None)`:
  - when `new_password` is set: rehash, bump `token_version`, set
    `must_change_password = 1` only when `must_change_password is True`
    (admin reset); a self change passes `False` to clear it;
  - record the new hash in history and trim to 3.
- `password_history(username)` → most recent 3 rows (hash, salt) ordered by
  `id DESC`.
- `record_password_history(conn, username, digest, salt, keep=3)` helper:
  inserts and deletes rows older than the latest 3 for that username.
- `delete_user` also removes the user's history rows.

### Password reuse rule (`passwords.py`)

- `REUSE_MESSAGE = "New password cannot be the same as one of the last 3 passwords."`
- `is_reused(candidate, current_hash, current_salt, history)`:
  - returns True when `crypto.verify_password(candidate, current_salt, current_hash)`
    matches, or any `(salt, hash)` entry in `history` matches.
  - Pure function, no DB, unit-testable. Works with Argon2id and legacy PBKDF2
    hashes because it delegates to `crypto.verify_password`.
- Order of checks on every password set path: strength first
  (`passwords.is_valid`), then reuse (`passwords.is_reused`).

### API (`server/ams_django/ams/views.py`)

- `profile_dict` and login response include `mustChangePassword`
  (`bool(user.get("must_change_password"))`).
- `POST /api/auth/users`:
  - requires non-empty `displayName` in addition to username/password/site/role;
  - creates the account with `must_change_password = True` and `display_name`.
- `PUT /api/auth/users/<username>`:
  - when `password` is supplied: validates strength, then loads user +
    `db.password_history(username)`; rejects with 400 and `passwords.REUSE_MESSAGE`
    on reuse; on success `update_user(..., must_change_password=True)` and the
    existing token_version bump / session revoke / security log;
  - `displayName` is only overwritten when the body contains it (fixes the
    unconditional overwrite on partial admin updates).
- `PUT /api/auth/me`:
  - when `newPassword` is supplied: currentPassword check, strength check, then
    reuse check against the user's history; on success `update_user(...,
    must_change_password=False)` and the existing token reissue flow.
- `require_auth` enforcement:
  - while `user["must_change_password"]` is truthy, only allow:
    - `GET /api/auth/me`
    - `PUT /api/auth/me` that sets `newPassword` (otherwise 403)
    - `POST /api/auth/logout`
  - everything else returns `403 {"code": "password_change_required", "error":
    "Password change required."}`.
  - `/api/auth/refresh` is blocked while flagged.

### Frontend

- `js/login.js`: store `mustChangePassword` in the session
  (`amsSetSession` payload).
- `js/layout.js`:
  - `initLayout` checks the session (and `GET /api/auth/me` result) for
    `mustChangePassword`; when true it renders a blocking full-screen overlay
    with "Set a new password" (new password + confirm, strength hint, error
    area, and a Sign Out button that calls logout);
  - submitting calls `PUT /api/auth/me` with `currentPassword` + `newPassword`;
    on success store the returned token and `mustChangePassword: false`, reload;
  - reuse/strength errors from the API are shown verbatim.
- `js/profile.js`: unchanged flow; server reuse error surfaces through the
  existing error handling.
- `pages/user-master.html` (`AMS_MASTER_CONFIG`):
  - new required `displayName` field ("Full Name", text) right after Username,
    shown in table;
  - create/edit payload sends `displayName`;
  - password field keeps its existing create-required / edit-optional meaning;
    editing with a password is an admin reset and triggers forced change.

## Error Handling

- Invalid/legacy/tampered history rows never crash verification;
  `crypto.verify_password` returns False and the row is skipped.
- Empty history still blocks the current password because the current hash is
  always checked directly.
- DB errors keep returning the existing `_db_error()` 503 response.
- Reuse check happens before any write; a rejected change leaves the flag and
  history untouched.

## Testing

### Automated (sandbox)

- `ams/tests/test_security.py`: `is_reused` (current hash match, history match,
  no match, empty history, legacy PBKDF2 hash), `mustChangePassword` in
  `profile_dict`, reuse message constant.
- `ams/tests/test_security.py` / new view tests: `require_auth` gate returns 403
  with code `password_change_required` for blocked routes and allows me/logout.
- JSDOM harness: login stores `mustChangePassword`, overlay renders when flagged,
  overlay submit sends current+new password and clears the flag, User Master
  create payload includes `displayName`.
- Existing 70 Django tests + JSDOM suites must stay green; `node --check` on
  changed JS.

### User-run (local machine with SQL Server)

1. Start the API against SQL Server and log in as `admin` (no forced prompt for
   seed accounts).
2. User Master → create a user with Full Name + strong password; confirm the
   Full Name shows in the table and login greeting.
3. Log in as the new user: forced "Set a new password" screen appears; confirm
   `GET /api/collections` returns 403 `password_change_required` before changing.
4. Try the current password as the new password (rejected as reuse), then set a
   new valid one; confirm normal access and that the overlay does not reappear.
5. As admin, edit the same user and enter a new password (reset); log in as the
   user and confirm the forced screen returns.
6. Change the password 4 times trying to return to one of the last 3; confirm
   the oldest (4th back) is allowed once it has dropped out of history.
7. Run `python3 -m unittest discover -s ams/tests -t .` from
   `server/ams_django` with SQL Server available and confirm skips disappear.
