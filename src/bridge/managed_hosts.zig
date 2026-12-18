//! The bridge's private store for browser host changes.

const std = @import("std");
const builtin = @import("builtin");
const host_spec = @import("host_spec.zig");
const sys = @import("sys.zig");
const xfer = @import("xfer.zig");

const Allocator = std.mem.Allocator;
const Io = std.Io;
const posix = std.posix;
const log = std.log.scoped(.managed_hosts);

const store_name = "managed-hosts.json";
const lock_name = "managed-hosts.lock";
const store_version = 1;
const max_file_bytes = 64 * 1024;
const max_removed_startup = 256;
const max_renamed_startup = 256;

pub const supported = builtin.os.tag == .linux or builtin.os.tag.isDarwin();
pub const max_spec_bytes = 512;
pub const id_len = 32;

pub const Entry = struct {
    id: []const u8,
    name: []const u8,
    spec: []const u8,
};

pub const StartupId = [id_len]u8;

pub const StartupRename = struct {
    startup_id: StartupId,
    name: []const u8,
};

pub const Document = struct {
    version: u32,
    hosts: []const Entry,
    removed_startup: []const StartupId = &.{},
    renamed_startup: []const StartupRename = &.{},

    pub const empty: Document = .{ .version = store_version, .hosts = &.{} };

    pub fn startupRemoved(doc: Document, id: StartupId) bool {
        for (doc.removed_startup) |removed| if (std.mem.eql(u8, &removed, &id)) return true;
        return false;
    }

    pub fn startupName(doc: Document, id: StartupId) ?[]const u8 {
        for (doc.renamed_startup) |renamed| if (std.mem.eql(u8, &renamed.startup_id, &id)) return renamed.name;
        return null;
    }
};

/// Identify the original launch argument before any Rex label lookup. Store only its fingerprint.
pub fn startupId(name: []const u8, spec: []const u8) StartupId {
    var hash = std.crypto.hash.sha2.Sha256.init(.{});
    for (name) |c| hash.update(&.{std.ascii.toLower(c)});
    hash.update("\x00");
    hash.update(spec);
    return std.fmt.bytesToHex(hash.finalResult()[0 .. id_len / 2], .lower);
}

pub fn validId(id: []const u8) bool {
    if (id.len != id_len) return false;
    for (id) |ch| switch (ch) {
        '0'...'9', 'a'...'f' => {},
        else => return false,
    };
    return true;
}

pub fn newId(io: Io) ![id_len]u8 {
    var random: [id_len / 2]u8 = undefined;
    try io.randomSecure(&random);
    return std.fmt.bytesToHex(random, .lower);
}

pub fn validateSpec(spec: []const u8) !void {
    if (spec.len > max_spec_bytes) return error.BadRexHost;
    if (try host_spec.parseFor(builtin.os.tag, spec) != .ssh) return error.UnsupportedRexEndpoint;
}

fn validate(entries: []const Entry) !void {
    if (entries.len > host_spec.max_hosts) return error.TooManyHosts;
    for (entries, 0..) |entry, i| {
        if (!validId(entry.id)) return error.BadManagedHostId;
        if (!host_spec.validName(entry.name)) return error.BadRexHost;
        try validateSpec(entry.spec);
        for (entries[0..i]) |previous| {
            if (std.ascii.eqlIgnoreCase(previous.name, entry.name)) return error.DuplicateHost;
            if (std.mem.eql(u8, previous.id, entry.id)) return error.DuplicateManagedHostId;
        }
    }
}

fn validateStartup(doc: Document) !void {
    const removed = doc.removed_startup;
    if (removed.len > max_removed_startup) return error.TooManyRemovedStartupHosts;
    for (removed, 0..) |id, i| {
        if (!validId(&id)) return error.BadManagedHostId;
        for (removed[0..i]) |previous| {
            if (std.mem.eql(u8, &id, &previous)) return error.DuplicateManagedHostId;
        }
    }

    const renamed = doc.renamed_startup;
    if (renamed.len > max_renamed_startup) return error.TooManyRenamedStartupHosts;
    for (renamed, 0..) |entry, i| {
        if (!validId(&entry.startup_id)) return error.BadManagedHostId;
        if (!host_spec.validName(entry.name)) return error.BadRexHost;
        if (doc.startupRemoved(entry.startup_id)) return error.DuplicateManagedHostId;
        // A rename can outlive its startup argument. The hub checks display names
        // for duplicates among the startup hosts actually present on this launch.
        for (renamed[0..i]) |previous| {
            if (std.mem.eql(u8, &entry.startup_id, &previous.startup_id)) return error.DuplicateManagedHostId;
        }
    }
}

pub const Store = struct {
    gpa: Allocator,
    io: Io,
    dir: Io.Dir,
    lock_file: Io.File,

    /// Other bridges using this configuration directory cannot open a second writer.
    /// Only this process serializes the individual registry updates.
    pub fn open(gpa: Allocator, io: Io, config_dir: []const u8) !Store {
        if (comptime !supported) return error.UnsupportedPlatform;
        var problem: xfer.Problem = .{};
        const dir: Io.Dir = .{ .handle = try xfer.openChain(gpa, io, config_dir, true, &problem) };
        errdefer dir.close(io);
        try xfer.checkPrivateDirFd(gpa, io, dir.handle);

        // Lock a separate inode that is never renamed or removed. POSIX does not lock by path.
        const lock_file = try openPrivate(gpa, io, dir, lock_name, .{
            .ACCMODE = .RDWR,
            .CREAT = true,
            .NOFOLLOW = true,
            .NONBLOCK = true,
            .CLOEXEC = true,
            .NOCTTY = true,
        });
        errdefer lock_file.close(io);
        if (!try lock_file.tryLock(io, .exclusive)) return error.HostStoreBusy;
        return .{ .gpa = gpa, .io = io, .dir = dir, .lock_file = lock_file };
    }

    pub fn close(self: *Store) void {
        self.lock_file.close(self.io);
        self.dir.close(self.io);
        self.* = undefined;
    }

    /// The caller's arena owns all returned strings and records.
    pub fn load(self: *const Store, arena: Allocator) !Document {
        const file = (try self.openDocument()) orelse return .empty;
        defer file.close(self.io);
        var buf: [max_file_bytes + 1]u8 = undefined;
        const n = try file.readPositionalAll(self.io, &buf, 0);
        if (n > max_file_bytes) return error.HostStoreTooLarge;
        const doc = try std.json.parseFromSliceLeaky(Document, arena, buf[0..n], .{ .allocate = .alloc_always });
        if (doc.version != store_version) return error.UnsupportedHostStoreVersion;
        try validate(doc.hosts);
        try validateStartup(doc);
        return doc;
    }

    /// Replaces the entire document. The caller serializes this with publishing the same update
    /// in the live registry. An error before the atomic replacement leaves the previous file.
    pub fn save(self: *const Store, entries: []const Entry, removed: []const StartupId, renamed: []const StartupRename) !void {
        if (comptime !supported) return error.UnsupportedPlatform;
        const doc: Document = .{
            .version = store_version,
            .hosts = entries,
            .removed_startup = removed,
            .renamed_startup = renamed,
        };
        try validate(entries);
        try validateStartup(doc);
        const data = try std.json.Stringify.valueAlloc(self.gpa, doc, .{ .whitespace = .indent_2 });
        defer self.gpa.free(data);
        if (data.len + 1 > max_file_bytes) return error.HostStoreTooLarge;
        // Refuse an unsafe destination instead of overwriting it.
        if (try self.openDocument()) |previous| previous.close(self.io);
        var atom = try self.dir.createFileAtomic(self.io, store_name, .{
            .replace = true,
            .permissions = @fromBackingInt(0o600),
        });
        defer atom.deinit(self.io);
        try xfer.checkPrivateFileFd(self.gpa, self.io, atom.file.handle, null);
        try atom.file.writeStreamingAll(self.io, data);
        try atom.file.writeStreamingAll(self.io, "\n");
        try sync(self.io, atom.file);
        try atom.replace(self.io);
        const dir_file: Io.File = .{ .handle = self.dir.handle, .flags = .{ .nonblocking = false } };
        sync(self.io, dir_file) catch |e| {
            // The new document is already visible. The caller must publish the replacement even
            // when the filesystem cannot guarantee that the new name survives a power failure.
            log.warn("managed host file replaced but its directory could not be flushed: {t}", .{e});
        };
    }

    fn openDocument(self: *const Store) !?Io.File {
        if (comptime !supported) return error.UnsupportedPlatform;
        try xfer.checkPrivateDirFd(self.gpa, self.io, self.dir.handle);
        if ((try self.lock_file.stat(self.io)).nlink != 1) return error.UnsafeManagedHostFile;
        return openPrivate(self.gpa, self.io, self.dir, store_name, .{
            .ACCMODE = .RDONLY,
            .NOFOLLOW = true,
            .NONBLOCK = true,
            .CLOEXEC = true,
            .NOCTTY = true,
        }) catch |e| switch (e) {
            error.FileNotFound => null,
            else => e,
        };
    }
};

fn openPrivate(gpa: Allocator, io: Io, dir: Io.Dir, name: [:0]const u8, flags: posix.O) !Io.File {
    const fd = try posix.openat(dir.handle, name, flags, 0o600);
    const file: Io.File = .{ .handle = fd, .flags = .{ .nonblocking = true } };
    errdefer file.close(io);
    try xfer.checkPrivateFileFd(gpa, io, fd, null);
    if ((try file.stat(io)).nlink != 1) return error.UnsafeManagedHostFile;
    return file;
}

fn sync(io: Io, file: Io.File) !void {
    sys.fullFsync(file.handle) catch |e| switch (e) {
        error.Unsupported => return file.sync(io),
        else => return e,
    };
}

test "managed host store locks its writer and retains ids across reopening" {
    if (comptime !supported) return error.SkipZigTest;
    const testing = std.testing;
    const gpa = testing.allocator;
    const io = testing.io;
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    var arena = std.heap.ArenaAllocator.init(gpa);
    defer arena.deinit();
    const config = try testConfig(tmp.dir, arena.allocator());

    const original = try newId(io);
    {
        var store = try Store.open(gpa, io, config);
        defer store.close();
        try testing.expectEqual(@as(usize, 0), (try store.load(arena.allocator())).hosts.len);
        try testing.expectError(error.HostStoreBusy, Store.open(gpa, io, config));
        try store.save(&.{.{ .id = &original, .name = "build", .spec = "ssh://dev@build.example:2222/run/rex.sock" }}, &.{}, &.{});
    }
    {
        var store = try Store.open(gpa, io, config);
        defer store.close();
        const loaded = (try store.load(arena.allocator())).hosts;
        try testing.expectEqual(@as(usize, 1), loaded.len);
        try testing.expectEqualStrings(&original, loaded[0].id);
        try testing.expectEqualStrings("build", loaded[0].name);
        try testing.expectEqualStrings("ssh://dev@build.example:2222/run/rex.sock", loaded[0].spec);

        try store.save(&.{}, &.{}, &.{});
        try testing.expectEqual(@as(usize, 0), (try store.load(arena.allocator())).hosts.len);
        const replacement = try newId(io);
        try testing.expect(!std.mem.eql(u8, &original, &replacement));
        try store.save(&.{.{ .id = &replacement, .name = "build", .spec = "ssh://build" }}, &.{}, &.{});
        try testing.expectEqualStrings(&replacement, (try store.load(arena.allocator())).hosts[0].id);
    }
}

test "managed host store rejects invalid hosts before replacing a document" {
    if (comptime !supported) return error.SkipZigTest;
    const testing = std.testing;
    const gpa = testing.allocator;
    const io = testing.io;
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    var arena = std.heap.ArenaAllocator.init(gpa);
    defer arena.deinit();
    var store = try Store.open(gpa, io, try testConfig(tmp.dir, arena.allocator()));
    defer store.close();

    const build: Entry = .{ .id = "00000000000000000000000000000001", .name = "build", .spec = "ssh://build" };
    try store.save(&.{build}, &.{}, &.{});
    var bad = build;
    bad.id = "00000000000000000000000000000002";
    bad.name = "BUILD";
    try testing.expectError(error.DuplicateHost, store.save(&.{ build, bad }, &.{}, &.{}));
    bad.name = "new-host";
    bad.spec = "/run/rex.sock";
    try testing.expectError(error.UnsupportedRexEndpoint, store.save(&.{bad}, &.{}, &.{}));
    bad.spec = "ssh://new-host";
    bad.id = "short";
    try testing.expectError(error.BadManagedHostId, store.save(&.{bad}, &.{}, &.{}));
    try testing.expectError(error.TooManyHosts, store.save(&@as([host_spec.max_hosts + 1]Entry, @splat(build)), &.{}, &.{}));
    const unchanged = (try store.load(arena.allocator())).hosts;
    try testing.expectEqual(@as(usize, 1), unchanged.len);
    try testing.expectEqualStrings(build.id, unchanged[0].id);
}

test "managed host store accepts existing files and persists startup changes" {
    if (comptime !supported) return error.SkipZigTest;
    const testing = std.testing;
    const gpa = testing.allocator;
    const io = testing.io;
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    var arena = std.heap.ArenaAllocator.init(gpa);
    defer arena.deinit();
    const config = try testConfig(tmp.dir, arena.allocator());
    const removed = startupId("build", "@work");
    const renamed = startupId("sidecar", "/private/rex.sock");
    const new_name = "sidecar-next";
    {
        var store = try Store.open(gpa, io, config);
        defer store.close();
        try store.dir.writeFile(io, .{
            .sub_path = store_name,
            .data = "{\"version\":1,\"hosts\":[]}",
            .flags = .{ .exclusive = true, .permissions = @fromBackingInt(0o600) },
        });
        const old = try store.load(arena.allocator());
        try testing.expectEqual(@as(usize, 0), old.removed_startup.len);
        try testing.expectEqual(@as(usize, 0), old.renamed_startup.len);
        try store.save(old.hosts, &.{removed}, &.{.{ .startup_id = renamed, .name = new_name }});
    }
    var store = try Store.open(gpa, io, config);
    defer store.close();
    const reopened = try store.load(arena.allocator());
    try testing.expect(reopened.startupRemoved(startupId("Build", "@work")));
    try testing.expect(!reopened.startupRemoved(startupId("build", "@new")));
    try testing.expectEqualStrings(new_name, reopened.startupName(renamed).?);
    try testing.expect(reopened.startupName(startupId("sidecar", "/private/other.sock")) == null);

    const duplicate: StartupRename = .{ .startup_id = renamed, .name = new_name };
    try testing.expectError(error.DuplicateManagedHostId, store.save(&.{}, &.{renamed}, &.{duplicate}));
    try testing.expectError(error.DuplicateManagedHostId, store.save(&.{}, &.{removed}, &.{ duplicate, duplicate }));
    try testing.expectError(error.BadRexHost, store.save(&.{}, &.{removed}, &.{.{ .startup_id = renamed, .name = "bad name" }}));
    try testing.expectEqualStrings(new_name, (try store.load(arena.allocator())).startupName(renamed).?);
}

test "managed host store refuses symlinks and unsupported version" {
    if (comptime !supported) return error.SkipZigTest;
    const testing = std.testing;
    const gpa = testing.allocator;
    const io = testing.io;
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    var arena = std.heap.ArenaAllocator.init(gpa);
    defer arena.deinit();
    var store = try Store.open(gpa, io, try testConfig(tmp.dir, arena.allocator()));
    defer store.close();

    try store.dir.symLink(io, "unused", store_name, .{});
    try testing.expectError(error.SymLinkLoop, store.load(arena.allocator()));
    try testing.expectError(error.SymLinkLoop, store.save(&.{}, &.{}, &.{}));
    try store.dir.deleteFile(io, store_name);
    try store.dir.writeFile(io, .{
        .sub_path = store_name,
        .data = "{\"version\":2,\"hosts\":[]}",
        .flags = .{ .exclusive = true, .permissions = @fromBackingInt(0o600) },
    });
    try testing.expectError(error.UnsupportedHostStoreVersion, store.load(arena.allocator()));
    try store.dir.deleteFile(io, lock_name);
    try testing.expectError(error.UnsafeManagedHostFile, store.save(&.{}, &.{}, &.{}));
}

fn testConfig(dir: Io.Dir, arena: Allocator) ![]const u8 {
    const work = try dir.realPathFileAlloc(std.testing.io, ".", arena);
    return std.fs.path.join(arena, &.{ work, "config" });
}
