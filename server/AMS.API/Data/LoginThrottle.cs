using System.Collections.Concurrent;

namespace AMS.API.Data;

/// <summary>
/// In-memory login throttle: after <see cref="MaxFailures"/> failures inside
/// <see cref="Window"/> the username (and the client IP) is locked for
/// <see cref="LockDuration"/>. Single-instance app, so no shared store is
/// needed. Mirrors ams/throttle.py.
/// </summary>
public sealed class LoginThrottle
{
    public const int MaxFailures = 5;
    public static readonly TimeSpan Window = TimeSpan.FromMinutes(15);
    public static readonly TimeSpan LockDuration = TimeSpan.FromMinutes(15);
    private const int MaxTrackedKeys = 10_000;

    private sealed class Entry
    {
        public readonly object Gate = new();
        public readonly Queue<DateTime> Failures = new();
        public DateTime LockedUntil;
    }

    private readonly ConcurrentDictionary<string, Entry> _entries = new(StringComparer.Ordinal);

    /// <summary>True when either the username or the IP is currently locked.</summary>
    public bool IsLocked(string username, string? ip, out int retryAfterSeconds)
    {
        retryAfterSeconds = 0;
        var now = DateTime.UtcNow;
        var until = DateTime.MinValue;
        var locked = CheckKey("u:" + Normalize(username), now, ref until);
        if (!string.IsNullOrEmpty(ip))
            locked |= CheckKey("ip:" + ip, now, ref until);

        if (locked)
        {
            var seconds = (int)Math.Ceiling((until - now).TotalSeconds);
            retryAfterSeconds = Math.Max(1, seconds);
        }
        return locked;
    }

    public void RecordFailure(string username, string? ip)
    {
        var now = DateTime.UtcNow;
        RecordKey("u:" + Normalize(username), now);
        if (!string.IsNullOrEmpty(ip)) RecordKey("ip:" + ip, now);
    }

    public void RecordSuccess(string username) =>
        _entries.TryRemove("u:" + Normalize(username), out _);

    private bool CheckKey(string key, DateTime now, ref DateTime until)
    {
        if (!_entries.TryGetValue(key, out var entry)) return false;
        lock (entry.Gate)
        {
            Prune(entry, now);
            if (entry.LockedUntil > now)
            {
                if (entry.LockedUntil > until) until = entry.LockedUntil;
                return true;
            }
            return false;
        }
    }

    private void RecordKey(string key, DateTime now)
    {
        TrimIfNeeded();
        var entry = _entries.GetOrAdd(key, _ => new Entry());
        lock (entry.Gate)
        {
            if (entry.LockedUntil > now) return; // already locked
            Prune(entry, now);
            entry.Failures.Enqueue(now);
            if (entry.Failures.Count >= MaxFailures)
            {
                entry.LockedUntil = now + LockDuration;
                entry.Failures.Clear();
            }
        }
    }

    private static void Prune(Entry entry, DateTime now)
    {
        var cutoff = now - Window;
        while (entry.Failures.Count > 0 && entry.Failures.Peek() < cutoff)
            entry.Failures.Dequeue();
        if (entry.LockedUntil <= now) entry.LockedUntil = DateTime.MinValue;
    }

    private static string Normalize(string username) =>
        (username ?? "").Trim().ToLowerInvariant();

    private void TrimIfNeeded()
    {
        if (_entries.Count < MaxTrackedKeys) return;
        var now = DateTime.UtcNow;
        foreach (var pair in _entries)
        {
            bool remove;
            lock (pair.Value.Gate)
            {
                Prune(pair.Value, now);
                remove = pair.Value.Failures.Count == 0 && pair.Value.LockedUntil <= now;
            }
            if (remove) _entries.TryRemove(pair.Key, out _);
        }
    }
}
