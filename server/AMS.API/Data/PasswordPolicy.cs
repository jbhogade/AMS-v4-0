namespace AMS.API.Data;

/// <summary>
/// Server-side password strength rule. Mirrors ams/passwords.py in the Django
/// backend so both return the same message and accept the same passwords.
/// </summary>
public static class PasswordPolicy
{
    public const int MinLength = 8;
    public const int MaxLength = 128;

    public const string Message =
        "Password must be 8-128 characters and include an uppercase letter, " +
        "a lowercase letter, a digit and a symbol.";

    public static bool IsValid(string? password)
    {
        if (string.IsNullOrEmpty(password)) return false;
        if (password.Length < MinLength || password.Length > MaxLength) return false;

        var lower = false;
        var upper = false;
        var digit = false;
        var symbol = false;
        foreach (var c in password)
        {
            if (char.IsLower(c)) lower = true;
            else if (char.IsUpper(c)) upper = true;
            else if (char.IsDigit(c)) digit = true;
            else symbol = true;
        }
        return lower && upper && digit && symbol;
    }
}
