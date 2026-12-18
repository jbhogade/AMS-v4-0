"""Password hashing + JWT, parity with the .NET API.

New passwords are hashed with Argon2id and stored as a PHC string
(``$argon2id$v=19$m=...,t=...,p=...$salt$digest``) matching the .NET
``HashUtils``. Legacy PBKDF2-SHA256 rows (100 000 iterations, 16-byte salt,
32-byte digest, upper-case hex) still verify, so existing ``ams_users`` rows
keep working across both backends.
"""

import base64
import hashlib
import hmac
import os
import uuid
from datetime import datetime, timedelta, timezone

import jwt
from argon2.low_level import Type, hash_secret_raw

# Argon2id parameters (RFC 9106): 64 MiB, 3 passes, 2 lanes.
_ARGON2_VERSION = 19
_ARGON2_MEMORY_KIB = 65536
_ARGON2_TIME_COST = 3
_ARGON2_PARALLELISM = 2
_ARGON2_HASH_BYTES = 32
_SALT_BYTES = 16

# Legacy PBKDF2 values, kept so old rows still verify.
_PBKDF2_ITERATIONS = 100_000
_PBKDF2_DIGEST_BYTES = 32

_ALGORITHM_PREFIX = "$argon2id$"


def _b64encode(raw: bytes) -> str:
    return base64.b64encode(raw).decode("ascii").rstrip("=")


def _b64decode(text: str) -> bytes:
    return base64.b64decode(text + "=" * (-len(text) % 4))


def _derive_argon2id(password, salt, memory_kib=_ARGON2_MEMORY_KIB,
                     time_cost=_ARGON2_TIME_COST, parallelism=_ARGON2_PARALLELISM,
                     hash_len=_ARGON2_HASH_BYTES) -> bytes:
    return hash_secret_raw(
        password.encode("utf-8"),
        salt,
        time_cost=time_cost,
        memory_cost=memory_kib,
        parallelism=parallelism,
        hash_len=hash_len,
        type=Type.ID,
    )


def new_salt() -> str:
    return os.urandom(_SALT_BYTES).hex().upper()


def hash_password(password: str, salt_hex: str) -> str:
    salt = bytes.fromhex(salt_hex)
    digest = _derive_argon2id(password, salt)
    parameters = f"m={_ARGON2_MEMORY_KIB},t={_ARGON2_TIME_COST},p={_ARGON2_PARALLELISM}"
    return (
        f"{_ALGORITHM_PREFIX}v={_ARGON2_VERSION}${parameters}"
        f"${_b64encode(salt)}${_b64encode(digest)}"
    )


def _hash_pbkdf2(password: str, salt_hex: str) -> str:
    digest = hashlib.pbkdf2_hmac(
        "sha256",
        password.encode("utf-8"),
        bytes.fromhex(salt_hex),
        _PBKDF2_ITERATIONS,
        dklen=_PBKDF2_DIGEST_BYTES,
    )
    return digest.hex().upper()


def _parse_argon2id(stored_hash):
    """Return (memory_kib, time_cost, parallelism, salt, digest) or None."""
    parts = stored_hash.split("$")
    if len(parts) != 6 or parts[0] != "" or parts[1] != "argon2id" or parts[2] != "v=19":
        return None
    params = {}
    for pair in parts[3].split(","):
        key, _, value = pair.partition("=")
        if not value.isdigit() or int(value) <= 0:
            return None
        params[key] = int(value)
    try:
        salt = _b64decode(parts[4])
        digest = _b64decode(parts[5])
    except ValueError:
        return None
    if "m" not in params or "t" not in params or "p" not in params:
        return None
    if len(salt) < 8 or len(digest) < 4:
        return None
    return params["m"], params["t"], params["p"], salt, digest


def verify_password(password: str, salt_hex: str, stored_hash: str) -> bool:
    if not password or not stored_hash:
        return False

    if stored_hash.startswith(_ALGORITHM_PREFIX):
        parsed = _parse_argon2id(stored_hash)
        if parsed is None:
            return False
        memory_kib, time_cost, parallelism, salt, expected = parsed
        try:
            actual = _derive_argon2id(
                password, salt, memory_kib, time_cost, parallelism, len(expected)
            )
        except (ValueError, TypeError):
            return False
        return hmac.compare_digest(actual, expected)

    # Legacy PBKDF2-SHA256 rows written before Argon2id was introduced.
    try:
        actual = _hash_pbkdf2(password, salt_hex)
    except ValueError:
        return False
    return hmac.compare_digest(actual, stored_hash)


def looks_like_password_hash(value) -> bool:
    """True for a usable Argon2id PHC string or legacy PBKDF2 hex digest."""
    if not value or str(value).startswith("<"):
        return False
    if str(value).startswith(_ALGORITHM_PREFIX):
        return True
    try:
        bytes.fromhex(str(value))
        return True
    except ValueError:
        return False


def create_token(username: str, role: str, name: str, config, token_version: int = 0, jti: str | None = None) -> str:
    """HS256 token with the same claims as AuthController.CreateToken."""
    now = datetime.now(tz=timezone.utc)
    claims = {
        "sub": username,
        "jti": jti or str(uuid.uuid4()),
        "nameidentifier": username,
        "role": role,
        "name": name,
        "token_version": int(token_version),
        "iss": config.JWT_ISSUER,
        "aud": config.JWT_AUDIENCE,
        "iat": now,
        "exp": now + timedelta(minutes=config.JWT_EXPIRY_MINUTES),
        "nbf": now,
    }
    return jwt.encode(claims, config.JWT_KEY, algorithm="HS256")


def validate_token(token: str, config):
    """Returns the claims dict or raises jwt.PyJWTError (401 in views)."""
    return jwt.decode(
        token,
        config.JWT_KEY,
        algorithms=["HS256"],
        issuer=config.JWT_ISSUER,
        audience=config.JWT_AUDIENCE,
        options={"require": ["exp", "sub"]},
    )
