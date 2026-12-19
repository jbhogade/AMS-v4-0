"""API + frontend views for the AMS-v4-0 Django backend.

Endpoint behavior (status codes, payloads, role gates, error messages) is
implemented here and serves the frontend same-origin.
"""

import json
import logging
import os
import uuid
from datetime import datetime, timedelta, timezone
from functools import wraps

import pyodbc
from django.conf import settings
from django.http import FileResponse, Http404, HttpResponse, JsonResponse

from . import access, crypto, passwords, throttle
from .db import (
    ALLOWED_KEYS,
    CollectionSaveError,
    DEFAULT_THEME,
    VALID_THEMES,
    get_db,
    is_valid_user_role,
)

logger = logging.getLogger(__name__)

_DUMMY_HASH = None


def _dummy_password_hash():
    """A per-process Argon2 hash used to equalize login timing for unknown
    usernames (prevents username enumeration)."""
    global _DUMMY_HASH
    if _DUMMY_HASH is None:
        salt = crypto.new_salt()
        _DUMMY_HASH = (salt, crypto.hash_password(os.urandom(16).hex(), salt))
    return _DUMMY_HASH


def _client_ip(request):
    return request.META.get("REMOTE_ADDR", "")

DB_UNAVAILABLE_MSG = (
    "Database unavailable. Check that SQL Server is running and run "
    "database/Setup-AMS-v4-0.bat, then restart the API."
)
ROOT_ROLES = ("Super Root", "Supreme Root")
MAX_COLLECTION_BYTES = 16_000_000


def _db_error():
    return JsonResponse({"error": DB_UNAVAILABLE_MSG}, status=503)


def _body_json(request):
    """Parse a JSON request body -> (dict|list|None, error_response)."""
    try:
        return json.loads(request.body or b"{}"), None
    except ValueError:
        return None, JsonResponse({"error": "Invalid JSON body."}, status=400)


def require_auth(view):
    @wraps(view)
    def wrapper(request, *args, **kwargs):
        auth = request.headers.get("Authorization", "")
        if not auth.startswith("Bearer "):
            return JsonResponse({"error": "Unauthorized."}, status=401)
        try:
            claims = crypto.validate_token(auth[7:].strip(), settings)
        except Exception:
            return JsonResponse({"error": "Unauthorized."}, status=401)
        request.username = claims.get("nameidentifier") or claims.get("sub") or ""
        request.role = claims.get("role", "")
        request.claims = claims
        try:
            db = get_db()
            user = db.find_user(request.username)
        except pyodbc.Error:
            return _db_error()
        try:
            token_version = int(claims.get("token_version"))
        except (TypeError, ValueError):
            return JsonResponse({"error": "Unauthorized."}, status=401)
        # Logout revokes only the caller's own token (its jti). The session
        # ledger is authoritative: a validly-signed token with a missing,
        # expired, or revoked session row is rejected.
        jti = claims.get("jti")
        if not db.is_session_valid(jti):
            return JsonResponse({"error": "Unauthorized."}, status=401)
        if (
            user is None
            or not user["active"]
            or token_version != int(user.get("token_version") or 0)
        ):
            return JsonResponse({"error": "Unauthorized."}, status=401)
        request.user = user
        request.db = db
        return view(request, *args, **kwargs)

    return wrapper


def profile_dict(user, preferences=None):
    name = user["display_name"] or user["linked_employee"] or user["username"]
    prefs = preferences or {}
    return {
        "username": user["username"],
        "role": user["role"],
        "name": name,
        "displayName": user["display_name"],
        "linkedEmployee": user["linked_employee"],
        "email": user["email"],
        "contactNo": user["contact_no"],
        "address": user["address"],
        "dob": user["dob"],
        "gender": user["gender"],
        "remarks": user["remarks"],
        "theme": prefs.get("theme", DEFAULT_THEME),
        "sidebarPinned": bool(prefs.get("sidebarPinned", False)),
    }


def _validate_theme(value):
    if not isinstance(value, str):
        return None
    return value if value in VALID_THEMES else None


def user_summary(user):
    return {
        "username": user["username"],
        "role": user["role"],
        "displayName": user["display_name"],
        "linkedEmployee": user["linked_employee"],
        "email": user["email"],
        "remarks": user["remarks"],
        "active": user["active"],
    }


def is_root(role):
    return role in ROOT_ROLES


# ---- /api/auth ---------------------------------------------------------------


def login(request):
    if request.method != "POST":
        return HttpResponse(status=405)
    body, err = _body_json(request)
    if err:
        return err
    body = body if isinstance(body, dict) else {}
    username = (body.get("username") or "").strip()
    password = body.get("password") or ""
    if not username or not password:
        return JsonResponse({"error": "Username and password are required."}, status=400)
    ip = _client_ip(request)

    locked, retry_after = throttle.is_locked(username, ip)
    if locked:
        try:
            get_db().log_security_event(
                "login_locked", username, None, "Locked out", ip
            )
        except pyodbc.Error:
            pass
        response = JsonResponse(
            {"error": "Too many failed login attempts. Try again later."}, status=429
        )
        response["Retry-After"] = str(retry_after)
        return response

    try:
        db = get_db()
        user = db.find_user(username)
        if user is not None:
            password_ok = db.verify_password(user, password)
        else:
            # Verify against a dummy hash so timing does not reveal whether the
            # username exists.
            salt, stored = _dummy_password_hash()
            password_ok = crypto.verify_password(password, salt, stored)
    except pyodbc.Error:
        return _db_error()

    if user is None or not user["active"] or not password_ok:
        throttle.record_failure(username, ip)
        reason = (
            "unknown user"
            if user is None
            else ("inactive" if not user["active"] else "bad password")
        )
        db.log_security_event("login_failure", username, None, reason, ip)
        return JsonResponse({"error": "Invalid username or password."}, status=401)

    jti = str(uuid.uuid4())
    expires_at = datetime.now(tz=timezone.utc) + timedelta(
        minutes=getattr(settings, "JWT_EXPIRY_MINUTES", 480)
    )
    max_sessions = int(getattr(settings, "MAX_CONCURRENT_SESSIONS", 3))
    try:
        blocked = db.create_session(jti, user["username"], expires_at, max_sessions)
    except pyodbc.Error:
        return _db_error()
    if blocked is not None:
        db.log_security_event(
            "login_blocked", user["username"], None, "max sessions", ip
        )
        return JsonResponse(
            {
                "error": (
                    f"This account is already signed in on {blocked} systems. "
                    "Sign out of one to continue."
                ),
                "code": "session_limit",
                "maxSessions": max_sessions,
            },
            status=409,
        )

    throttle.record_success(username)
    db.log_security_event("login_success", user["username"], user["username"], None, ip)
    name = user["display_name"] or user["linked_employee"] or user["username"]
    token = crypto.create_token(
        user["username"], user["role"], name, settings,
        token_version=user.get("token_version") or 0,
        jti=jti,
    )
    try:
        prefs = db.get_user_preferences(user["username"])
    except pyodbc.Error:
        prefs = {"theme": DEFAULT_THEME, "sidebarPinned": False}
    return JsonResponse({
        "token": token,
        "username": user["username"],
        "role": user["role"],
        "name": name,
        "displayName": name,
        "linkedEmployee": user["linked_employee"],
        "email": user["email"],
        "contactNo": user["contact_no"],
        "address": user["address"],
        "dob": user["dob"],
        "gender": user["gender"],
        "theme": prefs.get("theme", DEFAULT_THEME),
        "sidebarPinned": bool(prefs.get("sidebarPinned", False)),
    })


@require_auth
def logout(request):
    if request.method != "POST":
        return HttpResponse(status=405)
    try:
        db = get_db()
        claims = getattr(request, "claims", {}) or {}
        jti = claims.get("jti")
        exp = claims.get("exp")
        if exp:
            expires_at = datetime.fromtimestamp(int(exp), tz=timezone.utc)
        else:
            expires_at = datetime.now(tz=timezone.utc) + timedelta(
                minutes=getattr(settings, "JWT_EXPIRY_MINUTES", 480)
            )
        # Revoke only this token so the user's other tabs/devices stay signed in.
        db.revoke_token(jti, request.username, expires_at)
    except pyodbc.Error:
        return _db_error()
    db.log_security_event(
        "logout", request.username, request.username, None, _client_ip(request)
    )
    return JsonResponse({"ok": True})


@require_auth
def refresh(request):
    """Exchange a still-valid token for a fresh one with a renewed expiry.

    The session keeps its jti (same slot, so the concurrent-login cap is
    unaffected), and its expiry is extended.
    """
    if request.method != "POST":
        return HttpResponse(status=405)
    user = request.user
    jti = (getattr(request, "claims", {}) or {}).get("jti")
    expires_at = datetime.now(tz=timezone.utc) + timedelta(
        minutes=getattr(settings, "JWT_EXPIRY_MINUTES", 480)
    )
    try:
        db = get_db()
        db.touch_session(jti, expires_at)
    except pyodbc.Error:
        return _db_error()
    name = user["display_name"] or user["linked_employee"] or user["username"]
    token = crypto.create_token(
        user["username"], user["role"], name, settings,
        token_version=user.get("token_version") or 0,
        jti=jti,
    )
    return JsonResponse({"token": token})


@require_auth
def me(request):
    try:
        db = request.db
        user = request.user
    except AttributeError:
        return _db_error()

    if request.method == "GET":
        try:
            prefs = db.get_user_preferences(user["username"])
        except pyodbc.Error:
            return _db_error()
        return JsonResponse(profile_dict(user, prefs))

    if request.method != "PUT":
        return HttpResponse(status=405)

    body, err = _body_json(request)
    if err:
        return err
    body = body if isinstance(body, dict) else {}

    new_password = (body.get("newPassword") or "").strip()
    if new_password:
        if not (body.get("currentPassword") or "").strip() or not db.verify_password(user, body["currentPassword"]):
            return JsonResponse({"error": "Current password is incorrect."}, status=400)
        if not passwords.is_valid(new_password):
            return JsonResponse({"error": passwords.MESSAGE}, status=400)

    email = body.get("email")
    if email is None or not str(email).strip():
        email = user["email"]
    else:
        email = str(email).strip()

    db.update_user(
        username=request.username,
        new_password=new_password or None,
        role=None,
        linked_employee=user["linked_employee"],
        email=email,
        remarks=user["remarks"],
        active=None,
        display_name=body.get("displayName") if body.get("displayName") is not None else None,
        contact_no=body.get("contactNo"),
        address=body.get("address"),
        dob=body.get("dob"),
        gender=body.get("gender"),
    )
    updated = db.find_user(request.username) or user
    try:
        prefs = db.get_user_preferences(updated["username"])
    except pyodbc.Error:
        prefs = {"theme": DEFAULT_THEME, "sidebarPinned": False}
    profile = profile_dict(updated, prefs)
    if new_password:
        # The password change bumped token_version, invalidating every token.
        # Drop the now-dead session rows and seed a fresh one for the
        # replacement token returned to this still-signed-in client.
        db.log_security_event(
            "password_change", request.username, request.username, None, _client_ip(request)
        )
        new_jti = str(uuid.uuid4())
        expires_at = datetime.now(tz=timezone.utc) + timedelta(
            minutes=getattr(settings, "JWT_EXPIRY_MINUTES", 480)
        )
        try:
            db.revoke_all_sessions(updated["username"])
            db.create_session(new_jti, updated["username"], expires_at, 10 ** 6)
        except pyodbc.Error:
            return _db_error()
        name = updated["display_name"] or updated["linked_employee"] or updated["username"]
        profile["token"] = crypto.create_token(
            updated["username"], updated["role"], name, settings,
            token_version=updated.get("token_version") or 0,
            jti=new_jti,
        )
    return JsonResponse(profile)


@require_auth
def preferences(request):
    """Per-user UI preferences (theme + desktop sidebar pin) in SQL."""
    try:
        db = request.db
        user = request.user
    except AttributeError:
        return _db_error()

    if request.method == "GET":
        try:
            return JsonResponse(db.get_user_preferences(user["username"]))
        except pyodbc.Error:
            return _db_error()

    if request.method != "PUT":
        return HttpResponse(status=405)

    body, err = _body_json(request)
    if err:
        return err
    body = body if isinstance(body, dict) else {}

    current = db.get_user_preferences(user["username"])
    theme = current["theme"]
    if "theme" in body:
        requested = body.get("theme")
        if not isinstance(requested, str):
            return JsonResponse(
                {"error": "Theme must be one of the valid theme names: " + ", ".join(VALID_THEMES) + "."},
                status=400,
            )
        validated = _validate_theme(requested.strip())
        if not validated:
            return JsonResponse(
                {"error": "Unknown theme. Valid themes: " + ", ".join(VALID_THEMES) + "."},
                status=400,
            )
        theme = validated

    pinned = current["sidebarPinned"]
    if "sidebarPinned" in body and body.get("sidebarPinned") is not None:
        pinned = bool(body.get("sidebarPinned"))

    try:
        saved = db.save_user_preferences(user["username"], theme, pinned)
        return JsonResponse(saved)
    except pyodbc.Error:
        return _db_error()


@require_auth
def users(request):
    try:
        db = get_db()
    except pyodbc.Error:
        return _db_error()

    if request.method == "GET":
        if not is_root(request.role):
            return HttpResponse(status=403)
        try:
            return JsonResponse([user_summary(u) for u in db.list_users()], safe=False)
        except pyodbc.Error:
            return _db_error()

    if request.method != "POST":
        return HttpResponse(status=405)

    if not is_root(request.role):
        return HttpResponse(status=403)
    body, err = _body_json(request)
    if err:
        return err
    body = body if isinstance(body, dict) else {}

    role = body.get("role") or ""
    if role == "Supreme Root" and request.role != "Supreme Root":
        return HttpResponse(status=403)
    if not is_valid_user_role(role):
        return JsonResponse({"error": "Role is not a valid AMS role."}, status=400)

    username = (body.get("username") or "").strip()
    if not username or not str(body.get("password") or "").strip():
        return JsonResponse({"error": "Username and password are required."}, status=400)
    if not passwords.is_valid(str(body.get("password") or "")):
        return JsonResponse({"error": passwords.MESSAGE}, status=400)

    try:
        existing = db.find_user(username)
        if existing is not None:
            return JsonResponse({"error": f"Username '{username}' already exists."}, status=409)
        db.create_user(
            username=username,
            password=body["password"],
            role=role,
            linked_employee=body.get("linkedEmployee"),
            email=body.get("email"),
            remarks=body.get("remarks"),
            active=body.get("active", True),
        )
        db.log_security_event(
            "user_create", username, request.username, f"role={role}", _client_ip(request)
        )
        return JsonResponse({"ok": True, "username": username, "role": role})
    except pyodbc.Error:
        return _db_error()


@require_auth
def user_detail(request, username):
    if not is_root(request.role):
        return HttpResponse(status=403)
    try:
        db = get_db()
        user = db.find_user(username)
    except pyodbc.Error:
        return _db_error()
    if user is None:
        return JsonResponse({"error": f"User '{username}' not found."}, status=404)

    if request.method == "PUT":
        body, err = _body_json(request)
        if err:
            return err
        body = body if isinstance(body, dict) else {}
        new_password = body.get("password") or None
        if new_password and not passwords.is_valid(str(new_password)):
            return JsonResponse({"error": passwords.MESSAGE}, status=400)
        role = body.get("role")
        if (user["role"] == "Supreme Root" or role == "Supreme Root") and request.role != "Supreme Root":
            return HttpResponse(status=403)
        if role is not None and not is_valid_user_role(role):
            return JsonResponse({"error": "Role is not a valid AMS role."}, status=400)
        try:
            db.update_user(
                username=username,
                new_password=new_password,
                role=role,
                linked_employee=body.get("linkedEmployee"),
                email=body.get("email"),
                remarks=body.get("remarks"),
                active=body.get("active"),
                display_name=body.get("displayName"),
                contact_no=body.get("contactNo"),
                address=body.get("address"),
                dob=body.get("dob"),
                gender=body.get("gender"),
            )
            db.log_security_event(
                "user_update", username, request.username, None, _client_ip(request)
            )
            if new_password:
                # A password reset bumps token_version (killing every token), so
                # the old session rows are dead weight that would otherwise keep
                # occupying the user's session slots.
                db.revoke_all_sessions(username)
                db.log_security_event(
                    "password_change", username, request.username, "admin reset",
                    _client_ip(request),
                )
            return JsonResponse({"ok": True, "username": username})
        except pyodbc.Error:
            return _db_error()

    if request.method == "DELETE":
        if user["role"] == "Supreme Root":
            return HttpResponse(status=403)
        if user["role"] == "Super Root" and request.role != "Supreme Root":
            return HttpResponse(status=403)
        try:
            db.delete_user(username)
            db.log_security_event(
                "user_delete", username, request.username, None, _client_ip(request)
            )
            return JsonResponse({"ok": True, "username": username})
        except pyodbc.Error:
            return _db_error()

    return HttpResponse(status=405)


# ---- /api/collections (bulk load) --------------------------------------------


@require_auth
def collections_all(request):
    if request.method != "GET":
        return HttpResponse(status=405)
    try:
        db = get_db()
        etag = '"' + db.get_collections_version() + '"'
        incoming = request.headers.get("If-None-Match") or ""
        if incoming in (etag, "W/" + etag):
            response = HttpResponse(status=304)
            response["ETag"] = etag
            response["Cache-Control"] = "private, no-cache"
            return response
        all_raw = db.get_all_collections()
        payload = {}
        for key in ALLOWED_KEYS:
            stored = all_raw.get(key)
            if not stored or not str(stored).strip():
                payload[key] = []
                continue
            try:
                payload[key] = json.loads(stored)
            except (TypeError, ValueError, json.JSONDecodeError):
                payload[key] = []
        response = JsonResponse(payload)
        response["ETag"] = etag
        response["Cache-Control"] = "private, no-cache"
        return response
    except pyodbc.Error:
        return _db_error()


# ---- /api/collection ---------------------------------------------------------


@require_auth
def collection(request, key):
    if key not in ALLOWED_KEYS:
        return JsonResponse({"error": f"Unknown collection: {key}"}, status=404)
    if request.method in ("PUT", "DELETE") and not access.can_write(request.role, key):
        return JsonResponse({"error": access.FORBIDDEN_MESSAGE}, status=403)
    try:
        db = get_db()
        if request.method == "GET":
            stored = db.get_collection(key)
            if not stored or not stored.strip():
                return HttpResponse("[]", content_type="application/json; charset=utf-8")
            return HttpResponse(stored, content_type="application/json; charset=utf-8")

        if request.method == "DELETE":
            db.save_collection(key, "[]")
            return JsonResponse({"ok": True, "collection": key, "count": 0})

        if request.method != "PUT":
            return HttpResponse(status=405)

        if len(request.body) > MAX_COLLECTION_BYTES:
            return JsonResponse({"error": "Payload too large."}, status=400)
        body, err = _body_json(request)
        if err:
            return err
        if not isinstance(body, (dict, list)):
            return JsonResponse({"error": "Body must be a JSON array or object."}, status=400)

        db.save_collection(key, request.body.decode("utf-8", errors="replace"))
        return JsonResponse({"ok": True, "collection": key})
    except CollectionSaveError as ex:
        return JsonResponse({"error": str(ex)}, status=409)
    except pyodbc.Error:
        return _db_error()


# ---- /api/health -------------------------------------------------------------


def health(request):
    return JsonResponse({"ok": True, "app": "AMS-v4-0 API", "database": "AMS-v4-0"})


# ---- /api/backup -------------------------------------------------------------


@require_auth
def backup(request):
    if request.method != "POST":
        return HttpResponse(status=405)
    if not is_root(request.role):
        return JsonResponse(
            {"error": "Only Super Root and Supreme Root can take a SQL backup."},
            status=403,
        )
    try:
        db = get_db()
        result = db.backup_database(str(settings.FRONTEND_ROOT))
        db.log_security_event(
            "backup", request.username, request.username, "sql backup", _client_ip(request)
        )
        return JsonResponse(result)
    except OSError as ex:
        logger.error("SQL backup copy failed: %s", ex)
        return JsonResponse({"error": str(ex)}, status=500)
    except Exception as ex:  # noqa: BLE001 - never echo SQL/server details
        logger.error("SQL backup failed: %s", ex)
        return JsonResponse(
            {"error": "SQL backup failed. Check the API logs for details."}, status=500
        )


# ---- frontend serving (same-origin static files) ----------------------------

# Static-file guard: never expose backend sources, SQL scripts, git metadata,
# dotfiles, or database backups through the frontend catch-all.
# server/ holds the Django backend and its .env (DB connection, JWT key), and
# SQL-DB-Backup/*.bak are full database dumps.
_BLOCKED_TOP_LEVEL = {"server", "database", ".git", "sql-db-backup"}


def _is_blocked_path(rel):
    normalized = rel.replace("\\", "/").lstrip("/")
    parts = [part for part in normalized.split("/") if part and part != "."]
    if not parts:
        return False
    if parts[0].lower() in _BLOCKED_TOP_LEVEL:
        return True
    if normalized.lower().endswith(".bak"):
        return True
    return any(part.startswith(".") for part in parts)


def _safe_path(rel):
    root = os.path.realpath(settings.FRONTEND_ROOT)
    target = os.path.realpath(os.path.join(root, rel))
    if target != root and not target.startswith(root + os.sep):
        return None
    return target


def _serve_file(request, rel):
    if _is_blocked_path(rel):
        raise Http404
    path = _safe_path(rel)
    if path is None or not os.path.isfile(path):
        raise Http404
    return FileResponse(open(path, "rb"))


def index(request):
    return _serve_file(request, "index.html")


def page(request, name):
    if not name or ".." in name or "/" in name:
        raise Http404
    return _serve_file(request, os.path.join("pages", name))


def asset(request, path):
    if path == "":
        return _serve_file(request, "index.html")
    if path.endswith("/"):
        raise Http404
    return _serve_file(request, path)
