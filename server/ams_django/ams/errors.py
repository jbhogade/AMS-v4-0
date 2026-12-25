"""Error classification + fallback file store for the Error Log.

Every application error (server database failure, unexpected exception, API
failure, or browser-reported failure) is stored in dbo.ams_error_log with
Actor Role = "System Log" so it stays separate from user activity. When the
database cannot be reached the entry is appended to a JSONL fallback file
outside the web root instead; the Error Log tab merges both.
"""

import json
import logging
import os
import threading
from datetime import datetime, timezone

logger = logging.getLogger(__name__)

SYSTEM_ACTOR_ROLE = "System Log"
SYSTEM_ACTOR_USERNAME = "system"
DEFAULT_LEVEL = "error"
FALLBACK_FILE_NAME = "error-log-fallback.jsonl"
MAX_MESSAGE = 1000
MAX_DETAIL = 60000
MAX_PAGE = 200
MAX_ENDPOINT = 200
MAX_ACTOR = 100

SERVER_CATEGORIES = (
    "db_connection",
    "db_missing",
    "schema",
    "data_type",
    "db_constraint",
    "db_error",
    "unexpected",
    "api_error",
)

CLIENT_CATEGORIES = (
    "client_api",
    "client_save",
    "client_js",
    "client_other",
)

ALL_CATEGORIES = SERVER_CATEGORIES + CLIENT_CATEGORIES

_fallback_lock = threading.Lock()


def _text(value, limit):
    if value is None:
        return None
    text = str(value)
    return text if len(text) <= limit else text[:limit]


def _sqlstate_and_text(ex):
    args = getattr(ex, "args", ()) or ()
    sqlstate = ""
    message = str(ex)
    if len(args) >= 2 and isinstance(args[0], str) and isinstance(args[1], str):
        sqlstate, message = args[0], args[1]
    elif args and isinstance(args[0], str):
        message = args[0]
    return sqlstate, message


# ---- classification ----------------------------------------------------------


def classify_db_error(ex):
    """Map a pyodbc exception to one of the db_* categories."""
    sqlstate, message = _sqlstate_and_text(ex)
    state = (sqlstate or "").upper()
    text = (message or "").lower()

    if state in ("HYT00", "HYT01", "08001", "08004", "08S01", "28000", "IM002", "IM003", "IM004"):
        return "db_connection"
    if state in ("42S02", "42S22", "42S12", "S0002", "S0022", "42S01", "42S11"):
        return "schema"
    if state in ("22018", "22007", "22001", "22003", "22005", "22008"):
        return "data_type"
    if state in ("23000", "23505", "23503", "23502", "23514"):
        return "db_constraint"

    if (
        "login timeout expired" in text
        or "unable to connect" in text
        or "tcp provider" in text
        or "named pipes provider" in text
        or "communication link failure" in text
        or "server is not found" in text
        or "network-related" in text
        or "could not open a connection" in text
        or "connection timeout" in text
        or "data source name not found" in text
    ):
        return "db_connection"
    if "cannot open database" in text or "database does not exist" in text:
        return "db_missing"
    if (
        "invalid object name" in text
        or "invalid column name" in text
        or "invalid column" in text
        or "could not find stored procedure" in text
        or "does not exist" in text and "column" in text
    ):
        return "schema"
    if (
        "conversion failed" in text
        or "error converting data type" in text
        or "operand type clash" in text
        or "truncated" in text
        or "arithmetic overflow" in text
        or "invalid data for" in text
    ):
        return "data_type"
    if (
        "violation of primary key" in text
        or "violation of unique key" in text
        or "duplicate key" in text
        or "foreign key" in text
        or "check constraint" in text
        or "cannot insert the value null" in text
    ):
        return "db_constraint"
    return "db_error"


def summarize_exception(ex):
    """Return (short message, full detail) for any exception."""
    sqlstate, message = _sqlstate_and_text(ex)
    short = (message or ex.__class__.__name__).strip().splitlines()
    short_text = short[0].strip() if short else ex.__class__.__name__
    detail_parts = [ex.__class__.__name__]
    if sqlstate:
        detail_parts.append("SQLSTATE " + str(sqlstate))
    detail_parts.append(str(ex))
    return _text(short_text, MAX_MESSAGE), _text("\n".join(detail_parts), MAX_DETAIL)


def normalize_category(category, is_client=False):
    cat = str(category or "").strip().lower()
    allowed = CLIENT_CATEGORIES if is_client else SERVER_CATEGORIES
    return cat if cat in allowed else ("client_other" if is_client else "db_error")


def make_entry(
    source="server",
    level=DEFAULT_LEVEL,
    category="db_error",
    message="",
    detail=None,
    page=None,
    actor_username=None,
    endpoint=None,
    ip_address=None,
    at=None,
):
    now = at or datetime.now(tz=timezone.utc).isoformat()
    src = "browser" if str(source).lower() == "browser" else "server"
    cat = normalize_category(category, is_client=(src == "browser"))
    lvl = "warning" if str(level).lower() == "warning" else DEFAULT_LEVEL
    return {
        "time": now,
        "source": src,
        "level": lvl,
        "category": cat,
        "page": _text(page, MAX_PAGE),
        "actorRole": SYSTEM_ACTOR_ROLE,
        "actorUsername": _text(actor_username or SYSTEM_ACTOR_USERNAME, MAX_ACTOR),
        "endpoint": _text(endpoint, MAX_ENDPOINT),
        "message": _text(message or cat, MAX_MESSAGE) or cat,
        "detail": _text(detail, MAX_DETAIL),
        "ip": _text(ip_address, 64),
    }


# ---- fallback JSONL store ----------------------------------------------------


def fallback_path(project_root):
    return os.path.abspath(os.path.join(str(project_root), "server", "ams_django", FALLBACK_FILE_NAME))


def append_fallback(project_root, entry):
    """Append one error entry as a JSON line; never raises."""
    try:
        path = fallback_path(project_root)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        line = json.dumps(entry, ensure_ascii=False)
        with _fallback_lock:
            with open(path, "a", encoding="utf-8") as handle:
                handle.write(line + "\n")
        return True
    except Exception as ex:  # noqa: BLE001 - error logging must never raise
        logger.warning("error-log fallback write failed: %s", ex)
        return False


def read_fallback(project_root, limit=500):
    """Read fallback entries newest-first as normalized error dicts."""
    path = fallback_path(project_root)
    if not os.path.isfile(path):
        return []
    rows = []
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as handle:
            for line in handle:
                line = line.strip()
                if not line:
                    continue
                try:
                    raw = json.loads(line)
                except ValueError:
                    continue
                if not isinstance(raw, dict):
                    continue
                entry = make_entry(
                    source=raw.get("source") or "server",
                    level=raw.get("level") or DEFAULT_LEVEL,
                    category=raw.get("category") or "db_error",
                    message=raw.get("message") or "",
                    detail=raw.get("detail"),
                    page=raw.get("page"),
                    actor_username=raw.get("actorUsername") or raw.get("actor_username"),
                    endpoint=raw.get("endpoint"),
                    ip_address=raw.get("ip"),
                    at=raw.get("time") or raw.get("error_time"),
                )
                entry["fallback"] = True
                rows.append(entry)
    except OSError as ex:
        logger.warning("error-log fallback read failed: %s", ex)
        return []
    rows.reverse()
    return rows[: max(1, min(int(limit or 500), 1000))]


def clear_fallback(project_root):
    path = fallback_path(project_root)
    try:
        with _fallback_lock:
            if os.path.isfile(path):
                with open(path, "w", encoding="utf-8"):
                    pass
        return True
    except OSError as ex:
        logger.warning("error-log fallback clear failed: %s", ex)
        return False
