//! Each host has one authenticated connector for control, data, and file streams.
const std = @import("std");
const builtin = @import("builtin");
const sys = @import("sys.zig");
const rex = @import("rex");
const spec_mod = @import("host_spec.zig");
const xfer = @import("xfer.zig");
const proc = @import("proc.zig");
const Io = std.Io;
const Allocator = std.mem.Allocator;
pub const Spec = spec_mod.Spec;

pub fn parse(spec: []const u8) spec_mod.Error!Spec {
    return spec_mod.parseFor(builtin.os.tag, spec);
}

pub const Host = struct {
    // The hub moves Host values. Connectors stored by Control must not point
    // into the old array, a stack local, or another host's slot.
    state: *State,

    const State = struct {
        gpa: Allocator,
        io: Io,
        spec: Spec,
        strings: std.heap.ArenaAllocator,
        mu: Io.Mutex = .init,
        tunnel: ?Tunnel = null,
        retired: std.atomic.Value(bool) = .init(false),
        // A reconnect carries this host's Rex token. Do not discover a new
        // socket after selecting one for the lifetime of this connector.
        remote_socket: ?[]u8 = null,
    };

    pub fn open(gpa: Allocator, io: Io, name: []const u8, spec: Spec) !Host {
        if (!spec_mod.validName(name)) return error.BadRexHost;
        const state = try gpa.create(State);
        errdefer gpa.destroy(state);
        state.* = .{ .gpa = gpa, .io = io, .spec = undefined, .strings = .init(gpa) };
        errdefer state.strings.deinit();
        // A resolved alias can come from a temporary Rex reply. Keep the
        // actual destination immutable through data dials and reconnects.
        const a = state.strings.allocator();
        state.spec = switch (spec) {
            .local => |path| .{ .local = try a.dupe(u8, path) },
            .ssh => |ssh| .{ .ssh = .{
                .dest = try a.dupe(u8, ssh.dest),
                .port = if (ssh.port) |p| try a.dupe(u8, p) else null,
                .socket = if (ssh.socket) |p| try a.dupe(u8, p) else null,
            } },
        };
        return .{ .state = state };
    }

    pub fn connector(self: *Host) ?rex.ws.Connector {
        return .{ .context = self.state, .dial = dial };
    }

    /// Stop the SSH transport while callers still hold leases on the connector.
    pub fn retire(self: *Host) void {
        const s = self.state;
        s.retired.store(true, .release);
        s.mu.lockUncancelable(s.io);
        defer s.mu.unlock(s.io);
        if (comptime builtin.os.tag != .windows) if (s.tunnel) |*t| {
            t.stop(s);
            s.tunnel = null;
        };
    }

    pub fn deinit(self: *Host) void {
        const s = self.state;
        if (comptime builtin.os.tag != .windows) if (s.tunnel) |*t| t.stop(s);
        if (s.remote_socket) |p| s.gpa.free(p);
        s.strings.deinit();
        s.gpa.destroy(s);
    }

    fn dial(ctx: *anyopaque, io: Io) !rex.ws.Stream {
        return dialWith(@ptrCast(@alignCast(ctx)), io, rex.ws.connect, Tunnel.start);
    }

    fn dialWith(s: *State, io: Io, comptime connectLocal: anytype, comptime startTunnel: anytype) !rex.ws.Stream {
        if (s.retired.load(.acquire)) return error.HostRemoved;
        switch (s.spec) {
            .local => |path| return connectLocal(s.gpa, io, path, null),
            .ssh => |ssh| {
                if (comptime builtin.os.tag == .windows) return error.UnsupportedRexEndpoint;
                try s.mu.lock(io);
                defer s.mu.unlock(io);
                if (s.retired.load(.acquire)) return error.HostRemoved;
                if (s.tunnel) |*t| {
                    if (try t.alive()) {
                        if (rex.ws.connectUnix(io, t.path)) |stream| {
                            return rex.ws.Stream.fromNet(stream);
                        } else |_| {}
                    }
                    t.stop(s);
                    s.tunnel = null;
                }
                var tunnel = try startTunnel(s, ssh);
                errdefer tunnel.stop(s);
                // Dial the socket rather than trusting its mere existence.
                const deadline = Io.Clock.awake.now(io).toMilliseconds() + 10_000;
                while (Io.Clock.awake.now(io).toMilliseconds() < deadline) {
                    if (s.retired.load(.acquire)) return error.HostRemoved;
                    if (!try tunnel.alive()) return error.SshExited;
                    const stream = rex.ws.connectUnix(io, tunnel.path) catch |e| switch (e) {
                        error.FileNotFound, error.ConnectionRefused => {
                            try io.sleep(.fromMilliseconds(50), .awake);
                            continue;
                        },
                        else => return e,
                    };
                    s.tunnel = tunnel;
                    return rex.ws.Stream.fromNet(stream);
                }
                return error.SshTimeout;
            },
        }
    }
};

// OpenSSH verifies the server key, chooses keys for this destination, and
// uses the same destination and port for discovery and forwarding.
const ssh_args = [_][]const u8{
    "/usr/bin/ssh", "-o",                       "RemoteCommand=none", "-T",                        "-a", "-x",
    "-o",           "BatchMode=yes",            "-o",                 "StrictHostKeyChecking=yes", "-o", "UpdateHostKeys=no",
    "-o",           "ControlPath=none",         "-o",                 "ControlMaster=no",          "-o", "ForkAfterAuthentication=no",
    "-o",           "PermitLocalCommand=no",    "-o",                 "ExitOnForwardFailure=yes",  "-o", "StreamLocalBindUnlink=no",
    "-o",           "StreamLocalBindMask=0177", "-o",                 "ConnectTimeout=10",         "-o", "ServerAliveInterval=15",
    "-o",           "ServerAliveCountMax=3",
};

const Action = union(enum) { discover, forward: []const u8 };
const Args = [ssh_args.len + 7][]const u8;

fn sshArgs(out: *Args, ssh: Spec.Ssh, action: Action) []const []const u8 {
    @memcpy(out[0..ssh_args.len], &ssh_args);
    var n: usize = ssh_args.len;
    if (ssh.port) |p| {
        out[n..][0..2].* = .{ "-p", p };
        n += 2;
    }
    out[n..][0..5].* = switch (action) {
        .forward => |f| .{ "-N", "-L", f, "--", ssh.dest },
        .discover => .{ "-o", "ClearAllForwardings=yes", "--", ssh.dest, discover_command },
    };
    return out[0 .. n + 5];
}

// One constant command, including the single quotes for the remote login shell.
// Discovery accepts only the SSH user's socket under non-writable ancestors.
// Explicit paths can select other servers (e.g. a shared Rex socket).
const discover_command =
    \\exec /bin/sh -c '
    \\PATH=/usr/bin:/bin; export PATH
    \\me=$(id -u) || exit 1
    \\os=$(uname -s) || exit 1
    \\info() { case "$os" in Darwin) stat -f "%u:%Lp" "$1";; Linux) stat -c "%u:%a" "$1";; *) return 1;; esac; }
    \\candidate() {
    \\  p=$1; case "$p" in /*) ;; *) return 1;; esac
    \\  [ -S "$p" ] && [ ! -L "$p" ] || return 1
    \\  data=$(info "$p") || return 1; [ "${data%%:*}" = "$me" ] || return 1
    \\  d=${p%/*}; while [ -n "$d" ]; do
    \\    [ -d "$d" ] && [ ! -L "$d" ] || return 1
    \\    data=$(info "$d") || return 1
    \\    case "${data%%:*}" in "$me"|0) ;; *) return 1;; esac
    \\    case "${data#*:}" in *[2367]?|*[2367]) return 1;; esac
    \\    d=${d%/*}
    \\  done
    \\  printf "%s\n" "$p"
    \\}
    \\if [ "$os" = Darwin ] && [ -n "$HOME" ]; then candidate "$HOME/Library/Application Support/Rex/server.sock" && exit 0; fi
    \\if [ -n "$XDG_RUNTIME_DIR" ]; then candidate "$XDG_RUNTIME_DIR/rex/server.sock" && exit 0; fi
    \\candidate "/run/user/$me/rex/server.sock" || exit 1'
;

fn remotePath(gpa: Allocator, io: Io, ssh: Spec.Ssh, comptime run: anytype) ![]u8 {
    if (ssh.socket) |p| return gpa.dupe(u8, p);
    var args: Args = undefined;
    const r = try run(gpa, io, proc.Options{ .argv = sshArgs(&args, ssh, .discover), .timeout_ms = 12_000, .output_max = 4096, .end_with_parent = true });
    defer gpa.free(r.stdout);
    defer gpa.free(r.stderr);
    if (r.term != .exited or r.term.exited != 0 or !std.mem.endsWith(u8, r.stdout, "\n")) return error.NeedExplicitRemoteSocket;
    const path = r.stdout[0 .. r.stdout.len - 1];
    if (path.len > 107 or !spec_mod.forwardPath(path)) return error.NeedExplicitRemoteSocket;
    return gpa.dupe(u8, path);
}

const Tunnel = struct {
    path: []u8,
    parent: Io.Dir,
    folder: Io.Dir,
    name: [24]u8,
    child: std.process.Child,

    fn start(s: *Host.State, ssh: Spec.Ssh) !Tunnel {
        const io = s.io;
        const gpa = s.gpa;
        if (s.remote_socket == null) s.remote_socket = remotePath(gpa, io, ssh, proc.run) catch |e| {
            if (e == error.NeedExplicitRemoteSocket) std.log.scoped(.hosts).warn("{s}: no verified personal Rex socket. Give ssh://[user@]host[:port]/absolute/socket", .{ssh.dest});
            return e;
        };
        const remote = s.remote_socket.?;
        const base = try runtimeBase(gpa);
        defer gpa.free(base);
        if (!spec_mod.forwardPath(base)) return error.BadRuntimeDirectory;
        var problem: xfer.Problem = .{};
        const parent: Io.Dir = .{ .handle = try xfer.openChain(gpa, io, base, true, &problem) };
        errdefer parent.close(io);
        try xfer.checkPrivateDirFd(gpa, io, parent.handle);
        var random: [12]u8 = undefined;
        try io.randomSecure(&random);
        const name = std.fmt.bytesToHex(random, .lower);
        const path = try std.fmt.allocPrint(gpa, "{s}/{s}/s", .{ base, &name });
        errdefer gpa.free(path);
        _ = try Io.net.UnixAddress.init(path);
        // Create exclusively. No reuse, unlink, or adoption of another host's
        // socket, even if two bridge processes use the same host label.
        try parent.createDir(io, &name, .fromMode(0o700));
        errdefer parent.deleteDir(io, &name) catch {}; // best-effort cleanup
        const folder: Io.Dir = .{ .handle = try xfer.openFolderAt(io, parent.handle, &name, false) };
        errdefer folder.close(io);
        try xfer.checkPrivateDirFd(gpa, io, folder.handle);
        const forward = try std.fmt.allocPrint(gpa, "{s}:{s}", .{ path, remote });
        defer gpa.free(forward);
        var args: Args = undefined;
        const child = try proc.spawnGuarded(gpa, io, .{
            .argv = sshArgs(&args, ssh, .{ .forward = forward }),
            .stdout = .ignore,
            .stderr = .ignore,
        });
        return .{ .path = path, .parent = parent, .folder = folder, .name = name, .child = child };
    }

    fn alive(t: *Tunnel) !bool {
        const pid = t.child.id orelse return false;
        const status = sys.waitNoHang(pid) catch |e| {
            t.child.id = null; // not our child: do not signal this pid
            return e;
        };
        if (status == null) return true;
        t.child.id = null; // waitNoHang already reaped the child
        return false;
    }

    fn stop(t: *Tunnel, s: *Host.State) void {
        if (t.child.id) |pid| {
            sys.kill(-pid, .KILL) catch {}; // best-effort cleanup of ssh and ProxyJump
            sys.kill(pid, .KILL) catch {}; // child may already have exited
            sys.reap(pid);
        }
        if (t.child.stdin) |writer| writer.close(s.io);
        t.folder.deleteFile(s.io, "s") catch {}; // ssh may already have unlinked it
        t.folder.close(s.io);
        t.parent.deleteDir(s.io, &t.name) catch {}; // best-effort cleanup
        t.parent.close(s.io);
        s.gpa.free(t.path);
    }
};

fn runtimeBase(gpa: Allocator) ![]u8 {
    if (std.c.getenv("XDG_RUNTIME_DIR")) |dir| return std.fmt.allocPrint(gpa, "{s}/rweb-hosts", .{std.mem.span(dir)});
    if (builtin.os.tag == .linux) return std.fmt.allocPrint(gpa, "/run/user/{d}/rweb-hosts", .{sys.uid()});
    const home = std.c.getenv("HOME") orelse return error.BadRuntimeDirectory;
    return std.fmt.allocPrint(gpa, "{s}/.config/rweb/run", .{std.mem.span(home)});
}

pub fn localName(gpa: Allocator) ![]const u8 {
    var buf: [256]u8 = undefined;
    const h = sys.hostname(&buf) orelse return gpa.dupe(u8, "this machine");
    return gpa.dupe(u8, h);
}

test "hosts: OpenSSH argv binds host, port, and remote socket, without a remote command" {
    const ssh = (try spec_mod.parseFor(.linux, "ssh://user@build:2222/run/rex/server.sock")).ssh;
    const fwd = "/private/path/s:/run/rex/server.sock";
    var args: Args = undefined;
    const argv = sshArgs(&args, ssh, .{ .forward = fwd });
    for (argv[ssh_args.len..], [_][]const u8{ "-p", "2222", "-N", "-L", fwd, "--", "user@build" }) |actual, expected|
        try std.testing.expectEqualStrings(expected, actual);
    const alias = (try spec_mod.parseFor(.linux, "ssh://build/run/rex/server.sock")).ssh;
    const no_port = sshArgs(&args, alias, .{ .forward = fwd });
    for (no_port[ssh_args.len..], [_][]const u8{ "-N", "-L", fwd, "--", "build" }) |actual, expected|
        try std.testing.expectEqualStrings(expected, actual);
}

test "hosts: discovery stub binds the login and port, rejects unexpected output, and never probes an explicit socket" {
    const stub = struct {
        fn run(gpa: Allocator, _: Io, opts: proc.Options) !proc.Result {
            const args = opts.argv[ssh_args.len..];
            if (args.len != 7 or !std.mem.eql(u8, args[0], "-p") or !std.mem.eql(u8, args[1], "2222") or
                !std.mem.eql(u8, args[3], "ClearAllForwardings=yes") or !std.mem.eql(u8, args[4], "--") or
                !std.mem.eql(u8, args[6], discover_command)) return error.UnexpectedSshArguments;
            const dest = args[5];
            const ok = std.mem.eql(u8, dest, "alice@build");
            const noisy = std.mem.eql(u8, dest, "bob@build");
            if (!ok and !noisy and !std.mem.eql(u8, dest, "missing")) return error.UnexpectedSshDestination;
            const out = try gpa.dupe(u8, if (noisy) "banner\n/run/bob/rex/server.sock\n" else "/run/alice/rex/server.sock\n");
            errdefer gpa.free(out);
            return .{ .stdout = out, .stderr = try gpa.dupe(u8, ""), .term = .{ .exited = if (ok or noisy) 0 else 1 } };
        }
    };
    const gpa = std.testing.allocator;
    const io = std.testing.io;
    const found = try remotePath(gpa, io, (try spec_mod.parseFor(.linux, "ssh://alice@build:2222")).ssh, stub.run);
    defer gpa.free(found);
    try std.testing.expectEqualStrings("/run/alice/rex/server.sock", found);
    for ([_][]const u8{ "ssh://bob@build:2222", "ssh://missing:2222" }) |ep|
        try std.testing.expectError(error.NeedExplicitRemoteSocket, remotePath(gpa, io, (try spec_mod.parseFor(.linux, ep)).ssh, stub.run));
    const explicit = try remotePath(gpa, io, (try spec_mod.parseFor(.linux, "ssh://no-probe/run/other.sock")).ssh, stub.run);
    defer gpa.free(explicit);
    try std.testing.expectEqualStrings("/run/other.sock", explicit);
}

test "hosts: failed SSH and local dials go only to the configured endpoint" {
    const stub = struct {
        fn start(_: *Host.State, ssh: Spec.Ssh) !Tunnel {
            try std.testing.expectEqualStrings("worker@build", ssh.dest);
            try std.testing.expectEqualStrings("2022", ssh.port.?);
            try std.testing.expectEqualStrings("/run/worker.sock", ssh.socket.?);
            return error.SshUnavailable;
        }
        fn connect(_: Allocator, _: Io, path: []const u8, connector: ?rex.ws.Connector) !rex.ws.Stream {
            try std.testing.expectEqualStrings("/local.sock", path);
            try std.testing.expect(connector == null);
            return error.LocalUnavailable;
        }
    };
    if (comptime builtin.os.tag == .windows) return error.SkipZigTest;
    const io = std.testing.io;
    for ([_][]const u8{ "ssh://worker@build:2022/run/worker.sock", "/local.sock" }, [_]anyerror{ error.SshUnavailable, error.LocalUnavailable }) |ep, expected| {
        var h = try Host.open(std.testing.allocator, io, "work", try parse(ep));
        defer h.deinit();
        try std.testing.expectError(expected, Host.dialWith(h.state, io, stub.connect, stub.start));
    }
}

test "hosts: connectors keep their own endpoint when host values move" {
    try std.testing.checkAllAllocationFailures(std.testing.allocator, struct {
        fn run(gpa: Allocator) !void {
            const io = std.testing.io;
            var reply = "/alpha".*;
            var a = try Host.open(gpa, io, "alpha", .{ .local = &reply });
            defer a.deinit();
            @memset(&reply, 0);
            var b = try Host.open(gpa, io, "beta", .{ .local = "/beta" });
            defer b.deinit();
            const ca = a.connector().?;
            const cb = b.connector().?;
            std.mem.swap(Host, &a, &b);
            try std.testing.expect(ca.context == @as(*anyopaque, b.state) and cb.context == @as(*anyopaque, a.state));
            try std.testing.expectEqualStrings("/alpha", b.state.spec.local);
        }
    }.run, .{});
}
