"""Unit tests for crypto.py - Argon2id parity with .NET HashUtils, the legacy
PBKDF2 fallback, and JWT."""

import base64
import hashlib
import re
import unittest
from types import SimpleNamespace

import jwt

from ams import crypto

CONFIG = SimpleNamespace(
    JWT_KEY="test-signing-key",
    JWT_ISSUER="AMS-API",
    JWT_AUDIENCE="AMS-App",
    JWT_EXPIRY_MINUTES=480,
)

SALT = "A1B2C3D4E5F60718293A4B5C6D7E8F90"

# Generated once with the shared parameters and kept fixed so the PHC format
# stays byte-compatible with the .NET HashUtils (server/AMS.API/Data/AmsDb.cs).
ARGON2_VECTOR = (
    "$argon2id$v=19$m=65536,t=3,p=2$obLD1OX2BxgpOktcbX6PkA"
    "$8mbnb4yBWmCIzF9grRJMEFOlZYJufxcl9HLMCInNHbk"
)


def _b64decode(text):
    return base64.b64decode(text + "=" * (-len(text) % 4))


class Argon2idTests(unittest.TestCase):
    def test_salt_format(self):
        salt = crypto.new_salt()
        self.assertRegex(salt, re.compile(r"^[0-9A-F]{32}$"))

    def test_hash_format(self):
        digest = crypto.hash_password("Test@123", SALT)
        self.assertLessEqual(len(digest), 256)
        parts = digest.split("$")
        self.assertEqual(parts[0], "")
        self.assertEqual(parts[1], "argon2id")
        self.assertEqual(parts[2], "v=19")
        self.assertEqual(parts[3], "m=65536,t=3,p=2")
        self.assertEqual(_b64decode(parts[4]), bytes.fromhex(SALT))
        self.assertEqual(len(_b64decode(parts[5])), 32)

    def test_reproducible(self):
        h1 = crypto.hash_password("Test@123", SALT)
        h2 = crypto.hash_password("Test@123", SALT)
        self.assertEqual(h1, h2)

    def test_matches_fixed_vector(self):
        self.assertEqual(crypto.hash_password("Test@123", SALT), ARGON2_VECTOR)

    def test_verify_accepts_correct_rejects_wrong(self):
        digest = crypto.hash_password("Passw0rd!", SALT)
        self.assertTrue(crypto.verify_password("Passw0rd!", SALT, digest))
        self.assertFalse(crypto.verify_password("wrong", SALT, digest))
        self.assertFalse(crypto.verify_password("", SALT, digest))

    def test_verify_rejects_tampered_hash(self):
        digest = crypto.hash_password("Passw0rd!", SALT)
        tampered = digest[:-2] + ("AA" if digest[-2:] != "AA" else "BB")
        self.assertFalse(crypto.verify_password("Passw0rd!", SALT, tampered))

    def test_verify_rejects_malformed_phc(self):
        for bad in (
            "$argon2id$v=19$m=65536,t=3",
            "$argon2id$v=18$m=65536,t=3,p=2$abc$def",
            "$argon2id$v=19$m=0,t=3,p=2$abc$def",
            "$argon2id$v=19$m=65536,t=3,p=2$abc$",
        ):
            self.assertFalse(crypto.verify_password("x", SALT, bad), bad)


class LegacyPbkdf2Tests(unittest.TestCase):
    def test_legacy_row_still_verifies(self):
        legacy = hashlib.pbkdf2_hmac(
            "sha256", b"Test@123", bytes.fromhex(SALT), 100_000, dklen=32
        ).hex().upper()
        self.assertRegex(legacy, re.compile(r"^[0-9A-F]{64}$"))
        self.assertTrue(crypto.verify_password("Test@123", SALT, legacy))
        self.assertFalse(crypto.verify_password("wrong", SALT, legacy))
        self.assertFalse(crypto.verify_password("", SALT, legacy))

    def test_legacy_verify_tolerates_placeholder_salt(self):
        self.assertFalse(crypto.verify_password("x", "<salt-set-by-api>", "ABCD"))


class LooksLikePasswordHashTests(unittest.TestCase):
    def test_recognises_argon2_and_hex(self):
        self.assertTrue(crypto.looks_like_password_hash(ARGON2_VECTOR))
        self.assertTrue(crypto.looks_like_password_hash("A" * 64))

    def test_rejects_placeholders_and_empty(self):
        self.assertFalse(crypto.looks_like_password_hash("<hash-set-by-api>"))
        self.assertFalse(crypto.looks_like_password_hash(""))
        self.assertFalse(crypto.looks_like_password_hash(None))


class JwtTests(unittest.TestCase):
    def test_round_trip(self):
        token = crypto.create_token("operator.sys", "Supreme Root", "Operator", CONFIG)
        claims = crypto.validate_token(token, CONFIG)
        self.assertEqual(claims["nameidentifier"], "operator.sys")
        self.assertEqual(claims["role"], "Supreme Root")
        self.assertEqual(claims["name"], "Operator")
        self.assertEqual(claims["sub"], "operator.sys")
        self.assertEqual(claims["iss"], "AMS-API")
        self.assertEqual(claims["aud"], "AMS-App")

    def test_rejects_wrong_key(self):
        token = crypto.create_token("operator.sys", "Supreme Root", "Operator", CONFIG)
        bad = SimpleNamespace(**{**CONFIG.__dict__, "JWT_KEY": "other"})
        with self.assertRaises(jwt.PyJWTError):
            crypto.validate_token(token, bad)

    def test_rejects_garbage(self):
        with self.assertRaises(jwt.PyJWTError):
            crypto.validate_token("not-a-token", CONFIG)


if __name__ == "__main__":
    unittest.main()
