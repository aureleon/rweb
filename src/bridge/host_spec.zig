//! Explicit bridge endpoints. Never reinterpret a URL or a bare name as plain TCP.
const std = @import("std");
const rex = @import("rex");

pub const max_hosts = 16;

pub const Error = error{ BadRexHost, UnsupportedRexEndpoint };
pub const Spec = union(enum) {
    local: []const u8,
    ssh: Ssh,

    pub const Ssh = struct {
        dest: []const u8,
        port: ?[]const u8,
        socket: ?[]const u8,
    };
};

pub fn validName(s: []const u8) bool {
    if (s.len == 0 or s.len > 63 or !std.ascii.isAlphanumeric(s[0])) return false;
    for (s) |c| if (!std.ascii.isAlphanumeric(c) and c != '-' and c != '_' and c != '.') return false;
    return true;
}

// OpenSSH parses both parts of -L a second time as a forwarding specification.
// Allow spaces (Application Support on macOS), but not forwarding delimiters,
// expansion characters, traversal, or an empty path component.
pub fn forwardPath(path: []const u8) bool {
    if (path.len < 2 or path[0] != '/') return false;
    var it = std.mem.splitScalar(u8, path[1..], '/');
    while (it.next()) |part| {
        if (part.len == 0 or std.mem.eql(u8, part, ".") or std.mem.eql(u8, part, "..")) return false;
        for (part) |c| if (!std.ascii.isAlphanumeric(c) and std.mem.indexOfScalar(u8, " ._-", c) == null) return false;
    }
    return true;
}

pub fn parseFor(os: std.Target.Os.Tag, spec: []const u8) Error!Spec {
    if (spec.len == 0 or std.mem.indexOfScalar(u8, spec, 0) != null) return error.BadRexHost;
    if (os == .windows and rex.pipe_win.isValidPipePath(spec)) return .{ .local = spec };
    if (os != .windows and spec[0] == '/') {
        const max: usize = if (os.isDarwin()) 103 else 107;
        if (spec.len > max or spec[spec.len - 1] == '/') return error.BadRexHost;
        return .{ .local = spec };
    }
    if (os == .windows or !std.mem.startsWith(u8, spec, "ssh://")) return error.UnsupportedRexEndpoint;
    const rest = spec[6..];
    const slash = std.mem.indexOfScalar(u8, rest, '/') orelse rest.len;
    const socket = if (slash == rest.len) null else if (std.mem.startsWith(u8, rest[slash..], "//")) rest[slash + 1 ..] else rest[slash..];
    if (socket) |p| if (!forwardPath(p) or p.len > 107) return error.BadRexHost;
    const authority = rest[0..slash];
    const colon = std.mem.indexOfScalar(u8, authority, ':') orelse authority.len;
    const dest = authority[0..colon];
    const at = std.mem.indexOfScalar(u8, dest, '@');
    if (at) |i| if (!validName(dest[0..i])) return error.BadRexHost;
    const host = dest[if (at) |i| i + 1 else 0..];
    if (host.len == 0 or host.len > 253) return error.BadRexHost;
    var labels = std.mem.splitScalar(u8, host, '.');
    while (labels.next()) |label| if (!validName(label)) return error.BadRexHost;
    const port = if (colon < authority.len) authority[colon + 1 ..] else null;
    if (port) |p| _ = try parsePort(p);
    return .{ .ssh = .{ .dest = dest, .port = port, .socket = socket } };
}

fn parsePort(p: []const u8) Error!u16 {
    if (p.len == 0 or p.len > 5) return error.BadRexHost;
    for (p) |c| if (!std.ascii.isDigit(c)) return error.BadRexHost;
    const n = std.fmt.parseInt(u16, p, 10) catch return error.BadRexHost;
    return if (n == 0) error.BadRexHost else n;
}

test "fuzz host endpoints never produce an unauthenticated network transport" {
    try std.testing.fuzz({}, struct {
        fn run(_: void, smith: *std.testing.Smith) anyerror!void {
            var buf: [256]u8 = undefined;
            const value = buf[0..smith.slice(&buf)];
            const ep = parseFor(.linux, value) catch return;
            switch (ep) {
                .ssh => |ssh| {
                    try std.testing.expect(std.mem.startsWith(u8, value, "ssh://"));
                    if (ssh.socket) |s| try std.testing.expect(forwardPath(s));
                },
                .local => |path| try std.testing.expect(path[0] == '/'),
            }
        }
    }.run, .{});
}

test "host endpoints preserve SSH identity, port, and absolute socket" {
    const expect = std.testing.expectEqualStrings;
    const s = (try parseFor(.linux, "ssh://alice@build.example.ts.net:2200/run/user/1234/rex/server.sock")).ssh;
    try expect("alice@build.example.ts.net", s.dest);
    try expect("2200", s.port.?);
    try expect("/run/user/1234/rex/server.sock", s.socket.?);
    const m = (try parseFor(.macos, "ssh://work//Users/alice/Library/Application Support/Rex/server.sock")).ssh;
    try expect("/Users/alice/Library/Application Support/Rex/server.sock", m.socket.?);
    try std.testing.expect(m.port == null);
    try expect("/rex.sock", (try parseFor(.linux, "/rex.sock")).local);
    const pipe = "\\\\.\\pipe\\rex-test";
    try expect(pipe, (try parseFor(.windows, pipe)).local);
    try std.testing.expectError(error.UnsupportedRexEndpoint, parseFor(.windows, "/rex.sock"));
    for ([_][]const u8{ "https://build.example.ts.net", "https://build.example.ts.net:12443", "http://build:7297", "build:7297", "build" }) |v|
        try std.testing.expectError(error.UnsupportedRexEndpoint, parseFor(.linux, v));
    try std.testing.expect((try parseFor(.linux, "ssh://build")).ssh.socket == null);
    for ([_][]const u8{ "ssh://build/", "ssh://-flag", "ssh://x@y@z", "ssh://-alias/x", "ssh://user@@build/x", "ssh://build:0/x", "ssh://build:65536/x", "ssh://build::22/x", "ssh://build/a:b", "ssh://build/a/../b", "ssh://build/a?x", "ssh://build/a%2fb" }) |v|
        try std.testing.expectError(error.BadRexHost, parseFor(.linux, v));
}
