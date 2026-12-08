namespace AMS.API.Data;

/// <summary>
/// Fixed role policy for collection writes. The frontend role checks are
/// cosmetic; these tiers are the authoritative server-side rule. Both backends
/// (this API and the Django twin) must keep the same mapping.
/// </summary>
public static class AmsAccess
{
    public const string ForbiddenMessage = "You do not have permission to modify this data.";

    public const int Viewer = 0;
    public const int Standard = 1;
    public const int Admin = 2;
    public const int SuperRoot = 3;
    public const int SupremeRoot = 4;

    // Business data written by the day-to-day operational roles.
    private static readonly HashSet<string> BusinessKeys = new(StringComparer.OrdinalIgnoreCase)
    {
        "assets", "employees", "consumables", "spareParts", "accessories", "mobiles",
        "simCards", "vendors", "exitRecords", "consumableLog", "sparePartLog",
        "assignmentEvents", "activityLog", "reportPrefs", "portalPrefs",
    };

    // Lookup masters created/edited by administrators only.
    private static readonly HashSet<string> MasterKeys = new(StringComparer.OrdinalIgnoreCase)
    {
        "assetTypes", "assetMakes", "assetCategories", "sites", "departments",
        "designations", "simOperators", "simPlans", "consumableCategories",
        "consumableUnits", "sparePartCategories", "vendorCategories", "printTerms",
    };

    // Company document and the user directory: Super Root and Supreme Root.
    private static readonly HashSet<string> SuperRootKeys = new(StringComparer.OrdinalIgnoreCase)
    {
        "company", "users",
    };

    // Access-control documents: Supreme Root only.
    private static readonly HashSet<string> SupremeRootKeys = new(StringComparer.OrdinalIgnoreCase)
    {
        "roleAccess", "accessRights",
    };

    public static int RoleRank(string? role) => role switch
    {
        "Viewer (Read-Only)" => Viewer,
        "Standard User" => Standard,
        "Admin" => Admin,
        "Super Root" => SuperRoot,
        "Supreme Root" => SupremeRoot,
        _ => -1,
    };

    public static int RequiredRank(string key)
    {
        if (SupremeRootKeys.Contains(key)) return SupremeRoot;
        if (SuperRootKeys.Contains(key)) return SuperRoot;
        if (MasterKeys.Contains(key)) return Admin;
        if (BusinessKeys.Contains(key)) return Standard;
        return int.MaxValue; // unknown collection - deny
    }

    public static bool CanWrite(string? role, string key) =>
        RoleRank(role) >= RequiredRank(key);
}
