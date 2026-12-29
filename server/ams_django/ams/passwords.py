"""Server-side password strength rule.

All password creation and change paths enforce the same rule and message.
"""

MIN_LENGTH = 8
MAX_LENGTH = 128

MESSAGE = (
    "Password must be 8-128 characters and include an uppercase letter, "
    "a lowercase letter, a digit and a symbol."
)

REUSE_MESSAGE = "New password cannot be the same as one of the last 3 passwords."


def is_valid(password):
    if not password:
        return False
    if len(password) < MIN_LENGTH or len(password) > MAX_LENGTH:
        return False

    lower = upper = digit = symbol = False
    for ch in password:
        if ch.islower():
            lower = True
        elif ch.isupper():
            upper = True
        elif ch.isdigit():
            digit = True
        else:
            symbol = True
    return lower and upper and digit and symbol


def _history_pair(entry):
    if isinstance(entry, dict):
        salt = entry.get("password_salt") or entry.get("salt")
        stored = entry.get("password_hash") or entry.get("hash")
        return salt, stored
    try:
        salt, stored = entry
    except (TypeError, ValueError):
        return None, None
    return salt, stored


def is_reused(candidate, current_hash, current_salt, history):
    """True when candidate matches the current password or a history entry."""
    if not candidate:
        return False
    import ams.crypto as crypto

    if current_hash and current_salt:
        try:
            if crypto.verify_password(candidate, str(current_salt), str(current_hash)):
                return True
        except Exception:
            pass
    for entry in history or []:
        salt, stored = _history_pair(entry)
        if not salt or not stored:
            continue
        try:
            if crypto.verify_password(candidate, str(salt), str(stored)):
                return True
        except Exception:
            continue
    return False
