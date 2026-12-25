"""Unit tests for the Error Log (classification, fallback store, API rules).

No SQL Server needed: db access is replaced with in-memory fakes.
"""

import os
import shutil
import tempfile
import unittest
from types import SimpleNamespace
from unittest import mock

try:
    from django.conf import settings as _dj_settings
    from django.test import RequestFactory

    if not _dj_settings.configured:
        _dj_settings.configure(
            DEFAULT_CHARSET="utf-8",
            SECRET_KEY="test-secret-key",
            JWT_KEY="test-signing-key",
            JWT_ISSUER="AMS-API",
            JWT_AUDIENCE="AMS-App",
            JWT_EXPIRY_MINUTES=480,
            ALLOWED_HOSTS=["testserver"],
            FRONTEND_ROOT="/tmp",
        )
    from ams import errors
    from ams import views
    from ams.middleware import ErrorLogMiddleware
except Exception:  # pragma: no cover - Django missing in a minimal env
    errors = None


class FakeDbError(Exception):
    pass


def _pyodbc_error(sqlstate, message):
    # A stand-in whose repr/args mimic pyodbc.Error(sqlstate, message)
    class FakePyodbcError(Exception):
        pass

    FakePyodbcError.__module__ = "pyodbc"
    ex = FakePyodbcError(sqlstate, message)
    ex.args = (sqlstate, message)
    return ex


@unittest.skipIf(errors is None, "Django is not installed")
class ClassificationTests(unittest.TestCase):
    def test_connection_errors(self):
        for ex in (
            _pyodbc_error("HYT00", "Login timeout expired"),
            _pyodbc_error("08001", "TCP Provider: Error code 0x2749"),
            _pyodbc_error("28000", "Login failed for user 'sa'."),
            _pyodbc_error("", "Unable to connect: network-related error"),
        ):
            self.assertEqual(errors.classify_db_error(ex), "db_connection", ex)

    def test_missing_database(self):
        ex = _pyodbc_error("42000", "Cannot open database \"AMS-TEST\" requested by the login.")
        self.assertEqual(errors.classify_db_error(ex), "db_missing")

    def test_schema_errors(self):
        for ex in (
            _pyodbc_error("42S22", "Invalid column name 'must_change_password'."),
            _pyodbc_error("42S02", "Invalid object name 'dbo.ams_error_log'."),
            _pyodbc_error("", "Invalid column name 'foo'."),
        ):
            self.assertEqual(errors.classify_db_error(ex), "schema", ex)

    def test_data_type_errors(self):
        for ex in (
            _pyodbc_error("22001", "String or binary data would be truncated."),
            _pyodbc_error("", "Conversion failed when converting the nvarchar value."),
            _pyodbc_error("", "Operand type clash: int is incompatible with date"),
        ):
            self.assertEqual(errors.classify_db_error(ex), "data_type", ex)

    def test_constraint_errors(self):
        for ex in (
            _pyodbc_error("23000", "Violation of PRIMARY KEY constraint 'PK_x'."),
            _pyodbc_error("23505", "duplicate key value"),
            _pyodbc_error("", "The INSERT statement conflicted with the FOREIGN KEY constraint"),
        ):
            self.assertEqual(errors.classify_db_error(ex), "db_constraint", ex)

    def test_fallback_category(self):
        ex = _pyodbc_error("HY000", "Something odd happened")
        self.assertEqual(errors.classify_db_error(ex), "db_error")

    def test_summarize_exception(self):
        ex = _pyodbc_error("42S22", "Invalid column name 'foo'.\nSecond line")
        message, detail = errors.summarize_exception(ex)
        self.assertEqual(message, "Invalid column name 'foo'.")
        self.assertIn("SQLSTATE 42S22", detail)
        self.assertIn("FakePyodbcError", detail)

    def test_summarize_truncates(self):
        ex = ValueError("x" * 5000)
        message, detail = errors.summarize_exception(ex)
        self.assertLessEqual(len(message), errors.MAX_MESSAGE)
        self.assertLessEqual(len(detail), errors.MAX_DETAIL)

    def test_make_entry_forces_system_role(self):
        entry = errors.make_entry(
            source="browser", category="client_js", message="boom",
            actor_username="operator.sys",
        )
        self.assertEqual(entry["actorRole"], "System Log")
        self.assertEqual(entry["source"], "browser")
        self.assertEqual(entry["category"], "client_js")

    def test_normalize_category(self):
        self.assertEqual(errors.normalize_category("client_save", is_client=True), "client_save")
        self.assertEqual(errors.normalize_category("evil", is_client=True), "client_other")
        self.assertEqual(errors.normalize_category("schema"), "schema")
        self.assertEqual(errors.normalize_category("client_js"), "db_error")


@unittest.skipIf(errors is None, "Django is not installed")
class FallbackStoreTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_append_and_read_newest_first(self):
        errors.append_fallback(self.tmp, errors.make_entry(message="first", category="db_error"))
        errors.append_fallback(self.tmp, errors.make_entry(message="second", category="schema"))
        rows = errors.read_fallback(self.tmp, 10)
        self.assertEqual([r["message"] for r in rows], ["second", "first"])
        self.assertTrue(all(r["fallback"] for r in rows))
        self.assertTrue(all(r["actorRole"] == "System Log" for r in rows))

    def test_clear_fallback(self):
        errors.append_fallback(self.tmp, errors.make_entry(message="x", category="db_error"))
        errors.clear_fallback(self.tmp)
        self.assertEqual(errors.read_fallback(self.tmp, 10), [])

    def test_legacy_lines_force_system_role(self):
        path = errors.fallback_path(self.tmp)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w", encoding="utf-8") as handle:
            handle.write('{"source":"browser","category":"client_js","message":"old","actorRole":"Supreme Root","actor_username":"x","time":"2026-01-01T00:00:00Z"}\n')
        rows = errors.read_fallback(self.tmp, 10)
        self.assertEqual(rows[0]["actorRole"], "System Log")
        self.assertEqual(rows[0]["actorUsername"], "x")


class _FakeDb:
    def __init__(self):
        self.errors = []
        self.security_events = []
        self.list_raises = False

    def find_user(self, username):
        return {"username": username, "active": True, "token_version": 0,
                "role": "Super Root", "must_change_password": False}

    def is_session_valid(self, jti):
        return True

    def log_error(self, **kwargs):
        self.errors.append(kwargs)
        return True

    def list_errors(self, limit=500):
        if self.list_raises:
            raise RuntimeError("db down")
        rows = []
        for e in self.errors:
            rows.append({
                "time": "2026-12-24T10:00:00+00:00",
                "source": e["source"],
                "level": e["level"],
                "category": e["category"],
                "page": e.get("page"),
                "actorRole": "Super Root",
                "actorUsername": e.get("actor_username"),
                "endpoint": e.get("endpoint"),
                "message": e["message"],
                "detail": e.get("detail"),
                "ip": e.get("ip_address"),
                "fallback": False,
            })
        return list(reversed(rows))[:limit]

    def clear_errors(self):
        self.errors = []
        return True

    def log_security_event(self, *args, **kwargs):
        self.security_events.append(args)


@unittest.skipIf(errors is None, "Django is not installed")
class ErrorApiTests(unittest.TestCase):
    def setUp(self):
        from ams import throttle

        throttle.reset_error_reports()
        self.db = _FakeDb()
        self.tmp = tempfile.mkdtemp()
        self.rf = RequestFactory()
        self.cfg = SimpleNamespace(
            JWT_KEY="test-signing-key", JWT_ISSUER="AMS-API",
            JWT_AUDIENCE="AMS-App", JWT_EXPIRY_MINUTES=480,
            MAX_CONCURRENT_SESSIONS=3, FRONTEND_ROOT=self.tmp,
        )
        self.patchers = [
            mock.patch.object(views, "get_db", side_effect=lambda: self.db),
            mock.patch("django.conf.settings.FRONTEND_ROOT", self.tmp),
            mock.patch.object(views, "settings", self.cfg),
        ]
        for p in self.patchers:
            p.start()

    def tearDown(self):
        for p in self.patchers:
            p.stop()
        shutil.rmtree(self.tmp, ignore_errors=True)

    CONFIG = None

    def _auth(self, role, username="tester"):
        from ams import crypto

        token = crypto.create_token(username, role, username, self.cfg)
        return {"HTTP_AUTHORIZATION": "Bearer " + token}

    def _user(self, role, username="tester", must_change=False):
        return {
            "username": username, "role": role, "display_name": username,
            "linked_employee": None, "email": None, "contact_no": None,
            "address": None, "dob": None, "gender": None, "site": None,
            "remarks": None, "active": True, "token_version": 0,
            "must_change_password": must_change,
        }

    def _post(self, body, **extra):
        import json as _json

        req = self.rf.post(
            "/api/errors", data=_json.dumps(body),
            content_type="application/json", **extra
        )
        return views.errors(req)

    def _get(self, role, path="/api/errors"):
        user = self._user(role)
        with mock.patch.object(views, "get_db", return_value=self.db):
            req = self.rf.get(path, **self._auth(role))
            req.META["HTTP_AUTHORIZATION"] = self._auth(role)["HTTP_AUTHORIZATION"]
            req.username = user["username"]
            req.role = role
            req.user = user
            req.claims = {}
            return views.errors(req)

    def _delete(self, role):
        user = self._user(role)
        req = self.rf.delete("/api/errors", **self._auth(role))
        req.username = user["username"]
        req.role = role
        req.user = user
        req.claims = {}
        return views.errors(req)

    def test_post_browser_error_forces_system_role_and_source(self):
        resp = self._post({
            "category": "client_js", "message": "boom",
            "source": "server", "actorRole": "Supreme Root",
            "detail": "stack", "page": "/pages/assets.html",
            "endpoint": "assets.js:10",
        })
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(len(self.db.errors), 1)
        saved = self.db.errors[0]
        self.assertEqual(saved["source"], "browser")
        self.assertEqual(saved["category"], "client_js")
        self.assertEqual(saved["message"], "boom")

    def test_post_normalizes_unknown_category(self):
        self._post({"category": "nonsense", "message": "bad"})
        self.assertEqual(self.db.errors[0]["category"], "client_other")

    def test_post_truncates_long_fields(self):
        self._post({"category": "client_js", "message": "m" * 5000, "detail": "d" * 5000,
                    "page": "p" * 500, "endpoint": "e" * 500})
        saved = self.db.errors[0]
        self.assertLessEqual(len(saved["message"]), errors.MAX_MESSAGE)
        self.assertLessEqual(len(saved["detail"]), errors.MAX_DETAIL)
        self.assertLessEqual(len(saved["page"]), errors.MAX_PAGE)
        self.assertLessEqual(len(saved["endpoint"]), errors.MAX_ENDPOINT)

    def test_post_rejects_oversized_body(self):
        resp = self._post({"category": "client_js", "message": "x", "detail": "y" * 20000})
        self.assertEqual(resp.status_code, 413)

    def test_post_rate_limit(self):
        for i in range(30):
            resp = self._post({"category": "client_js", "message": "e%d" % i})
            self.assertEqual(resp.status_code, 200)
        resp = self._post({"category": "client_js", "message": "one too many"})
        self.assertEqual(resp.status_code, 429)
        self.assertEqual(len(self.db.errors), 30)

    def test_post_stores_actor_username_from_token(self):
        from ams import crypto

        token = crypto.create_token("operator.sys", "Supreme Root", "Op", self.cfg)
        self._post({"category": "client_js", "message": "x"}, HTTP_AUTHORIZATION="Bearer " + token)
        self.assertEqual(self.db.errors[0]["actor_username"], "operator.sys")

    def test_get_requires_root_roles(self):
        for role in ("Standard User", "Viewer (Read-Only)", "Admin"):
            resp = self._get(role)
            self.assertEqual(resp.status_code, 403, role)
        for role in ("Super Root", "Supreme Root"):
            resp = self._get(role)
            self.assertEqual(resp.status_code, 200, role)

    def test_get_forces_actor_role_system_log(self):
        self.db.log_error(source="server", level="error", category="schema", message="bad column")
        resp = self._get("Super Root")
        payload = resp.json() if hasattr(resp, "json") else None
        import json as _json

        payload = _json.loads(resp.content)
        self.assertEqual(payload["errors"][0]["actorRole"], "System Log")

    def test_get_merges_fallback(self):
        errors.append_fallback(self.tmp, errors.make_entry(source="server", category="db_connection", message="offline"))
        import json as _json

        resp = self._get("Super Root")
        payload = _json.loads(resp.content)
        messages = [e["message"] for e in payload["errors"]]
        self.assertIn("offline", messages)
        self.assertTrue(all(e["actorRole"] == "System Log" for e in payload["errors"]))

    def test_get_reports_db_unavailable_with_fallback(self):
        self.db.list_raises = True
        errors.append_fallback(self.tmp, errors.make_entry(source="server", category="db_connection", message="down"))
        import json as _json

        with mock.patch.object(views, "_record_db_error", return_value=None):
            resp = self._get("Super Root")
        payload = _json.loads(resp.content)
        self.assertTrue(payload.get("dbUnavailable"))
        self.assertEqual(payload["errors"][0]["message"], "down")

    def test_delete_supreme_only(self):
        self.db.log_error(source="server", level="error", category="schema", message="x")
        resp = self._delete("Super Root")
        self.assertEqual(resp.status_code, 403)
        self.assertEqual(len(self.db.errors), 1)
        resp = self._delete("Supreme Root")
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(len(self.db.errors), 0)
        self.assertTrue(any(a[0] == "error_log_clear" for a in self.db.security_events))

    def test_db_error_records_system_log_row(self):
        req = self.rf.get("/api/collection/assets")
        req.user = self._user("Super Root")
        ex = _pyodbc_error("42S22", "Invalid column name 'foo'.")
        resp = views._db_error(ex, req)
        self.assertEqual(resp.status_code, 503)
        self.assertEqual(len(self.db.errors), 1)
        saved = self.db.errors[0]
        self.assertEqual(saved["category"], "schema")
        self.assertEqual(saved["source"], "server")

    def test_log_error_db_failure_writes_fallback(self):
        from ams.db import AmsDb

        db = AmsDb("DRIVER={none}")
        with mock.patch("pyodbc.connect", side_effect=RuntimeError("offline")):
            ok = db.log_error(source="server", level="error", category="db_connection", message="offline")
        self.assertFalse(ok)
        rows = errors.read_fallback(self.tmp, 10)
        self.assertEqual(rows[0]["message"], "offline")
        self.assertEqual(rows[0]["actorRole"], "System Log")


@unittest.skipIf(errors is None, "Django is not installed")
class MiddlewareTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_uncaught_exception_is_recorded_then_reraised(self):
        rf = RequestFactory()

        def boom(request):
            raise RuntimeError("kaboom")

        mw = ErrorLogMiddleware(boom)
        with mock.patch.object(views, "get_db", side_effect=RuntimeError("db down")), \
             mock.patch("django.conf.settings.FRONTEND_ROOT", self.tmp):
            with self.assertRaises(RuntimeError):
                mw(rf.get("/api/collection/assets"))
        rows = errors.read_fallback(self.tmp, 10)
        self.assertEqual(rows[0]["category"], "unexpected")
        self.assertIn("kaboom", rows[0]["message"])

    def test_api_5xx_is_recorded(self):
        from django.http import HttpResponse
        rf = RequestFactory()

        def fail_view(request):
            return HttpResponse("oops", status=500)

        mw = ErrorLogMiddleware(fail_view)
        with mock.patch.object(views, "get_db", side_effect=RuntimeError("db down")), \
             mock.patch("django.conf.settings.FRONTEND_ROOT", self.tmp):
            mw(rf.get("/api/collection/assets"))
        rows = errors.read_fallback(self.tmp, 10)
        self.assertEqual(rows[0]["category"], "api_error")
        self.assertEqual(rows[0]["level"], "error")

    def test_api_errors_path_is_skipped(self):
        from django.http import HttpResponse
        rf = RequestFactory()

        def fail_view(request):
            return HttpResponse("oops", status=500)

        mw = ErrorLogMiddleware(fail_view)
        with mock.patch.object(views, "get_db", side_effect=RuntimeError("db down")), \
             mock.patch("django.conf.settings.FRONTEND_ROOT", self.tmp):
            mw(rf.get("/api/errors"))
        self.assertEqual(errors.read_fallback(self.tmp, 10), [])

    def test_401_and_password_gate_are_skipped(self):
        from django.http import HttpResponse
        rf = RequestFactory()

        def unauth(request):
            return HttpResponse("no", status=401)

        def pw_gate(request):
            return HttpResponse('{"code":"password_change_required"}', status=403, content_type="application/json")

        with mock.patch.object(views, "get_db", side_effect=RuntimeError("db down")), \
             mock.patch("django.conf.settings.FRONTEND_ROOT", self.tmp):
            ErrorLogMiddleware(unauth)(rf.get("/api/collection/assets"))
            ErrorLogMiddleware(pw_gate)(rf.get("/api/collection/assets"))
        self.assertEqual(errors.read_fallback(self.tmp, 10), [])


if __name__ == "__main__":
    unittest.main()
