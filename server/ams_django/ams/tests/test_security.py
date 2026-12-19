"""Unit tests for the security-hardening modules (no database required)."""

import unittest
from types import SimpleNamespace

from ams import access, crypto, passwords, throttle

CONFIG = SimpleNamespace(
    JWT_KEY="test-signing-key",
    JWT_ISSUER="AMS-API",
    JWT_AUDIENCE="AMS-App",
    JWT_EXPIRY_MINUTES=480,
)


class PasswordPolicyTests(unittest.TestCase):
    def test_accepts_strong_passwords(self):
        for value in ("Passw0rd!", "Sr#Ops@2026", "Admin@#$12345", "Aa1!aaaa"):
            self.assertTrue(passwords.is_valid(value), value)

    def test_rejects_weak_passwords(self):
        for value in (
            "", "Aa1!aaa",              # too short (7)
            "aaaaaaaa!",               # no upper / digit
            "AAAAAAAA!",               # no lower / digit
            "Aaaaaaaa!",               # no digit
            "Aaaaaaa1",                # no symbol
            "Aa1!" + "a" * 200,        # too long
        ):
            self.assertFalse(passwords.is_valid(value), value)


class AccessTierTests(unittest.TestCase):
    def test_business_data_requires_standard(self):
        for key in ("assets", "employees", "simCards", "vendors", "activityLog", "notifications"):
            self.assertTrue(access.can_write("Standard User", key), key)
            self.assertFalse(access.can_write("Viewer (Read-Only)", key), key)
            self.assertTrue(access.can_write("Admin", key), key)

    def test_masters_require_admin(self):
        for key in ("assetTypes", "departments", "simPlans", "printTerms"):
            self.assertFalse(access.can_write("Standard User", key), key)
            self.assertTrue(access.can_write("Admin", key), key)

    def test_company_and_users_require_super_root(self):
        for key in ("company", "users"):
            self.assertFalse(access.can_write("Admin", key), key)
            self.assertTrue(access.can_write("Super Root", key), key)
            self.assertTrue(access.can_write("Supreme Root", key), key)

    def test_role_access_documents_are_supreme_only(self):
        for key in ("roleAccess", "accessRights"):
            self.assertFalse(access.can_write("Super Root", key), key)
            self.assertTrue(access.can_write("Supreme Root", key), key)

    def test_unknown_role_and_key_denied(self):
        self.assertFalse(access.can_write("", "assets"))
        self.assertFalse(access.can_write("Supreme Root", "not-a-collection"))


class ThrottleTests(unittest.TestCase):
    def setUp(self):
        throttle.reset_all()

    def tearDown(self):
        throttle.reset_all()

    def test_locks_after_five_failures(self):
        for _ in range(4):
            throttle.record_failure("alice", None)
        self.assertFalse(throttle.is_locked("alice", None)[0])
        throttle.record_failure("alice", None)
        locked, retry = throttle.is_locked("alice", None)
        self.assertTrue(locked)
        self.assertGreater(retry, 0)

    def test_success_clears_username_counter(self):
        for _ in range(4):
            throttle.record_failure("bob", None)
        throttle.record_success("bob")
        for _ in range(4):
            throttle.record_failure("bob", None)
        self.assertFalse(throttle.is_locked("bob", None)[0])

    def test_ip_lock_independent_of_username(self):
        for _ in range(5):
            throttle.record_failure("user-a", "10.0.0.1")
        self.assertTrue(throttle.is_locked("user-b", "10.0.0.1")[0])


class _FakeResponse(dict):
    """Minimal header mapping; avoids needing configured Django settings."""


class SecurityHeadersTests(unittest.TestCase):
    def test_adds_headers_and_defaults_cache_control(self):
        from ams.middleware import SecurityHeadersMiddleware

        middleware = SecurityHeadersMiddleware(lambda request: _FakeResponse())
        response = middleware(SimpleNamespace())
        self.assertEqual(response["X-Content-Type-Options"], "nosniff")
        self.assertEqual(response["X-Frame-Options"], "SAMEORIGIN")
        self.assertEqual(response["Referrer-Policy"], "no-referrer")
        self.assertEqual(response["Cache-Control"], "no-store")

    def test_preserves_endpoint_cache_control(self):
        from ams.middleware import SecurityHeadersMiddleware

        def view(request):
            response = _FakeResponse()
            response["Cache-Control"] = "private, no-cache"
            return response

        response = SecurityHeadersMiddleware(view)(SimpleNamespace())
        self.assertEqual(response["Cache-Control"], "private, no-cache")


class TokenVersionClaimTests(unittest.TestCase):
    def test_claim_round_trips(self):
        token = crypto.create_token("alice", "Admin", "Alice", CONFIG, token_version=7)
        claims = crypto.validate_token(token, CONFIG)
        self.assertEqual(claims["token_version"], 7)

    def test_defaults_to_zero(self):
        token = crypto.create_token("alice", "Admin", "Alice", CONFIG)
        claims = crypto.validate_token(token, CONFIG)
        self.assertEqual(claims["token_version"], 0)


class TokenJtiTests(unittest.TestCase):
    def test_caller_supplied_jti_is_embedded(self):
        token = crypto.create_token("alice", "Admin", "Alice", CONFIG, jti="fixed-jti-1")
        claims = crypto.validate_token(token, CONFIG)
        self.assertEqual(claims["jti"], "fixed-jti-1")

    def test_jti_defaults_to_unique_value(self):
        a = crypto.validate_token(crypto.create_token("alice", "Admin", "Alice", CONFIG), CONFIG)
        b = crypto.validate_token(crypto.create_token("alice", "Admin", "Alice", CONFIG), CONFIG)
        self.assertTrue(a["jti"])
        self.assertNotEqual(a["jti"], b["jti"])


if __name__ == "__main__":
    unittest.main()


class PreferenceValidationTests(unittest.TestCase):
    def test_valid_themes(self):
        from ams.db import VALID_THEMES
        from ams.views import _validate_theme
        for theme in VALID_THEMES:
            self.assertEqual(_validate_theme(theme), theme)

    def test_rejects_unknown_or_non_string_theme(self):
        from ams.views import _validate_theme
        for value in ("", "neon", "OBSIDIAN", None, 7):
            self.assertIsNone(_validate_theme(value))

    def test_profile_dict_includes_preferences(self):
        from ams.views import profile_dict
        user = {
            "username": "alice",
            "role": "Standard User",
            "display_name": "",
            "linked_employee": "",
            "email": "alice@example.com",
            "contact_no": None,
            "address": None,
            "dob": None,
            "gender": None,
            "site": None,
            "remarks": None,
        }
        profile = profile_dict(user, {"theme": "copper", "sidebarPinned": True})
        self.assertEqual(profile["theme"], "copper")
        self.assertTrue(profile["sidebarPinned"])
        self.assertEqual(profile["name"], "alice")

    def test_profile_dict_defaults_preferences(self):
        from ams.views import profile_dict
        user = {
            "username": "bob",
            "role": "Viewer (Read-Only)",
            "display_name": "Bob",
            "linked_employee": None,
            "email": None,
            "contact_no": None,
            "address": None,
            "dob": None,
            "gender": None,
            "site": None,
            "remarks": None,
        }
        profile = profile_dict(user)
        self.assertEqual(profile["theme"], "obsidian")
        self.assertFalse(profile["sidebarPinned"])
