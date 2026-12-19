"""Integration tests against a live SQL Server AMS-v4-0 database.

Skipped automatically when the database is unreachable (e.g. this build
environment). Run with the DB up:  python3 -m unittest ams.tests.test_integration
"""

import json
import os
import unittest

from ams.db import AmsDb, CollectionSaveError

DB = AmsDb(
    "DRIVER={ODBC Driver 18 for SQL Server};"
    f"SERVER={os.environ.get('AMS_DB_SERVER', 'localhost')};"
    f"DATABASE={os.environ.get('AMS_DB_NAME', 'AMS-v4-0')};"
    f"UID={os.environ.get('AMS_DB_USER', 'sa')};"
    f"PWD={os.environ.get('AMS_DB_PASSWORD', '')};"
    "TrustServerCertificate=yes;Connection Timeout=5"
)


def db_available():
    try:
        conn = DB.connect()
        conn.close()
        return True
    except Exception:
        return False


@unittest.skipUnless(db_available(), "AMS-v4-0 SQL Server database not reachable")
class CollectionIntegrationTests(unittest.TestCase):
    def test_save_and_get_round_trip(self):
        payload = '[{"name":"Jio"},{"name":"Airtel"}]'
        DB.save_collection("simOperators", payload)
        stored = DB.get_collection("simOperators")
        self.assertIsNotNone(stored)
        self.assertIn("Jio", stored)
        self.assertIn("Airtel", stored)

    def test_duplicate_key_raises(self):
        payload = '[{"name":"Same"},{"name":"Same"}]'
        with self.assertRaises(CollectionSaveError):
            DB.save_collection("simOperators", payload)

    def test_clear(self):
        DB.save_collection("simOperators", "[]")
        self.assertEqual(DB.get_collection("simOperators"), "[]")

    def test_notifications_round_trip(self):
        DB.save_collection("notifications", "[]")
        payload = json.dumps([
            {"time": "2026-12-19T10:00:00Z", "type": "info",
             "message": "Test notification", "actorUsername": "operator.sys",
             "actorRole": "Supreme Root", "page": "Assets"},
            {"time": "2026-12-19T11:00:00Z", "type": "success",
             "message": "Second notification", "actorUsername": "testadmin",
             "actorRole": "Super Root", "page": "Dashboard"},
        ])
        DB.save_collection("notifications", payload)
        stored = DB.get_collection("notifications")
        self.assertIsNotNone(stored)
        self.assertIn("Test notification", stored)
        self.assertIn("Second notification", stored)
        DB.save_collection("notifications", "[]")


@unittest.skipUnless(db_available(), "AMS-v4-0 SQL Server database not reachable")
class UserIntegrationTests(unittest.TestCase):
    TEST_USER = "django_it_user"

    def setUp(self):
        try:
            DB.delete_user(self.TEST_USER)
        except Exception:
            pass

    def tearDown(self):
        try:
            DB.delete_user(self.TEST_USER)
        except Exception:
            pass

    def test_create_find_update_delete(self):
        DB.create_user(self.TEST_USER, "Password@123", "Super Root", None, "it@ams.local", None, True)
        user = DB.find_user(self.TEST_USER)
        self.assertIsNotNone(user)
        self.assertTrue(DB.verify_password(user, "Password@123"))
        self.assertFalse(DB.verify_password(user, "nope"))

        DB.update_user(self.TEST_USER, None, None, None, "new@ams.local", None, None,
                       "IT User", "12345", None, None, None)
        updated = DB.find_user(self.TEST_USER)
        self.assertEqual(updated["email"], "new@ams.local")
        self.assertEqual(updated["display_name"], "IT User")
        # role / active not overwritten when None (profile save must not
        # truncate "Super Root" / "Supreme Root" / "Standard User" to "S")
        self.assertEqual(updated["role"], "Super Root")
        self.assertTrue(updated["active"])

        DB.update_user(self.TEST_USER, "NewPass@456", None, None, None, None, None,
                       None, None, None, None, None)
        changed = DB.find_user(self.TEST_USER)
        self.assertTrue(DB.verify_password(changed, "NewPass@456"))

        DB.delete_user(self.TEST_USER)
        self.assertIsNone(DB.find_user(self.TEST_USER))

    def test_seeded_supreme_root_exists(self):
        user = DB.find_user("operator.sys")
        self.assertIsNotNone(user)
        self.assertEqual(user["role"], "Supreme Root")
        self.assertTrue(DB.verify_password(user, "Sr#Ops@2026"))

    def test_user_preferences_round_trip(self):
        username = "django_it_prefs"
        DB.create_user(username, "Password@123", "Standard User", None, None, None, True)
        try:
            defaults = DB.get_user_preferences(username)
            self.assertEqual(defaults, {"theme": "obsidian", "sidebarPinned": False})

            saved = DB.save_user_preferences(username, "emerald", True)
            self.assertEqual(saved, {"theme": "emerald", "sidebarPinned": True})
            self.assertEqual(
                DB.get_user_preferences(username),
                {"theme": "emerald", "sidebarPinned": True},
            )

            DB.save_user_preferences(username, "slate", False)
            self.assertEqual(
                DB.get_user_preferences(username),
                {"theme": "slate", "sidebarPinned": False},
            )

            # Invalid stored theme falls back to the default on read.
            DB.save_user_preferences(username, "not-a-theme", False)
            self.assertEqual(DB.get_user_preferences(username)["theme"], "obsidian")
        finally:
            DB.delete_user(username)


if __name__ == "__main__":
    unittest.main()
