//! Resolve an explicitly selected label from the local Rex server's hosts.list response.
//! Never connect to unselected hosts or treat a saved path as a socket on this machine.
const std = @import("std");
const builtin = @import("builtin");
const host_spec = @import("host_spec.zig");

pub fn endpoint(payload: std.json.Value, label: []const u8) ![]const u8 {
    if (payload != .object) return error.BadHostList;
    const hosts = payload.object.get("hosts") orelse return error.BadHostList;
    if (hosts != .array or hosts.array.items.len > 4096) return error.BadHostList;
    var found: ?std.json.Value = null;
    for (hosts.array.items) |item| {
        if (item != .object) continue;
        const name = item.object.get("label") orelse continue;
        if (name != .string or !std.ascii.eqlIgnoreCase(name.string, label)) continue;
        if (found != null) return error.AmbiguousHost;
        found = item;
    }
    const host = found orelse return error.HostNotFound;
    const targets = host.object.get("endpoints") orelse return error.BadHostList;
    if (targets != .array or targets.array.items.len > 64) return error.BadHostList;
    for (targets.array.items) |target| {
        if (target != .string or !std.mem.startsWith(u8, target.string, "ssh://")) continue;
        const spec = host_spec.parseFor(builtin.os.tag, target.string) catch continue;
        if (spec == .ssh) return target.string;
    }
    return error.NoSupportedEndpoint;
}

test "saved hosts resolve by label and select the first supported SSH endpoint" {
    if (builtin.os.tag == .windows) return error.SkipZigTest;
    const parsed = try std.json.parseFromSlice(std.json.Value, std.testing.allocator,
        \\{"hosts":[{"label":"Ignored","endpoints":["ssh://wrong/tmp/rex.sock"]},{"id":"h:1","label":"Build","endpoints":["https://build.example","/tmp/unrelated.sock","ssh://dev@build:2202/tmp/rex.sock","ssh://fallback/tmp/rex.sock"]}]}
    , .{});
    defer parsed.deinit();
    try std.testing.expectEqualStrings("ssh://dev@build:2202/tmp/rex.sock", try endpoint(parsed.value, "build"));
    try std.testing.expectError(error.HostNotFound, endpoint(parsed.value, "missing"));
}

test "ambiguous labels and unsupported saved endpoints do not fall back" {
    const a = std.testing.allocator;
    const dup = try std.json.parseFromSlice(std.json.Value, a, "{\"hosts\":[{\"label\":\"a\"},{\"label\":\"A\"}]}", .{});
    defer dup.deinit();
    try std.testing.expectError(error.AmbiguousHost, endpoint(dup.value, "a"));
    const tls = try std.json.parseFromSlice(std.json.Value, a, "{\"hosts\":[{\"label\":\"a\",\"endpoints\":[\"https://build.example\"]}]}", .{});
    defer tls.deinit();
    try std.testing.expectError(error.NoSupportedEndpoint, endpoint(tls.value, "a"));
}
