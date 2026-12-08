using System.IdentityModel.Tokens.Jwt;
using System.Security.Claims;
using System.Text;
using System.Text.Json;
using AMS.API.Data;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.IdentityModel.Tokens;

namespace AMS.API.Controllers;

[ApiController]
[Route("api/auth")]
public class AuthController : ControllerBase
{
    private readonly AmsDb _db;
    private readonly IConfiguration _config;
    private readonly LoginThrottle _throttle;

    /* Verified against when the username does not exist so a missing account
       takes the same time as a wrong password (prevents username enumeration). */
    private static readonly AmsUser DummyUser = CreateDummyUser();

    public AuthController(AmsDb db, IConfiguration config, LoginThrottle throttle)
    {
        _db = db;
        _config = config;
        _throttle = throttle;
    }

    private static AmsUser CreateDummyUser()
    {
        var salt = HashUtils.NewSalt();
        return new AmsUser
        {
            Username = "",
            PasswordSalt = salt,
            PasswordHash = HashUtils.HashPassword(Guid.NewGuid().ToString("N"), salt),
            Active = true,
        };
    }

    private string ClientIp() =>
        HttpContext.Connection.RemoteIpAddress?.ToString() ?? "";

    public record LoginRequest(string Username, string Password);

    [HttpPost("login")]
    [AllowAnonymous]
    public async Task<IActionResult> Login([FromBody] LoginRequest req)
    {
        if (string.IsNullOrWhiteSpace(req.Username) || string.IsNullOrWhiteSpace(req.Password))
            return BadRequest(new { error = "Username and password are required." });

        var username = req.Username.Trim();
        var ip = ClientIp();

        if (_throttle.IsLocked(username, ip, out var retryAfter))
        {
            Response.Headers.RetryAfter = retryAfter.ToString();
            await _db.LogSecurityEventAsync("login_locked", username, null, "Locked out", ip);
            return StatusCode(StatusCodes.Status429TooManyRequests,
                new { error = "Too many failed login attempts. Try again later." });
        }

        var user = await _db.FindUserAsync(username);

        /* Always verify exactly one password: a real row if it exists, otherwise
           a dummy hash, so response timing does not reveal whether the account
           exists. */
        var passwordOk = user is not null
            ? _db.VerifyPassword(user, req.Password)
            : _db.VerifyPassword(DummyUser, req.Password);

        if (user is null || !user.Active || !passwordOk)
        {
            _throttle.RecordFailure(username, ip);
            var reason = user is null ? "unknown user" : (!user.Active ? "inactive" : "bad password");
            await _db.LogSecurityEventAsync("login_failure", username, null, reason, ip);
            return Unauthorized(new { error = "Invalid username or password." });
        }

        _throttle.RecordSuccess(username);
        await _db.LogSecurityEventAsync("login_success", user.Username, user.Username, null, ip);

        var token = CreateToken(user);
        return Ok(new
        {
            token,
            username = user.Username,
            role = user.Role,
            name = user.DisplayName ?? user.LinkedEmployee ?? user.Username,
            displayName = user.DisplayName ?? user.LinkedEmployee ?? user.Username,
            linkedEmployee = user.LinkedEmployee,
            email = user.Email,
            contactNo = user.ContactNo,
            address = user.Address,
            dob = user.Dob,
            gender = user.Gender,
            site = user.Site,
        });
    }

    [HttpPost("logout")]
    [Authorize]
    public async Task<IActionResult> Logout()
    {
        var username = User.FindFirstValue(ClaimTypes.NameIdentifier);
        if (username is null) return Unauthorized();

        await _db.RevokeTokensAsync(username);
        await _db.LogSecurityEventAsync("logout", username, username, null, ClientIp());
        return Ok(new { ok = true });
    }

    /* ---- Profile: GET full account + update display fields / password --------- */

    [HttpGet("me")]
    [Authorize]
    public async Task<IActionResult> Me()
    {
        var username = User.FindFirstValue(ClaimTypes.NameIdentifier);
        if (username is null) return Unauthorized();
        var user = await _db.FindUserAsync(username);
        if (user is null) return Unauthorized();
        return Ok(ToProfile(user));
    }

    public record UpdateProfileRequest(
        string? DisplayName, string? Email, string? ContactNo, string? Address,
        string? Dob, string? Gender, string? CurrentPassword, string? NewPassword);

    [HttpPut("me")]
    [Authorize]
    public async Task<IActionResult> UpdateProfile([FromBody] UpdateProfileRequest req)
    {
        var username = User.FindFirstValue(ClaimTypes.NameIdentifier);
        if (username is null) return Unauthorized();
        var user = await _db.FindUserAsync(username);
        if (user is null) return Unauthorized();

        // Changing the password requires the current password to be verified.
        if (!string.IsNullOrWhiteSpace(req.NewPassword))
        {
            if (string.IsNullOrWhiteSpace(req.CurrentPassword) || !_db.VerifyPassword(user, req.CurrentPassword))
                return BadRequest(new { error = "Current password is incorrect." });
            if (!PasswordPolicy.IsValid(req.NewPassword))
                return BadRequest(new { error = PasswordPolicy.Message });
        }

        await _db.UpdateUserAsync(username, req.NewPassword, null, user.LinkedEmployee,
            string.IsNullOrWhiteSpace(req.Email) ? user.Email : req.Email.Trim(), user.Remarks,
            null, req.DisplayName, req.ContactNo, req.Address, req.Dob, req.Gender);

        var updated = await _db.FindUserAsync(username);
        updated ??= user;

        var profile = ToProfile(updated);
        if (!string.IsNullOrWhiteSpace(req.NewPassword))
        {
            // The password change bumped token_version, invalidating the old
            // token. Re-issue one so this session stays signed in.
            await _db.LogSecurityEventAsync("password_change", username, username, null, ClientIp());
            profile["token"] = CreateToken(updated);
        }
        return Ok(profile);
    }

    /* ---- User management (User Master syncs login accounts to ams_users) ------ */

    public record CreateUserRequest(string Username, string Password, string Role,
        string? LinkedEmployee, string? Email, string? Remarks, bool Active, string? Site);

    [HttpPost("users")]
    [Authorize]
    public async Task<IActionResult> CreateUser([FromBody] CreateUserRequest req)
    {
        var callerRole = User.FindFirstValue(ClaimTypes.Role);
        var username = (req.Username ?? "").Trim();

        // Only a Super Root or above can create login accounts.
        if (callerRole is not ("Super Root" or "Supreme Root"))
            return Forbid();

        // Supreme Root accounts can only be created by a Supreme Root.
        if (req.Role == "Supreme Root" && callerRole != "Supreme Root")
            return Forbid();

        if (!AmsDb.IsValidUserRole(req.Role))
            return BadRequest(new { error = "Role is not a valid AMS role." });

        if (username.Length == 0 || string.IsNullOrWhiteSpace(req.Password))
            return BadRequest(new { error = "Username and password are required." });
        if (!PasswordPolicy.IsValid(req.Password))
            return BadRequest(new { error = PasswordPolicy.Message });
        if (string.IsNullOrWhiteSpace(req.Site))
            return BadRequest(new { error = "Site is required." });

        var existing = await _db.FindUserAsync(username);
        if (existing is not null)
            return Conflict(new { error = $"Username '{username}' already exists." });

        await _db.CreateUserAsync(username, req.Password, req.Role, req.LinkedEmployee,
            req.Email, req.Remarks, req.Active, string.IsNullOrWhiteSpace(req.Site) ? null : req.Site.Trim());
        await _db.LogSecurityEventAsync("user_create", username,
            User.FindFirstValue(ClaimTypes.NameIdentifier), $"role={req.Role}", ClientIp());
        return Ok(new { ok = true, username, role = req.Role });
    }

    public record UpdateUserRequest(string? Password, string? Role, string? LinkedEmployee,
        string? Email, string? Remarks, bool? Active, string? DisplayName, string? ContactNo,
        string? Address, string? Dob, string? Gender, string? Site);

    [HttpPut("users/{username}")]
    [Authorize]
    public async Task<IActionResult> UpdateUser(string username, [FromBody] UpdateUserRequest req)
    {
        var callerRole = User.FindFirstValue(ClaimTypes.Role);
        if (callerRole is not ("Super Root" or "Supreme Root")) return Forbid();

        var user = await _db.FindUserAsync(username);
        if (user is null) return NotFound(new { error = $"User '{username}' not found." });

        // Only a Supreme Root may promote/demote a Supreme Root account, and a
        // Supreme Root account can only be changed by a Supreme Root.
        if ((user.Role == "Supreme Root" || req.Role == "Supreme Root") && callerRole != "Supreme Root")
            return Forbid();

        if (req.Role is not null && !AmsDb.IsValidUserRole(req.Role))
            return BadRequest(new { error = "Role is not a valid AMS role." });

        if (!string.IsNullOrWhiteSpace(req.Password) && !PasswordPolicy.IsValid(req.Password))
            return BadRequest(new { error = PasswordPolicy.Message });

        await _db.UpdateUserAsync(username, req.Password, req.Role, req.LinkedEmployee,
            req.Email, req.Remarks, req.Active, req.DisplayName, req.ContactNo,
            req.Address, req.Dob, req.Gender, req.Site);
        var actor = User.FindFirstValue(ClaimTypes.NameIdentifier);
        await _db.LogSecurityEventAsync("user_update", username, actor, null, ClientIp());
        if (!string.IsNullOrWhiteSpace(req.Password))
            await _db.LogSecurityEventAsync("password_change", username, actor, "admin reset", ClientIp());
        return Ok(new { ok = true, username });
    }

    [HttpDelete("users/{username}")]
    [Authorize]
    public async Task<IActionResult> DeleteUser(string username)
    {
        var callerRole = User.FindFirstValue(ClaimTypes.Role);
        if (callerRole is not ("Super Root" or "Supreme Root")) return Forbid();

        var user = await _db.FindUserAsync(username);
        if (user is null) return NotFound(new { error = $"User '{username}' not found." });

        // Supreme Root accounts can never be deleted; Super Root accounts can
        // only be deleted by a Supreme Root.
        if (user.Role == "Supreme Root") return Forbid();
        if (user.Role == "Super Root" && callerRole != "Supreme Root") return Forbid();

        await _db.DeleteUserAsync(username);
        await _db.LogSecurityEventAsync("user_delete", username,
            User.FindFirstValue(ClaimTypes.NameIdentifier), null, ClientIp());
        return Ok(new { ok = true, username });
    }

    [HttpGet("users")]
    [Authorize]
    public async Task<IActionResult> ListUsers()
    {
        var callerRole = User.FindFirstValue(ClaimTypes.Role);
        if (callerRole is not ("Super Root" or "Supreme Root")) return Forbid();

        var users = await _db.ListUsersAsync();
        return Ok(users.Select(u => new
        {
            username = u.Username,
            role = u.Role,
            displayName = u.DisplayName,
            linkedEmployee = u.LinkedEmployee,
            email = u.Email,
            site = u.Site,
            remarks = u.Remarks,
            active = u.Active,
        }));
    }

    /* ---- Helpers -------------------------------------------------------------- */

    private static Dictionary<string, object?> ToProfile(AmsUser user) => new()
    {
        ["username"] = user.Username,
        ["role"] = user.Role,
        ["name"] = user.DisplayName ?? user.LinkedEmployee ?? user.Username,
        ["displayName"] = user.DisplayName,
        ["linkedEmployee"] = user.LinkedEmployee,
        ["email"] = user.Email,
        ["contactNo"] = user.ContactNo,
        ["address"] = user.Address,
        ["dob"] = user.Dob,
        ["gender"] = user.Gender,
        ["site"] = user.Site,
        ["remarks"] = user.Remarks,
    };

    private string CreateToken(AmsUser user)
    {
        var jwtKey = _config["Jwt:Key"];
        if (string.IsNullOrWhiteSpace(jwtKey)) jwtKey = AmsSecurity.DefaultJwtKey;
        var issuer = _config["Jwt:Issuer"] ?? "AMS-API";
        var audience = _config["Jwt:Audience"] ?? "AMS-App";
        var expiryMinutes = int.TryParse(_config["Jwt:ExpiryMinutes"], out var m) ? m : 480;

        var key = new SymmetricSecurityKey(Encoding.UTF8.GetBytes(jwtKey));
        var creds = new SigningCredentials(key, SecurityAlgorithms.HmacSha256);

        var claims = new List<Claim>
        {
            new Claim(JwtRegisteredClaimNames.Sub, user.Username),
            new Claim(JwtRegisteredClaimNames.Jti, Guid.NewGuid().ToString()),
            new Claim(ClaimTypes.NameIdentifier, user.Username),
            new Claim(ClaimTypes.Role, user.Role),
            new Claim(ClaimTypes.Name, user.DisplayName ?? user.LinkedEmployee ?? user.Username),
            new Claim("token_version", user.TokenVersion.ToString()),
        };

        var token = new JwtSecurityToken(
            issuer: issuer,
            audience: audience,
            claims: claims,
            notBefore: DateTime.UtcNow,
            expires: DateTime.UtcNow.AddMinutes(expiryMinutes),
            signingCredentials: creds);

        return new JwtSecurityTokenHandler().WriteToken(token);
    }
}
