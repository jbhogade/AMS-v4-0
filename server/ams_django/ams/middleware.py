"""Lazy database bootstrap at startup.

Runs once per process on first request: create database, schema, seed users,
migrate legacy collections, seed lookups. All idempotent and best-effort - a
failure (e.g. SQL Server is down or setup was not run) is logged and swallowed.
"""

import logging

logger = logging.getLogger(__name__)

_initialized = False


class SecurityHeadersMiddleware:
    """Add safe response headers, preserving an endpoint's own Cache-Control.

    Keeps the collections ETag response's "private, no-cache" header intact.
    """

    def __init__(self, get_response):
        self.get_response = get_response

    def __call__(self, request):
        response = self.get_response(request)
        if "X-Content-Type-Options" not in response:
            response["X-Content-Type-Options"] = "nosniff"
        if "X-Frame-Options" not in response:
            response["X-Frame-Options"] = "SAMEORIGIN"
        if "Referrer-Policy" not in response:
            response["Referrer-Policy"] = "no-referrer"
        if "Cache-Control" not in response:
            response["Cache-Control"] = "no-store"
        return response


class InitDbMiddleware:
    def __init__(self, get_response):
        self.get_response = get_response
        global _initialized
        if not _initialized:
            _initialized = True
            self._init()

    def _init(self):
        try:
            from .db import get_db

            get_db().initialize()
        except Exception as ex:  # noqa: BLE001 - init must never block requests
            logger.error(
                "AMS-v4-0 database init failed. Run database/Setup-AMS-v4-0.bat then retry. %s", ex
            )

    def __call__(self, request):
        return self.get_response(request)

class ErrorLogMiddleware:
    """Captures uncaught view exceptions and failed /api responses.

    Every entry is stored with Actor Role "System Log". Skips /api/errors
    itself (prevents recursion) and handled auth flows (401, 403
    password_change_required).
    """

    def __init__(self, get_response):
        self.get_response = get_response

    def __call__(self, request):
        try:
            response = self.get_response(request)
        except Exception as ex:
            self._record_unexpected(request, ex)
            raise
        self._record_api_failure(request, response)
        return response

    @staticmethod
    def _record_unexpected(request, ex):
        try:
            import traceback

            from .errors import classify_db_error, summarize_exception
            from .views import _record_server_error

            category = classify_db_error(ex) if _is_db_error(ex) else "unexpected"
            message, detail = summarize_exception(ex)
            stack = "".join(traceback.format_exception(type(ex), ex, ex.__traceback__))
            if stack:
                detail = (detail + "\n" + stack)[:60000]
            _record_server_error(request, category, message, detail, "error")
        except Exception:  # noqa: BLE001 - logging must never mask the real error
            pass

    @staticmethod
    def _record_api_failure(request, response):
        try:
            path = getattr(request, "path", "") or ""
            if not path.startswith("/api/") or path.startswith("/api/errors"):
                return
            status = int(getattr(response, "status_code", 200) or 200)
            if status < 400:
                return
            if status == 401:
                return
            if status == 403 and _is_password_change_required(response):
                return
            if status >= 500:
                level = "error"
                category = "api_error"
            else:
                level = "warning"
                category = "api_error"
            try:
                body = getattr(response, "content", b"") or b""
                text = body.decode("utf-8", errors="replace") if isinstance(body, bytes) else str(body)
            except Exception:  # noqa: BLE001
                text = ""
            message = f"HTTP {status} on {request.method} {path}"
            from .views import _record_server_error

            _record_server_error(request, category, message, text[:4000], level)
        except Exception:  # noqa: BLE001
            pass


def _is_db_error(ex):
    return type(ex).__module__.startswith("pyodbc")


def _is_password_change_required(response):
    try:
        content = getattr(response, "content", b"") or b""
        text = content.decode("utf-8", errors="replace") if isinstance(content, bytes) else str(content)
        return '"code"' in text and "password_change_required" in text
    except Exception:  # noqa: BLE001
        return False
