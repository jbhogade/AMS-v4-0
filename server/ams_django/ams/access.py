"""Fixed role policy for collection writes.

Mirrors server/AMS.API/Data/AmsAccess.cs. The frontend role checks are
cosmetic; these tiers are the authoritative server-side rule.
"""

FORBIDDEN_MESSAGE = "You do not have permission to modify this data."

VIEWER = 0
STANDARD = 1
ADMIN = 2
SUPER_ROOT = 3
SUPREME_ROOT = 4

_ROLE_RANK = {
    "Viewer (Read-Only)": VIEWER,
    "Standard User": STANDARD,
    "Admin": ADMIN,
    "Super Root": SUPER_ROOT,
    "Supreme Root": SUPREME_ROOT,
}

_BUSINESS_KEYS = frozenset({
    "assets", "employees", "consumables", "spareParts", "accessories", "mobiles",
    "simCards", "vendors", "exitRecords", "consumableLog", "sparePartLog",
    "assignmentEvents", "activityLog", "reportPrefs", "portalPrefs",
})

_MASTER_KEYS = frozenset({
    "assetTypes", "assetMakes", "assetCategories", "sites", "departments",
    "designations", "simOperators", "simPlans", "consumableCategories",
    "consumableUnits", "sparePartCategories", "vendorCategories", "printTerms",
})

_SUPER_ROOT_KEYS = frozenset({"company", "users"})
_SUPREME_ROOT_KEYS = frozenset({"roleAccess", "accessRights"})


def role_rank(role):
    return _ROLE_RANK.get(role, -1)


def required_rank(key):
    if key in _SUPREME_ROOT_KEYS:
        return SUPREME_ROOT
    if key in _SUPER_ROOT_KEYS:
        return SUPER_ROOT
    if key in _MASTER_KEYS:
        return ADMIN
    if key in _BUSINESS_KEYS:
        return STANDARD
    return 10 ** 6  # unknown collection - deny


def can_write(role, key):
    return role_rank(role) >= required_rank(key)
