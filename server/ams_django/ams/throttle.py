"""In-memory login throttle.

After MAX_FAILURES failures inside WINDOW the username (and the client IP) is
locked for LOCK_DURATION. Single-process app, so a module-level dict guarded by
a lock is enough. Mirrors server/AMS.API/Data/LoginThrottle.cs.
"""

import threading
from collections import deque
from datetime import datetime, timedelta, timezone

MAX_FAILURES = 5
WINDOW = timedelta(minutes=15)
LOCK_DURATION = timedelta(minutes=15)
MAX_TRACKED_KEYS = 10_000

_lock = threading.Lock()
_entries = {}


class _Entry:
    __slots__ = ("failures", "locked_until")

    def __init__(self):
        self.failures = deque()
        self.locked_until = None


def _now():
    return datetime.now(tz=timezone.utc)


def _normalize(username):
    return (username or "").strip().lower()


def _keys(username, ip):
    keys = ["u:" + _normalize(username)]
    if ip:
        keys.append("ip:" + ip)
    return keys


def _prune(entry, now):
    cutoff = now - WINDOW
    while entry.failures and entry.failures[0] < cutoff:
        entry.failures.popleft()
    if entry.locked_until is not None and entry.locked_until <= now:
        entry.locked_until = None


def is_locked(username, ip):
    """Return (locked, retry_after_seconds)."""
    now = _now()
    until = None
    with _lock:
        for key in _keys(username, ip):
            entry = _entries.get(key)
            if entry is None:
                continue
            _prune(entry, now)
            if entry.locked_until is not None and entry.locked_until > now:
                if until is None or entry.locked_until > until:
                    until = entry.locked_until
    if until is None:
        return False, 0
    seconds = int((until - now).total_seconds() + 0.999)
    return True, max(1, seconds)


def record_failure(username, ip):
    now = _now()
    with _lock:
        _trim(now)
        for key in _keys(username, ip):
            entry = _entries.setdefault(key, _Entry())
            if entry.locked_until is not None and entry.locked_until > now:
                continue
            _prune(entry, now)
            entry.failures.append(now)
            if len(entry.failures) >= MAX_FAILURES:
                entry.locked_until = now + LOCK_DURATION
                entry.failures.clear()


def record_success(username):
    key = "u:" + _normalize(username)
    with _lock:
        _entries.pop(key, None)


def _trim(now):
    if len(_entries) <= MAX_TRACKED_KEYS:
        return
    for key in list(_entries.keys()):
        entry = _entries[key]
        _prune(entry, now)
        if not entry.failures and entry.locked_until is None:
            _entries.pop(key, None)


def reset_all():
    """Test helper: forget every tracked failure/lock."""
    with _lock:
        _entries.clear()
