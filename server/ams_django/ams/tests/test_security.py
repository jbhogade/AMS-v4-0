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
        user["must_change_password"] = True
        profile = profile_dict(user, {"theme": "copper", "sidebarPinned": True})
        self.assertEqual(profile["theme"], "copper")
        self.assertTrue(profile["sidebarPinned"])
        self.assertEqual(profile["name"], "alice")
        self.assertTrue(profile["mustChangePassword"])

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
        self.assertFalse(profile["mustChangePassword"])

class PasswordReuseTests(unittest.TestCase):
    SALT = "A1B2C3D4E5F60718293A4B5C6D7E8F90"

    def setUp(self):
        self.hash_a = crypto.hash_password("Passw0rd!", self.SALT)
        self.hash_b = crypto.hash_password("Other#Pass1", self.SALT)
        self.hash_c = crypto.hash_password("Third@Pass2", self.SALT)

    def test_rejects_current_password(self):
        self.assertTrue(passwords.is_reused("Passw0rd!", self.hash_a, self.SALT, []))

    def test_rejects_history_entry(self):
        history = [{"password_hash": self.hash_b, "password_salt": self.SALT}]
        self.assertTrue(passwords.is_reused("Other#Pass1", self.hash_a, self.SALT, history))

    def test_allows_unused_password(self):
        history = [{"password_hash": self.hash_b, "password_salt": self.SALT},
                   {"password_hash": self.hash_c, "password_salt": self.SALT}]
        self.assertFalse(passwords.is_reused("Brand#New3", self.hash_a, self.SALT, history))

    def test_empty_history_still_blocks_current(self):
        self.assertTrue(passwords.is_reused("Passw0rd!", self.hash_a, self.SALT, []))
        self.assertFalse(passwords.is_reused("Brand#New3", self.hash_a, self.SALT, []))

    def test_legacy_pbkdf2_history_entry(self):
        legacy = crypto._hash_pbkdf2("Legacy@123", self.SALT)
        history = [{"password_hash": legacy, "password_salt": self.SALT}]
        self.assertTrue(passwords.is_reused("Legacy@123", self.hash_a, self.SALT, history))
        self.assertFalse(passwords.is_reused("Brand#New3", self.hash_a, self.SALT, history))

    def test_skips_malformed_history_rows(self):
        history = [
            {"password_hash": "not-a-hash", "password_salt": "not-hex"},
            {"password_hash": None, "password_salt": None},
            ("", ""),
            object(),
        ]
        self.assertFalse(passwords.is_reused("Brand#New3", self.hash_a, self.SALT, history))

    def test_reuse_message_constant(self):
        self.assertEqual(
            passwords.REUSE_MESSAGE,
            "New password cannot be the same as one of the last 3 passwords.",
        )


class PasswordChangeGateTests(unittest.TestCase):
    """require_auth blocks every endpoint except me/logout while flagged."""

    def setUp(self):
        import django
        from django.conf import settings as dj_settings
        if not dj_settings.configured:
            dj_settings.configure(
                DEFAULT_CHARSET="utf-8",
                JWT_KEY="test-signing-key",
                JWT_ISSUER="AMS-API",
                JWT_AUDIENCE="AMS-App",
                JWT_EXPIRY_MINUTES=480,
            )
            django.setup()
        from ams import views
        self.views = views
        self.user = {
            "username": "flagged",
            "password_hash": "$argon2id$v=19$m=65536,t=3,p=2$abc$def",
            "password_salt": "ab",
            "role": "Standard User",
            "linked_employee": None,
            "email": None,
            "remarks": None,
            "active": True,
            "display_name": "Flagged User",
            "contact_no": None,
            "address": None,
            "dob": None,
            "gender": None,
            "site": None,
            "token_version": 0,
            "must_change_password": True,
        }
        self.token = crypto.create_token("flagged", "Standard User", "Flagged User", CONFIG)

    def _request(self, path, method="GET", body=b"{}"):
        headers = {"Authorization": "Bearer " + self.token}
        return SimpleNamespace(
            headers=headers, path=path, method=method, body=body,
            META={"REMOTE_ADDR": "127.0.0.1"},
        )

    def _call(self, path, method="GET", body=b"{}"):
        user_row = self.user

        class FakeDb:
            def find_user(self, username):
                return user_row

            def is_session_valid(self, jti):
                return True

        views = self.views
        views.get_db = lambda: FakeDb()

        @views.require_auth
        def endpoint(request):
            return "reached"

        response = endpoint(self._request(path, method, body))
        if response == "reached":
            return "reached"
        return response

    def test_blocks_business_endpoints(self):
        response = self._call("/api/collections", "GET")
        self.assertNotEqual(response, "reached")
        self.assertEqual(response.status_code, 403)
        self.assertIn(b"password_change_required", response.content)

    def test_allows_me_get(self):
        response = self._call("/api/auth/me", "GET")
        self.assertEqual(response, "reached")

    def test_allows_me_put_with_new_password(self):
        response = self._call("/api/auth/me", "PUT", b'{"newPassword":"Xx1!aaaa"}')
        self.assertEqual(response, "reached")

    def test_blocks_me_put_without_new_password(self):
        response = self._call("/api/auth/me", "PUT", b'{"displayName":"X"}')
        self.assertEqual(response.status_code, 403)
        self.assertIn(b"password_change_required", response.content)

    def test_allows_logout(self):
        response = self._call("/api/auth/logout", "POST")
        self.assertEqual(response, "reached")

    def test_blocks_refresh(self):
        response = self._call("/api/auth/refresh", "POST")
        self.assertEqual(response.status_code, 403)

    def test_unflagged_user_passes(self):
        self.user["must_change_password"] = False
        self.assertEqual(self._call("/api/collections", "GET"), "reached")



class IdleTimeoutSettingTests(unittest.TestCase):
    """Admin-only, clamped 5-10 minute idle auto-logout setting."""

    @classmethod
    def setUpClass(cls):
        import django
        from django.conf import settings as dj_settings
        if not dj_settings.configured:
            dj_settings.configure(
                DEFAULT_CHARSET="utf-8",
                JWT_KEY="test-signing-key",
                JWT_ISSUER="AMS-API",
                JWT_AUDIENCE="AMS-App",
                JWT_EXPIRY_MINUTES=480,
            )
            django.setup()
        from ams import views
        cls.views = views

    def test_clamp_range(self):
        clamp = self.views.clamp_idle_timeout_minutes
        self.assertEqual(clamp(5), 5)
        self.assertEqual(clamp(10), 10)
        self.assertEqual(clamp(7), 7)
        self.assertEqual(clamp(1), 5)
        self.assertEqual(clamp(0), 5)
        self.assertEqual(clamp(-3), 5)
        self.assertEqual(clamp(30), 10)
        self.assertEqual(clamp("8"), 8)
        self.assertEqual(clamp("nope"), 10)
        self.assertEqual(clamp(None), 10)

    def _put_portal_prefs(self, role, body):
        import json as _json
        from unittest import mock

        class FakeDb:
            def __init__(self):
                self.saved = None

            def get_collection(self, key):
                return _json.dumps({"portalName": "Asset Manager", "idleTimeoutMinutes": 10})

            def save_collection(self, key, data):
                self.saved = _json.loads(data)

            def find_user(self, username):
                return {
                    "username": username,
                    "role": role,
                    "active": True,
                    "token_version": 0,
                    "must_change_password": False,
                }

            def is_session_valid(self, jti):
                return True

        db = FakeDb()
        from django.conf import settings as dj_settings
        token = crypto.create_token("tester", role, "Tester", dj_settings)
        request = SimpleNamespace(
            headers={"Authorization": "Bearer " + token},
            path="/api/collection/portalPrefs",
            method="PUT",
            body=_json.dumps(body).encode("utf-8"),
            META={"REMOTE_ADDR": "127.0.0.1"},
        )
        views = self.views
        patcher = mock.patch.object(views, "get_db", side_effect=lambda: db)
        patcher.start()
        self.addCleanup(patcher.stop)

        response = views.collection(request, "portalPrefs")
        return response, db

    def test_root_can_set_timeout(self):
        response, db = self._put_portal_prefs("Supreme Root", {"portalName": "AMS", "idleTimeoutMinutes": 7})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(db.saved["idleTimeoutMinutes"], 7)

    def test_root_value_is_clamped(self):
        response, db = self._put_portal_prefs("Super Root", {"portalName": "AMS", "idleTimeoutMinutes": 99})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(db.saved["idleTimeoutMinutes"], 10)
        response, db = self._put_portal_prefs("Super Root", {"portalName": "AMS", "idleTimeoutMinutes": 2})
        self.assertEqual(db.saved["idleTimeoutMinutes"], 5)

    def test_non_root_change_is_ignored(self):
        response, db = self._put_portal_prefs("Admin", {"portalName": "AMS", "idleTimeoutMinutes": 5})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(db.saved["idleTimeoutMinutes"], 10)
        self.assertEqual(db.saved["portalName"], "AMS")

    def test_non_root_save_keeps_existing_timeout(self):
        response, db = self._put_portal_prefs("Standard User", {"portalName": "AMS 2"})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(db.saved["idleTimeoutMinutes"], 10)


class UserSiteTests(unittest.TestCase):
    """User Master Site: required on create, stored on create/update, returned in API."""

    @classmethod
    def setUpClass(cls):
        import django
        from django.conf import settings as dj_settings
        if not dj_settings.configured:
            dj_settings.configure(
                DEFAULT_CHARSET="utf-8",
                JWT_KEY="test-signing-key",
                JWT_ISSUER="AMS-API",
                JWT_AUDIENCE="AMS-App",
                JWT_EXPIRY_MINUTES=480,
            )
            django.setup()
        from ams import views
        cls.views = views

    def _call(self, method, path, role, body=None, username="tester"):
        import json as _json
        from unittest import mock

        class FakeDb:
            def __init__(self):
                self.created = None
                self.updated = None
                self.user = {
                    "username": "bob",
                    "role": "Standard User",
                    "active": True,
                    "token_version": 0,
                    "must_change_password": False,
                    "password_hash": "h",
                    "password_salt": "s",
                    "linked_employee": None,
                    "email": None,
                    "remarks": None,
                    "display_name": "Bob",
                    "contact_no": None,
                    "address": None,
                    "dob": None,
                    "gender": None,
                    "site": "Mumbai HO",
                }

            def find_user(self, name):
                if name == "bob":
                    return dict(self.user)
                if name == username:
                    return {
                        "username": username, "role": role, "active": True,
                        "token_version": 0, "must_change_password": False,
                    }
                return None

            def is_session_valid(self, jti):
                return True

            def create_user(self, **kwargs):
                self.created = kwargs

            def update_user(self, **kwargs):
                self.updated = kwargs

            def password_history(self, name):
                return []

            def revoke_all_sessions(self, name):
                pass

            def log_security_event(self, *args, **kwargs):
                pass

        db = FakeDb()
        from django.conf import settings as dj_settings
        token = crypto.create_token(username, role, "Tester", dj_settings)
        request = SimpleNamespace(
            headers={"Authorization": "Bearer " + token},
            path=path,
            method=method,
            body=_json.dumps(body or {}).encode("utf-8"),
            META={"REMOTE_ADDR": "127.0.0.1"},
        )
        views = self.views
        patcher = mock.patch.object(views, "get_db", side_effect=lambda: db)
        patcher.start()
        self.addCleanup(patcher.stop)
        if method == "GET":
            response = views.users(request)
        elif path == "/api/auth/users":
            response = views.users(request)
        else:
            response = views.user_detail(request, "bob")
        return response, db

    def test_create_requires_site(self):
        import json as _json
        response, db = self._call("POST", "/api/auth/users", "Super Root", {
            "username": "alice", "password": "Strong@123", "role": "Standard User",
            "displayName": "Alice",
        })
        self.assertEqual(response.status_code, 400)
        self.assertIn("Site", _json.loads(response.content)["error"])
        self.assertIsNone(db.created)

    def test_create_stores_site_and_display_name(self):
        response, db = self._call("POST", "/api/auth/users", "Super Root", {
            "username": "alice", "password": "Strong@123", "role": "Standard User",
            "displayName": "Alice", "site": "Pune Plant",
        })
        self.assertEqual(response.status_code, 200)
        self.assertEqual(db.created["site"], "Pune Plant")
        self.assertEqual(db.created["display_name"], "Alice")

    def test_list_returns_site(self):
        import json as _json
        from unittest import mock

        class FakeDb:
            def find_user(self, name):
                return {
                    "username": "tester", "role": "Super Root", "active": True,
                    "token_version": 0, "must_change_password": False,
                }

            def is_session_valid(self, jti):
                return True

            def list_users(self):
                return [{
                    "username": "bob", "role": "Standard User", "display_name": "Bob",
                    "linked_employee": None, "email": None, "site": "Delhi Office",
                    "remarks": None, "active": True,
                }]

        from django.conf import settings as dj_settings
        token = crypto.create_token("tester", "Super Root", "Tester", dj_settings)
        request = SimpleNamespace(
            headers={"Authorization": "Bearer " + token},
            path="/api/auth/users",
            method="GET",
            body=b"",
            META={"REMOTE_ADDR": "127.0.0.1"},
        )
        views = self.views
        patcher = mock.patch.object(views, "get_db", side_effect=lambda: FakeDb())
        patcher.start()
        self.addCleanup(patcher.stop)
        response = views.users(request)
        self.assertEqual(response.status_code, 200)
        rows = _json.loads(response.content)
        self.assertEqual(rows[0]["site"], "Delhi Office")

    def test_update_stores_site(self):
        response, db = self._call("PUT", "/api/auth/users/bob", "Super Root", {
            "site": "Chennai Hub",
        })
        self.assertEqual(response.status_code, 200)
        self.assertEqual(db.updated["site"], "Chennai Hub")

    def test_profile_dict_exposes_site(self):
        profile = self.views.profile_dict({
            "username": "bob", "role": "Standard User", "display_name": "Bob",
            "linked_employee": None, "email": None, "contact_no": None,
            "address": None, "dob": None, "gender": None, "site": "Mumbai HO",
            "remarks": None,
        })
        self.assertEqual(profile["site"], "Mumbai HO")
