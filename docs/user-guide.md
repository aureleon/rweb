# rweb user guide

rweb lets you reach your Rex sessions from a phone, tablet or laptop browser when you are away from the
machine: answer a prompt, check an output, run a quick command. This guide covers installing it, reaching
it through Tailscale or an SSH tunnel, starting it at boot or login, running it on several machines,
using the page, upgrading and troubleshooting. For why rweb exists see the [README](../README.md); for
how it works see [architecture.md](architecture.md).

Contents: [1 What you need](#1-what-you-need) · [2 Install](#2-install) ·
[3 Choose how to reach it](#3-choose-how-to-reach-it) · [4 Tailscale setup](#4-tailscale-setup) ·
[5 Run behind Tailscale on Linux](#5-run-behind-tailscale-on-linux) ·
[6 Run behind Tailscale on macOS and Windows](#6-run-behind-tailscale-on-macos-and-windows) · [7 SSH tunnel](#7-ssh-tunnel) ·
[8 Several machines](#8-several-machines) · [9 Using the page](#9-using-the-page) ·
[10 File transfer](#10-file-transfer-off-by-default) ·
[11 Upgrade, stop or remove](#11-upgrade-roll-back-stop-or-remove) ·
[12 Troubleshooting](#12-troubleshooting) · [13 Advanced: every option](#13-advanced-every-option)

## 1. What you need

- **A machine running Rex**, Linux (x86-64), macOS (Apple silicon), or Windows (x86-64), with the Rex
  server running for your user. rweb does not start Rex. It finds Rex's local endpoint in
  `~/Library/Application Support/Rex/` (macOS), `$XDG_RUNTIME_DIR/rex/` or `/run/user/<uid>/rex/`
  (Linux), or `\\.\pipe\rex-<SID>` (Windows); `--rex-socket PATH` names another place. If Rex is not
  running when rweb starts, rweb waits for it (section 12).
- **A way in**: Tailscale on the Rex machine and on your phone or laptop (section 4), or SSH access to the
  Rex machine (section 7).
- **A browser** on the phone, tablet or laptop. Nothing is installed there.

## 2. Install

**Build the current UI.** From the root of this checkout, use Zig 0.17.1:

```sh
zig build -Doptimize=ReleaseSafe
./zig-out/bin/rweb --version
```

On Windows, the executable is `.\zig-out\bin\rweb.exe`. Use that binary for the connection commands below. If you run rweb as a service, point the service at the same binary.

**Published packages.** The signed 0.6.0 archives contain the UI from that release, not the later changes in section 9. The release signature covers the checksums of those archives, not a local build.

**Homebrew** (macOS on Apple silicon, Linux x86-64), from the tap `lexlapax/rweb`:

```sh
brew tap lexlapax/rweb && brew trust lexlapax/rweb   # Homebrew loads a tap's formulae only once trusted
brew install rweb
```

Then run `rweb tailscale` once in a terminal (section 5 or 6), and `brew services start rweb` keeps it
running at login (on Linux, also `sudo loginctl enable-linger "$USER"` to start it at boot). The formula
installs the release archive below, checked by its SHA-256.

**Arch Linux**, from the AUR: the package `rweb-bin`, with any AUR helper
(`yay -S rweb-bin`). It installs `/usr/bin/rweb` and a systemd user unit, `rweb.service`, that runs
`rweb tailscale`: `systemctl --user enable --now rweb`.

**Windows**, from winget (once the `microsoft/winget-pkgs` package is live):

```powershell
winget install lexlapax.rweb
```

It installs the portable `rweb.exe` from the signed release `.zip` archive (verified by its SHA-256) and
puts `rweb` on your `PATH`. Or install the `.zip` release archive directly below.

**The release archive**, anywhere else. Download the archive for your platform, `SHA256SUMS` and `SHA256SUMS.sig` from the release, then:

```sh
echo 'rweb-release namespaces="file" ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIB0wc9eAtN/xCGWv2pru3OpgCrJd6mUNNxhHU7ht0RdW' > rweb-release-signers
ssh-keygen -Y verify -f rweb-release-signers -I rweb-release -n file -s SHA256SUMS.sig < SHA256SUMS
shasum -a 256 -c SHA256SUMS --ignore-missing     # Linux: sha256sum -c SHA256SUMS --ignore-missing
tar -xzf rweb-<version>-<platform>.tar.gz
mkdir -p ~/.local/bin && install -m 0755 rweb-<version>-<platform>/rweb ~/.local/bin/rweb
rweb --version
```

The first two lines check that `SHA256SUMS` was signed with rweb's release key (`ssh-keygen` is part of
OpenSSH; it should say `Good "file" signature for rweb-release`); the third that the archive is the one
`SHA256SUMS` names. Take the key from this guide or the README (also `tools/release-signers` in the source
repository), not from the release page, so that someone who could change the release could not also
change the key. Releases signed so: from 0.3.0 on.

The archive holds `rweb` (or `rweb.exe` in the `.zip` archive on Windows), this guide and the
architecture notes (`docs/`), the README and its pictures (`assets/`), the services of sections 5 and 6
(`contrib/systemd/rweb.service`, `contrib/launchd/local.rweb.plist`), the changelog, the security policy
(`SECURITY.md`), the licence (MIT) and the third-party notices.

On **Windows** (PowerShell, unpacking onto a local NTFS drive):

```powershell
Set-Content -NoNewline rweb-release-signers 'rweb-release namespaces="file" ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIB0wc9eAtN/xCGWv2pru3OpgCrJd6mUNNxhHU7ht0RdW'
Get-Content -Raw SHA256SUMS | ssh-keygen -Y verify -f rweb-release-signers -I rweb-release -n file -s SHA256SUMS.sig
(Get-FileHash -Algorithm SHA256 rweb-<version>-windows-x86_64.zip).Hash.ToLower()
Select-String windows-x86_64.zip SHA256SUMS
Expand-Archive rweb-<version>-windows-x86_64.zip -DestinationPath "$env:LOCALAPPDATA\rweb\bin"
& "$env:LOCALAPPDATA\rweb\bin\rweb-<version>-windows-x86_64\rweb.exe" --version
```

`rweb --version` shows the version, the commit it was built from, and the Rex API revisions it speaks.
Use the commit as well as the version to identify a source build.

## 3. Choose how to reach it

rweb never listens on the network. It listens on a unix socket or on loopback, and something you trust
brings your browser to it. There is one command for each way:

| | `rweb tailscale` | `rweb ssh` |
| --- | --- | --- |
| Who is let in | your own Tailscale login, checked on every request | whoever has the token |
| From a phone | the Tailscale app; open an `https://` address | an SSH app that forwards ports to a unix socket (Linux/macOS) or loopback TCP (Windows) |
| Address | `https://<machine>.<tailnet>.ts.net:<port>/`, the same everywhere | `http://127.0.0.1:<port>/` on the device running the tunnel |
| Needs | Tailscale on both ends | SSH access to the Rex machine |
| Best for | everyday use, phones | no Tailscale, or occasional use from a laptop nobody else uses |

`rweb` alone prints these two commands; `rweb --help` lists every option.

**What the commands set up.** Each command chooses where rweb listens, makes the files it needs and
prints the one step that is left (a `tailscale serve` line, or an `ssh` line for your laptop). rweb keeps
its files in `<config>`, which is `$XDG_CONFIG_HOME/rweb` when that is set, else `~/.config/rweb` on
Linux and macOS, and `%LOCALAPPDATA%\rweb` on Windows. A missing secret or token is made there (32 random
bytes, mode `0600` on Unix or a protected owner/SYSTEM/Administrators NTFS DACL on Windows) and missing
folders are made private; an existing file is never replaced. You do not make secrets or folders by hand.
Two options apply to both commands:

- `--config-dir PATH` puts `<config>` somewhere else (an absolute path). Use it when your home folder is
  on a network disk, which rweb does not trust (section 12, "Files and folders rweb checks").
- `--port N`: for `rweb ssh` on Linux and macOS, the port on your laptop in the printed `ssh` line
  (default 7700); for `rweb ssh` on Windows, the Windows loopback listen port (default 7696; the printed
  laptop port stays 7700 and both ports are allowed by default); for `rweb tailscale` on macOS and
  Windows, the loopback port Serve forwards to (default 7695).

**Starting before Rex or Tailscale.** rweb takes its socket or port first and keeps it. If Tailscale or
Rex is not up yet (at boot, say), rweb does not exit: it says so once a minute and asks again until they
answer. A browser normally waits until Rex answers. With [host management enabled](#manage-hosts-in-the-browser),
you can reach Settings while Rex is offline, provided no `--rex-host NAME=@LABEL` entry needs to be resolved.

**What "your own Tailscale login" covers.** Every device signed in to Tailscale as you, and every account
and program on those devices: Tailscale names the person, not the app or the local user. If you sign in to
Tailscale as yourself on a shared computer, a server or a build machine, anything running there can reach
rweb as you. Keep your login on devices only you use, or limit who can reach the rweb port with
Tailscale's access rules (grants that let only your phone and laptop reach port 12443 on the Rex
machine), and consider Tailnet Lock.

## 4. Tailscale setup

Do this once per tailnet, then once per machine.

1. **Install Tailscale** on the Rex machine ([download](https://tailscale.com/download); on Linux your
   distribution's package plus `sudo tailscale up`, on macOS or Windows the Tailscale app) and on your phone or
   laptop. Sign in to **the same Tailscale account** on all of them: rweb lets in only the login the Rex
   machine itself belongs to.
2. **Turn on MagicDNS and HTTPS certificates** for the tailnet in the Tailscale admin console (the DNS
   page). Serve needs them to give the machine an `https://<machine>.<tailnet>.ts.net` address with a
   valid certificate.
3. **Linux only:** Tailscale 1.94 or newer, which can forward to a unix socket (setting that up needs
   root). Check with `tailscale version`.
4. **Where rweb finds `tailscale`.** rweb runs it to learn your login, the machine's name and the
   machine's own addresses, from fixed places only, never through `PATH`: on macOS the app's own program
   (`/Applications/Tailscale.app/Contents/MacOS/Tailscale`), then `/usr/local/bin/tailscale` and
   `/opt/homebrew/bin/tailscale`; on Linux `/usr/bin/tailscale`, `/usr/local/bin/tailscale` and
   `/usr/sbin/tailscale`; on Windows `C:\Program Files\Tailscale\tailscale.exe` and
   `C:\Program Files (x86)\Tailscale\tailscale.exe`. Elsewhere, pass `--tailscale /absolute/path`
   (or a full `C:\...` path on Windows). The program and every folder above it must belong only to you
   or the system (root on Unix; `SYSTEM`, `Administrators`, or `TrustedInstaller` on Windows), so another
   account cannot swap it (see "Files and folders rweb checks" in section 12).
5. **Check:** `tailscale status` on the Rex machine lists your phone or laptop, and both show the same
   user.

**Tagged machines.** If the Rex machine is a tagged device (a server or gateway added with a tag, shown
under its tags in the admin console), it has no owner login, and rweb stops with a message that says so.
Name yourself instead: `rweb tailscale --owner you@example.com --allow-host <machine>.<tailnet>.ts.net`
(your Tailscale login and the machine's own name). rweb refuses `--owner` without `--allow-host`.

Keep **Funnel off** for rweb's port: Funnel would publish it on the internet, and rweb refuses every
request that comes through Funnel anyway. Devices that are tagged, or shared into your tailnet by someone
else, do not carry your login and are refused. If your tailnet restricts access with ACLs, allow your
devices to reach the Rex machine on the port you choose below.

## 5. Run behind Tailscale on Linux

`rweb tailscale` listens on the unix socket `$XDG_RUNTIME_DIR/rweb/bridge.sock`, in a folder only you can
enter, and accepts connections only from root, which is `tailscaled`. No other program on the machine,
not even one running as you, can use it. It takes the owner from the machine's own Tailscale login.

Try it in a terminal first:

```sh
rweb tailscale
```

It prints the `sudo tailscale serve …` line to run once and the address to open. Run that line in another
terminal, then open the address on your phone or laptop (from **another device**: a request from the Rex
machine itself is refused, because any program there could make it). Stop rweb with Ctrl-C.

To keep it running, a systemd user service. **From the AUR** it is installed already
(`/usr/lib/systemd/user/rweb.service`, running `/usr/bin/rweb tailscale`): skip the file and run the
commands below it. **With Homebrew**, `brew services start rweb` takes its place (and the `loginctl` line
below still applies). **From the archive**, copy `contrib/systemd/rweb.service` from it to
`~/.config/systemd/user/rweb.service`; it is this file:

```ini
[Unit]
Description=rweb, a web client for Rex
# If your Rex server runs as a user service, start after it:
After=rex.service
Wants=rex.service

[Service]
ExecStart=%h/.local/bin/rweb tailscale
# rweb waits for Tailscale and Rex by itself; this restarts it only if it stops.
Restart=always
RestartSec=5
UMask=0077
NoNewPrivileges=yes

[Install]
WantedBy=default.target
```

```sh
systemctl --user daemon-reload && systemctl --user enable --now rweb
sudo loginctl enable-linger "$USER"      # start at boot, before you log in
journalctl --user -u rweb -n 20          # the Serve line and the address, if you have not run it yet
tailscale serve status                   # what Serve forwards
```

The printed line uses port 12443; any free port works instead (change the number after `--https=`;
`tailscale serve status` lists those in use). Tailscale stores the Serve entry and keeps it across
reboots, so you set it up once; section 11 says how to remove it.

## 6. Run behind Tailscale on macOS and Windows

On macOS and Windows, Tailscale Serve forwards only to TCP (not a unix socket or named pipe), so
`rweb tailscale` listens on loopback, `127.0.0.1:7695` (and `[::1]:7695`, so `localhost` cannot lead to
another program; bound exclusively on Windows with `AFD_SHARE_EXCLUSIVE`). Any local program
could send a loopback request carrying your identity headers, so rweb also requires a long secret as the
first part of every path, which only Tailscale Serve knows. rweb makes that secret in
`<config>/backend-secret` (`~/.config/rweb/backend-secret` on macOS, `%LOCALAPPDATA%\rweb\backend-secret`
on Windows) the first time it starts.

**Use this layout only on a machine where you are the only local account.** The secret is part of the Serve
target, so other accounts on the machine may be able to read it in `tailscale serve status`, or in the
process list while the `tailscale serve` command runs. And while rweb is not running (before you log in,
after you log out, while it restarts), another account could listen on its port and receive your requests,
the secret included. With the secret, another account could send requests with your identity to rweb. On a
machine shared with other accounts, do not run rweb this way. When you stop using rweb for a while, remove
the Serve entry (section 11); if you ever see the page fail for no reason you know, make a new secret
(remove `<config>/backend-secret`, restart rweb and run the printed Serve line again).

Try it in a terminal first:

```sh
rweb tailscale            # Windows: rweb.exe tailscale
```

It prints the `tailscale serve …` line to run once (the line reads the secret from its file, so the secret
itself is never printed) and the address to open. Run that line in another terminal, then open
`https://<machine>.<tailnet>.ts.net:12443/` on your phone or laptop. Open it from **another device**: a
request from the Rex machine itself is refused, because any program there could make it. Stop rweb with
Ctrl-C. `--port N` chooses another loopback port.

**Keeping it running on macOS:** **with Homebrew**, `brew services start rweb` (its log is
`$(brew --prefix)/var/log/rweb.log`, where the Serve line and the address appear). **From the archive**, a LaunchAgent: copy
`contrib/launchd/local.rweb.plist` from it to `~/Library/LaunchAgents/local.rweb.plist` and replace `YOU`
with your user name. It is this file:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>local.rweb</string>
  <key>ProgramArguments</key><array>
    <string>/Users/YOU/.local/bin/rweb</string>
    <string>tailscale</string>
  </array>
  <key>StandardOutPath</key><string>/Users/YOU/Library/Logs/rweb.log</string>
  <key>StandardErrorPath</key><string>/Users/YOU/Library/Logs/rweb.log</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>Umask</key><integer>63</integer>
  <key>ProcessType</key><string>Background</string>
</dict>
</plist>
```

```sh
launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/local.rweb.plist
tail -20 ~/Library/Logs/rweb.log         # the Serve line and the address, if you have not run it yet
```

rweb does not need `PATH` (it finds `tailscale` in fixed places, section 4). A LaunchAgent starts when
you log in, which is when Rex.app runs; with FileVault on, nothing of yours runs until you have unlocked
the disk after a restart.

**Keeping it running on Windows:** `rweb.exe tailscale` prints a PowerShell-ready Serve line such as
`tailscale serve --bg --https=12443 "http://127.0.0.1:7695/$((Get-Content -Raw 'C:\Users\YOU\AppData\Local\rweb\backend-secret').Trim())"`.
Run that once in PowerShell, verify with `rweb.exe doctor`, and to start `rweb.exe tailscale` at login,
register a per-user Task Scheduler task running as your account (triggered at logon, without elevated
privileges). Stop it with Ctrl-C (or Task Scheduler) and remove the Serve entry with
`tailscale serve --https=12443 off` when done (section 11).

## 7. SSH tunnel

Without Tailscale, `rweb ssh` listens on a unix socket on Linux and macOS that only your own user can
connect to, and SSH forwards a port on your device to it. On Windows (where unix sockets are not used for
the listener), `rweb ssh` listens on an exclusively bound loopback TCP port (`127.0.0.1:7696` and
`[::1]:7696`, tunneled from laptop port `7700`) and prints the matching `ssh -L 127.0.0.1:7700:127.0.0.1:7696`
command. A token is what stands between a program that can reach that port and your Rex sessions. rweb
makes the token (random, in `<config>/token`, readable only by you) the first time it starts; do not make
one up, and never pass it on a command line.

Why a unix socket and not a port on Linux and macOS: a port is free while rweb is not running, and on a
machine with other accounts another user could take it then and receive your token. A socket in a folder
only you can open cannot be taken. On Windows, `rweb ssh` uses a loopback TCP port and is therefore for
single-user machines only (while rweb is stopped, another local account could bind port `7696` and
collect the token).

On the Rex machine (on macOS, turn on Remote Login in System Settings → General → Sharing first):

```sh
rweb ssh
```

It prints two things: the `ssh` line to run on your laptop, with the socket's path and this machine's
user and host name filled in, and the command that shows the token. The socket is
`$XDG_RUNTIME_DIR/rweb/ssh.sock` on Linux and `<config>/run/ssh.sock` on macOS. The printed line looks
like this:

```sh
# Linux / macOS (unix socket):
ssh -N -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 \
    -L 127.0.0.1:7700:/run/user/1000/rweb/ssh.sock you@rex-machine
# Windows (loopback TCP port 7696):
ssh -N -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 \
    -L 127.0.0.1:7700:127.0.0.1:7696 you@rex-machine
```

Use the name or address your laptop reaches the Rex machine by if it differs from the one printed. Keep
the `127.0.0.1:` in front of the port, and keep `ExitOnForwardFailure=yes`: if another program already
holds the port, ssh then stops with an error instead of running without a tunnel. On Linux and macOS,
`rweb ssh --port N` prints another laptop port (on Windows it changes the loopback listen port, default
`7696`, while allowing both it and laptop port `7700`). On a phone, use an SSH app that can forward a
local port to a remote unix socket (Linux/macOS) or TCP port (Windows), and keep it open while you use the page.

To keep rweb running, use the service file from section 5 or 6 with `ssh` in place of `tailscale`. The
Homebrew and AUR services run `rweb tailscale`; for a tunnel, write that file yourself (on Linux,
`systemctl --user edit --full rweb` makes a copy of the AUR unit to change).

**Signing in.** Open `http://127.0.0.1:7700/` (use `127.0.0.1`, not `localhost`). The page shows a token
form. On the Rex machine, print the token file rweb named at startup (`cat ~/.config/rweb/token` on
Linux/macOS, or `Get-Content "$env:LOCALAPPDATA\rweb\token"` in PowerShell on Windows, unless you moved
`<config>`) and paste its contents into the form. The token is sent once, in a request header,
never in the address, so it does not end up in the browser's history or synced address suggestions. rweb
moves you to `http://127.0.0.1:7700/s/<id>/` with the token in a session cookie for that path only.
Bookmark that address: later visits in the same browser session need no token. After the browser forgets
the cookie, sign in with the form again. (Opening `http://127.0.0.1:7700/?token=<the token>` also works
and redirects `303` to strip `?token=` from the address bar, though the initial request may still appear
in browser history.)

**If the tunnel drops** (sleep, a network change), the page shows **Disconnected** and a **Reconnect**
button instead of retrying by itself: whatever holds the port after a drop gets nothing unless you ask.
Restart the tunnel first, then tap Reconnect; each tap makes one attempt.

**A known limit: use the tunnel only on devices nobody else uses.** The page is plain HTTP on loopback,
and plain HTTP cannot prove who is answering. Cookies are not tied to a port: a browser sends
`127.0.0.1`'s cookies to whatever program holds port 7700 at that moment. What limits the token's cookie
is its path: it is sent only for addresses under `/s/<id>/`, which other local services do not know. So:

- another web service on another port of `127.0.0.1` does not receive the cookie, as long as nothing
  sends your browser to that port with the `/s/<id>/` path;
- a program that holds port 7700 on your device while the tunnel is down receives the cookie when you
  reload the page or tap Reconnect, and could show a look-alike token form at `/` and receive the token
  you paste.

`ExitOnForwardFailure=yes` makes ssh refuse to start when the port is already held, and the page does not
reconnect by itself, but neither can tell you who answers. Use the tunnel only on devices other people do
not log in to, and on a phone, with apps you trust. Where that is not so, use Tailscale (section 4).

Treat the `/s/<id>/` address like the token. The `<id>` is made from the token, and with it someone can
test guesses of the token on their own machine; that is why the token is random and 32 to 256
characters. Do not share the address or post screenshots that show it. To change the token, remove
`<config>/token` and restart rweb: it makes a new one, and the old token and the old `/s/<id>/` address
stop working.

## 8. Several machines

Use **one bridge with a host picker** when you want to switch machines without switching browser tabs. Two connections are involved:

1. **Browser to rweb.** Choose `rweb tailscale` (HTTPS through Tailscale Serve) or `rweb ssh` (an SSH tunnel with a token).
2. **rweb to Rex.** A standard bridge configured for local Rex alone waits for its socket. With explicit remote addresses or browser host management, the bridge can start while local Rex is down. On Linux or macOS, add a remote host with `--rex-host NAME=ssh://[user@]host[:port][/absolute/socket]`. The remote must already run Rex. The bridge uses system OpenSSH, existing keys or an agent, and a known host key. It cannot display a password or first-use host-key prompt. SSH can use a Tailscale DNS name.

For example, after configuring access to your hosts, start the bridge with:

```sh
rweb tailscale --rex-host build=ssh://alice@build.example.ts.net --rex-host lab=ssh://lab
```

Use a unique folder name for each configured host (up to 16 additional hosts). For a saved host that already has an SSH endpoint on the **local Rex server**, use `--rex-host build=@Builder`. This form waits for local Rex. rweb reads `hosts.list` once at startup, selects the first supported SSH endpoint for that label, and leaves the saved host unchanged. It does not import the whole address book, sync a separate Rex home, or try alternate endpoints if the selected one goes offline. Restart the bridge to pick up a changed endpoint. You can also give an absolute, same-user local Rex socket; on Windows use a local named pipe.

Select the machine name at the top of the sidebar to browse its sessions. A check mark identifies the machine whose sessions you are browsing. A monitor identifies local Rex and a server icon identifies a remote host. A green dot means connected and a gray ring means offline. Browsing a different machine leaves the open terminal and its input target unchanged. Selecting a pane changes the input target.

Use **New session** next to the machine name to create a shell on the machine you are browsing. Its name appears in the confirmation dialog. **Search all hosts** and **Needs attention** span all machines. Running `ssh build` inside a local terminal does not move that session to the remote host. Unavailable hosts are distinct from reachable hosts with no sessions. Transfers use the selected host for downloads. Uploads, including pasted images, are available only on the bridge machine.

**Native-client differences.** rweb does not implement the Rex app's direct HTTPS client, built-in tailnet sign-in, or Windows outbound SSH transport. A native `https://…` server address is not a web page and is not accepted as a `--rex-host` endpoint. Do not change a server to anonymous HTTP to work around this. Use SSH over the tailnet or run a separate rweb on that machine behind Tailscale Serve. [Rex remote access](https://www.superlogical.com/rex/docs/linux/remote-access) describes the native options.

**Separate bridges** remain an option: bookmark each rweb HTTPS address or use a different local SSH-forward port for each. Give each page a **Settings → Connection → Host alias** if needed. Keep token addresses private.

### Manage hosts in the browser

On a Linux or macOS bridge, start `rweb tailscale --enable-host-management` or `rweb ssh --enable-host-management`.
Open **Settings → Connection → Manage hosts**. Enter a name and an SSH endpoint such as
`ssh://alice@build.example.ts.net`. The optional user, port, and absolute socket path use the same
syntax as `--rex-host`. Set up the SSH login and verify its host key on the bridge machine first.

Use the pencil to change a remote host's name or SSH endpoint, and the trash button to remove it.
Renaming keeps the connection and its open terminals. Changing the endpoint reconnects under the
new address and closes the browser views for the old address. For a command-line entry that uses a
local socket path, the pencil can rename the host, and any replacement endpoint must use SSH.
Changing an endpoint or removing a remote leaves its Rex sessions running.

Use a writable bridge and exit **View only** to change hosts. Anyone who can authenticate to the
enabled bridge can configure SSH endpoints using the bridge account's existing SSH access. The bridge
supports up to 16 remote hosts across browser and command-line configuration. Host names must
be unique across both. The local Rex endpoint is fixed.

The bridge records browser changes in the private `<config>/managed-hosts.json` file. A rename of
a command-line entry applies on restart with the same name and specification. If you remove that
entry or change its endpoint in the browser, the original entry stays hidden across those
restarts. To restore the original remote, add its SSH endpoint in the browser or give it a
different name or specification on the command line. Each bridge can use its own `--config-dir`
for these changes.

You can manage hosts even when none of them are connected. A `--rex-host NAME=@LABEL` entry
that still needs to be resolved waits for local Rex at startup.

## 9. Using the page

[Desktop](../assets/screenshots/desktop.png) · [Tablet](../assets/screenshots/tablet.png) · [Phone](../assets/screenshots/phone.png) · [Phone list](../assets/screenshots/phone-list.png) · [Switcher](../assets/screenshots/phone-switcher.png)

- **Three views.** The page picks one from the screen: **phone** (a small touch screen), **tablet** (a
  larger touch screen) or **desktop**. `View` in Settings sets the layout for this device (Auto, Phone,
  Tablet, Desktop); `?view=phone` in the address chooses for one load.
- **Phone.** Each session has its own group in the list. Tap a pane to open a full-width terminal. A bracket and split icon connect joined panes; standalone and floating panes have no bracket. Status dots share one column on the right. Fold a session to see its status summary.
  Search by session, window, or terminal name. Tap a matching pane to open that exact terminal.
  **View only** and **Settings** are at the bottom. Back returns to the list. Reloading while in **Sessions** keeps the list open.
  The overlapping-squares **Tabs** button beside **View only** opens the tab overview. Each card shows a terminal preview and a caption. For windows with multiple panes, the caption shows a split icon followed by the pane names on one line. Single-pane cards show a custom window name or fall back to the pane name. Each dot selects a session, and the icon beside the session title identifies the host as local or remote.
  Tap the pane count in the top bar to switch panes in the current tab or choose **Split right** or **Split below**. Swipe sideways on the terminal to change panes, or on the header to change tabs. Swiping past the last pane creates a split when changes are enabled.
  The status indicator sits beside the pane name. The subtitle shows the host and session. Open the pane picker and select **Manage pane** to rename, move, float, dock, minimize, restore, or close a pane. To rename or close a session, go back to Sessions and select Edit. Selecting a pane also changes Rex's focus unless **View only** is on.
- **Tablet and desktop.** The navigator shows the host you are browsing. Above the console, the terminal name and status appear above its host and session. Live details and listening ports appear beside the subtitle when available. Tabs and split panes share the same console frame. On a tablet, the list starts open on the left and can be collapsed.
- **Split windows and floating panes (tablet and desktop).** A Rex window with several panes is drawn as Rex lays it out
  when every pane can be read at its size (at least 9 px text, at most 8 terminals); otherwise one pane at
  a time, switched with the tabs. The focused pane (accent header) takes typing; click another to focus
  it, or press **Ctrl+Alt+arrow**. **⤢** in a pane's header (or a double-click) enlarges it; select **⊞ → Show the split** in the tab row to return. While a tablet's keyboard is open the split may show one pane; it returns when the keyboard closes. Drag a border to resize a split; drag a tiled pane's header onto another pane's edges to move,
  onto its centre to swap (or press **Ctrl+Alt+Shift+arrow**), or onto another tab to move it there; drag tabs in
  the tab bar to reorder windows. Floating panes draw in Rex's stacking order above the split: click to raise,
  drag the header to move, drag the bottom-right corner handle to resize, click **—** to minimize to a chip at
  bottom-left (click the chip to restore; minimizing the focused pane moves typing to a visible one), or click **⬓** to dock. **Split right**, **Split below**,
  **Float** / **Dock**, **Minimize** / **Restore**, and **New floating pane** are under **Manage pane** beside the tabs.
  `Layout` in Settings can keep a split window to one pane at a time. Layout changes made in the page
  resize the panes they touched to their new space; a pane another client controls keeps its size.
- **Follow Rex focus (opt-in).** Off by default in Settings. When enabled, opening a pane in another
  Rex client switches this page to that pane unless you typed or pasted within the last second (in which case
  the page stays put and shows a notice).
- **Sessions and terminals.** If no sessions exist, select **Create a session**. If sessions already exist, select **Find a terminal** to search the list. **New session** creates another session. Each session lists its terminals.
  On desktop and tablet, each terminal has one sidebar row. A bracket with a small two-pane icon links rows that share a split. Standalone rows have no bracket.
  Select a terminal row to open its pane. Use the **+** on a session row to add a terminal to that session.
  On desktop, hover over or keyboard-focus a session or pane row to reach its pencil and trash buttons.
  On phone and tablet, select **Edit** beside **Sessions** to show both buttons beside each visible
  session and terminal. Expand a folded session to reach its terminals. Select **Done** to return to browsing.
  The trash buttons ask for confirmation. Closing a session ends the programs in all its panes.
  On a narrow desktop window, use the sidebar button to open the list. Use **All tabs** when the tab strip overflows.
  If a joined window shows only one pane, use the split options in the tab strip to see why.
  Reloading a browser tab restores that tab's terminal, independently of other tabs on the same host.
- **Drag a tab into a split.** Open Editor. Drag the Build tab onto the right edge of Editor until **Split right** appears. Release to move Build beside Editor. The two tabs now share a two-pane icon and an outline. The highlight shows which pane receives input.
  The [split preview](../assets/screenshots/split-preview.png) marks the target. The other three edges also accept drops. Drag along the tab strip to reorder whole Rex windows. The marker appears at the destination window's boundary. Press Escape to cancel.
  A drop moves an existing terminal within its session. It does not start a shell. Use the wterm renderer and Auto layout for live splits.
- **Physical keyboard.** Focus a terminal before typing. Press **F6** to move between the terminal and **Tools**.
  Tab and Escape go to the terminal when it has focus. In **Tools**, use the left and right arrow keys to change categories. Press Tab to reach the actions or Escape to close Tools.
  To send F6 to the terminal, open **Tools → Terminal → Key combinations** and select **F6**.
  If the browser takes a shortcut such as Ctrl+W, open the same row. Select **Ctrl**, focus the terminal, then press W.
  Ctrl+C copies selected terminal text. Without a selection, it interrupts the program. You can also use Cmd+C or Ctrl+Shift+C to copy a selection.
  Use Cmd+V on Mac or Ctrl+V on other platforms to paste. Ctrl+Shift+V also pastes. Multiline paste uses the same confirmation as the menu.
  If clipboard access is unavailable, use **Copy text** or the **Paste** dialog. In **Copy text**, select the first and last lines of a range, then copy the selection. Search fields and dialogs keep their normal shortcuts.
- **Typing on a phone.** Tap the terminal to show the keyboard. The key row has Esc, Tab, Return, Control, and Option. Tap the **Key combinations** icon to show navigation keys and modifiers. Tap **×** above the keyboard button to return to the main row. Use the phone keyboard for punctuation and for Return while extra keys are open. For paste, open **Tools → Clipboard**. Choose **⌃ Control**, **⌥ Option (Alt)**, **⇧ Shift**, or **⌘ Command (Meta)**, then type on your keyboard. The modifiers clear after one key. In the main row, drag from the center of the joystick to send an arrow key. Hold to repeat. The keyboard button on the right hides or shows the keyboard in either view.
- **Find in this pane.** Open **Tools → Find in this pane**. Enter exact, case-sensitive text and use **Next** or **Previous**.
  The dialog names the pane and shows which rows it searched. It uses output retained in this browser, not the entire server history.
  Select **Search older rows** for earlier output. New output freezes the displayed matches. Select **Restart at newest rows** to search the new output.
  The query never goes to the shell. Terminal Ctrl+F is unchanged.
- **Scrolling.** Drag to scroll back through history. Over a full-screen program (an editor, a pager, a
  coding agent) a drag or the mouse wheel scrolls inside that program. Typing returns to the newest output.
- **Size.** Rex owns the terminal's size, and every client shares it. On a touch screen the page asks Rex
  to fit the terminal to your screen ("Fit Rex to this screen" in Settings); elsewhere it shrinks the
  text to fit instead. **+/−** in Settings changes the text size.
- **Pane status.** The session list and tab strip use a spinner for **Working**, amber for **Needs input**, red for **Failed**, and green for **Passed** or **Done**. Hover over a pane for its status; screen readers announce it with the pane name. Fold a session to see counts across its panes.
  **Done** means the program reported completion. **Passed** requires a confirmed exit code of zero. A nonzero exit code means **Failed**. If no status or result is known, the pane has no job indicator. A quiet terminal is not proof that a job finished.
  rweb uses the exit of the program Rex started in the pane, not every command typed into an interactive shell. It cannot recover an exit it missed while disconnected. To keep a build's result visible, run it as its own pane, for example `rex run --keep-open --label Build -- make check`.
- **Needs attention.** Select **Needs attention** in the sidebar to see programs that report blocked or error status. A process exit changes its pane indicator, not the program-status notification count.
  The filter appears only when a pane needs attention; its place in the list stays empty otherwise, so the rows never move under your finger. Each row names the terminal and reason. Selecting it opens the pane without starting to type into it. If the last item clears while the filter is open, select **Show all sessions** to return.
  Folded sessions show a count. The page title counts only blocked and failed programs, not bells or notifications.
  Typing, reading the prompt, or dismissing a notification does not resolve a blocked status. Rex must report that it changed.
  The bridge reads current program status after startup and reconnect. While status is pending or incomplete, the [attention list](../assets/screenshots/attention.png) says so. This check does not replay sounds or notifications.
  Use **Settings → Notifications** for live alert sound and browser notifications.
- **[Tools](../assets/screenshots/menu.png)** has **Clipboard**, **Files**, and **Terminal** tabs. **Find in this pane** and **Settings** are available from every tab.
- **[Settings](../assets/screenshots/settings.png).** Open Settings from the sidebar or **Tools**. Under Workspace, select the view and text size. On tablet and desktop, use Layout to select one pane at a time. Select **Follow Rex** to use the Rex theme, or choose a preset such as [Merino Light](../assets/screenshots/desktop-light.png).
  Use Notifications for alert sounds and browser notifications. Terminal contains input, sizing, focus, and renderer controls. **Wheel speed** offers Slow (the default), Normal, and Fast for scrolling through terminal history in either renderer. Programs that handle wheel input use the renderer's normal mouse behavior.
  Under Connection, set **Host alias** to distinguish machines in the workspace header and browser title.
  The alias stays in this browser. It does not change the server address, connection, or permissions.
- **Pasting.** A paste reaches the program as a paste, with unexpected control characters stripped in both
  the browser and bridge (all C0 controls except Tab, LF, and CR, plus DEL, C1 controls `U+0080..U+009F`,
  and Unicode BiDi override/isolate characters; ordinary Unicode text is preserved), so pasted text cannot
  escape bracketed paste or hide invisible submit/editing controls. Text a phone keyboard inserts in one go
  (its clipboard suggestion, say) is treated as a paste too. If the text has several lines and the program
  has not turned on bracketed paste (plain `sh`, an old shell, some REPLs), each line would run as it
  arrives, so the page previews the full text (up to the 32 KB paste limit, with CR normalized to LF so
  carriage returns cannot disguise lines) and asks first (the page goes by what the program announced: a
  program that claims bracketed paste and does not handle it is not caught). "Text copied in
  the terminal" shows what a program put on the clipboard, without control characters; any program can
  set it.
- **Terminal links.** Clicking an `http:` or `https:` hyperlink printed by a program (OSC 8) opens a
  confirmation dialog showing the full destination URL before opening it in a new tab.
- **Reconnecting.** Behind Tailscale it is automatic: after sleep or a network change the page reconnects
  and redraws. Through an SSH tunnel the page shows **Disconnected** and waits for you to tap
  **Reconnect** (section 7). The phone session list also provides recovery controls.
  When a secondary pane loses its connection, its output stays visible with a paused indicator until fresh output arrives.
  Reconnect a paused SSH pane explicitly. The page does not replay commands or pastes from a disconnected session.
  An open dialog keeps its draft and can be confirmed once the terminal is back. Files you picked while away upload then. **View only** stays on in that tab.
  When a remote host goes offline, its terminal stays on screen and reopens when the host returns.

## 10. File transfer (off by default)

Open the target pane first. In **Tools → Files**, select **Download a file…** to browse from its folder, or **Upload files…** to choose files on your device. These actions require write access and the corresponding server options.

`--enable-file-transfer` (added to `rweb tailscale` or `rweb ssh`) lets the page download any file your
user can read (through Rex; the picker accepts POSIX paths and Windows drive paths `C:\...` and refuses
UNC paths `\\...`/`//...`), and with `--upload-dir DIR` upload into that one folder. rweb makes the
folder private if it is missing (`0700` on Unix; protected owner/`SYSTEM`/`Administrators` NTFS DACL with
a Medium integrity label on Windows). It must be yours, closed to other users and on a trusted local disk,
and the folders above it must pass the checks in section 12 ("Files and folders rweb checks"). Uploaded
files never replace an existing one (duplicates number up to `name (99).ext`, then fall back to a random
suffix; names starting with `-` or Windows reserved device names are prefixed with `_`), and their quoted
path (POSIX single-quoted on Unix, PowerShell single-quoted on Windows) is pasted at the prompt of the
terminal you chose them for. If you switch terminals or turn on "View only" before an upload starts, it is
refused; if you switch, turn read-only, or lose the WebSocket while bytes are already uploading, the
in-flight file finishes saving to the upload folder without pasting its path into any terminal (and queued
files are dropped with a notice). A file appears in the folder only when all of it has
arrived and is on disk; until then it is in `.rweb-partial/` inside the folder, which is rweb's own (what
a stopped rweb left there is removed at the next start; do not keep files in it). `--max-transfer-mb N`
limits the size (default 256). Turn it on only if you want the browser to have that reach. Design and
limits: [file-transfer.md](file-transfer.md) (in the source repository).

## 11. Upgrade, roll back, stop or remove

**Knowing when to upgrade.** Once a day, starting 10 minutes after it starts, rweb asks GitHub's API for
its latest release (one HTTPS request to `api.github.com`, given up after 10 seconds; only the version is
read; it follows no redirect). When a newer version is out it says so once in its log, puts a dot on **Tools**, and adds an item in Settings, "rweb X.Y.Z is available", that opens the release notes, and `rweb doctor` reports it with the
upgrade command for how rweb was installed. It never downloads or installs anything. What GitHub learns
from it: this machine's address, that it runs rweb, and which version. To turn it off, start rweb with
`--no-update-check`: add it to `ExecStart` or the LaunchAgent's `ProgramArguments`; for the AUR unit,
`systemctl --user edit --full rweb`; with Homebrew, run rweb from your own service (section 5 or 6)
instead of `brew services`.

The update check compares release versions, not source revisions. To update a source build, rebuild the checkout as in section 2, then restart the service with the new binary. For a packaged release, read [CHANGELOG.md](../CHANGELOG.md), then:

- **Homebrew:** `brew upgrade rweb && brew services restart rweb`.
- **AUR:** upgrade `rweb-bin` with your helper (`yay -Syu rweb-bin`), then `systemctl --user restart rweb`.
- **winget (Windows):** stop `rweb.exe`, run `winget upgrade lexlapax.rweb`, and start `rweb.exe` again.
- **Archive:** install the new archive over `~/.local/bin/rweb` as in section 2, signature first (keep the
  old binary if you may want it back), then `systemctl --user restart rweb` on Linux or
  `launchctl kickstart -k "gui/$(id -u)/local.rweb"` on macOS. On Windows, stop `rweb.exe`, verify and
  unpack the new `.zip` over your `rweb.exe` folder (section 2), and start `rweb.exe` again.

`rweb doctor` names the command for how this rweb was installed. Restarting rweb does not touch your Rex
sessions; pages behind Tailscale reconnect by themselves, and a page through an SSH tunnel waits for a
tap on Reconnect. The Serve entry, the secret and the token stay as they are.

**Notes for older releases.** No configuration change was needed for 0.5.0. For changes by release, see the [changelog](../CHANGELOG.md).

**Upgrading to 0.4.1.** Nothing to change: upgrade and restart rweb. The phone key bar no longer presses
a key when you swipe across it, and holding `Shift`, `Ctrl` or `Alt` while tapping another key sends the
chord. rweb now speaks Rex API revisions 18 to 31.

**Upgrading to 0.4.0.** On Linux and macOS, options, secrets, tokens, and Serve entries stay the same;
upgrade and restart rweb. New in 0.4.0: native Windows x64 (`rweb.exe`), cross-session waiting-for-input
alerts (badges, top-anchored toasts with an `Open` button, synthesized alert chime, opt-in browser
notifications), Rex-matching desktop layout with live theme sync (`Follow Rex`), OSC 8 link confirmation
dialogs, paste control/BiDi stripping, and `Umask` 63 in `contrib/launchd/local.rweb.plist`. One stricter
check on Linux: **OverlayFS is no longer accepted** for `<config>`, `--upload-dir`, `--listen-unix`, or
`--tailscale`; if you ran rweb inside a container or overlay root with any of those on OverlayFS, point
them at a local filesystem (such as ext4, xfs, btrfs, or tmpfs) with `--config-dir` / `--upload-dir`.

**Upgrading to 0.3.1.** No configuration change was needed.

**Upgrading to 0.3.0.** Nothing to change: the options, files and Serve entry are the same as in 0.2.0.
New: rweb asks GitHub once a day whether a newer release is out (above); add `--no-update-check` to the
service's command to turn that off. `rweb doctor` checks a setup. A page reached over plain HTTP behind
Tailscale Serve, or on another port, can no longer open a terminal: open rweb at the `https://` address
`rweb tailscale` printed, as before.

**Upgrading to 0.2.0.** Nothing to change: the options, files and Serve entry are the same as in 0.1.1.
It speaks Rex API revisions 18 to 24, so it works with Rex 0.1.0-preview.25 at its own revision and still
with older servers.

**Upgrading to 0.1.1.** A service that starts rweb with the 0.1.0 options (`--listen-unix`,
`--listen-tcp`, `--owner-from-tailscale`, `--backend-secret-file`, `--token-file` and the rest) keeps
working: they are all still there (section 13). You can move to `rweb tailscale` or `rweb ssh` when it
suits you; on Linux and macOS `rweb tailscale` uses the same socket, port and secret file as the 0.1.0
guide did, so the Serve entry stays valid. What 0.1.1 refuses that 0.1.0 accepted, each with a message
that names what to fix (section 12):

- A token shorter than 32 characters, in a token file or with `--token` (0.1.0 accepted 16), or one with
  characters other than letters, digits, `-` and `_`. A token made as the 0.1.0 guide said is long enough.
- `--owner` without `--allow-host`.
- A secret file, token file, upload folder, socket folder or `tailscale` program that another user could
  change or replace. In particular: a folder above it that its group can write to (no group is trusted
  any more, not even a group that holds only you; `chmod g-w` the folder), and a network disk or a disk a
  user mounted (move rweb's files to a local disk with `--config-dir`, or name local paths).
- A `--listen-unix` path that is not absolute.

What 0.1.1 does differently:

- rweb no longer exits when Tailscale or Rex is not up at start. It keeps its socket or port and asks
  again, so a service no longer restarts in a loop at boot.
- Through an SSH tunnel: sign in with the token form at `/` and use the `/s/<id>/` address it leads to
  (section 7); after a drop the page waits for a tap on Reconnect; the documented setup is a unix socket
  on the Rex machine, not a port. A `--listen-tcp` port with a token still works and prints a warning.
- `tailscale` must be in one of the places section 4 lists, or named with `--tailscale`.

**Rollback.** Stop the service and replace its binary with the previous source build or a verified release archive. Restart the same service. Rolling back to the signed 0.6.0 archive also restores that release's UI.

To stop rweb for good, or for a long time, remove what points at it as well as rweb itself, so nothing
keeps sending your requests to a port or socket nobody serves:

```sh
tailscale serve --https=12443 off                          # the Serve entry (use your port; Linux: sudo)
systemctl --user disable --now rweb                        # Linux
sudo loginctl disable-linger "$USER"                       # Linux, if nothing else needs it
launchctl bootout "gui/$(id -u)/local.rweb"                # macOS
rm ~/Library/LaunchAgents/local.rweb.plist                 # macOS
rm -f ~/.config/rweb/backend-secret ~/.config/rweb/token   # the secret and the token
rm -rf ~/.config/rweb/run                                  # macOS: the folder of rweb ssh's socket
rm ~/.local/bin/rweb
```

Installed with Homebrew: `brew services stop rweb && brew uninstall rweb` in place of the service and
binary lines (`brew untap lexlapax/rweb` too, when nothing else comes from it). From the AUR:
`systemctl --user disable --now rweb` and `sudo pacman -R rweb-bin`. The Serve entry and the files in
`~/.config/rweb` are removed as above either way. On Windows (PowerShell): stop `rweb.exe` (and remove
any Task Scheduler entry), run `tailscale serve --https=12443 off`, uninstall `winget uninstall lexlapax.rweb`
(if installed with winget), and delete `%LOCALAPPDATA%\rweb` (which holds the secret/token and, if you
unpacked the archive there, `rweb.exe`).

`tailscale serve --https=12443 off` removes only that entry; `tailscale serve reset` removes every Serve
entry on the machine, rweb's or not. When you have only tried rweb in a terminal, stop it with Ctrl-C and
remove the Serve entry the same way, or set up the service from section 5 or 6.

## 12. Troubleshooting

Start with `rweb doctor`. It checks a setup the way `rweb tailscale` would use it (`rweb doctor ssh` for
an SSH tunnel; add the options you start rweb with, such as `--config-dir`) and says what to fix: Rex
(running, answering, an API revision rweb speaks), the backend secret or token file and the upload folder
(the same checks as at startup), whether a bridge is listening (on TCP ports it sends an HTTP probe and
checks for rweb's security headers, so another program on the port fails instead of looking like rweb), and for Tailscale whether it is signed
in, has HTTPS certificates on, and has a Serve entry that forwards to this bridge with Funnel off. Last, it
asks GitHub whether a newer rweb is released, as the bridge does once a day (section 11), and says how to
upgrade this one. `--no-update-check` skips the release check. Its 10-second deadline includes DNS
resolution on macOS. The doctor changes nothing and exits 1 when a check fails. A file rweb makes at its first start is a note, not a
failure. It never prints the backend secret or the token.

```
$ rweb doctor
rweb doctor: checking rweb tailscale (rweb 0.6.0)
  ok    Rex answers at /run/user/1000/rex/server.sock, API revision 31 (rweb speaks 18 to 31)
  ok    a bridge is listening on unix:/run/user/1000/rweb/bridge.sock
  ok    Tailscale: box.example.ts.net, signed in as you@example.com (/usr/bin/tailscale)
  ok    Tailscale: HTTPS certificates are on
  FAIL  Tailscale Serve: nothing forwards to this bridge
        if Tailscale Serve is not set up for rweb yet, run this once:
        sudo tailscale serve --bg --https=12443 unix:/run/user/1000/rweb/bridge.sock
        …
  ok    rweb 0.6.0 is the latest release
rweb doctor: 5 passed, 0 notes, 1 failed
```

Logs: `journalctl --user -u rweb -n 50` (Linux service, the AUR's included), `~/Library/Logs/rweb.log`
(macOS LaunchAgent), `$(brew --prefix)/var/log/rweb.log` (`brew services`, on macOS and Linux).
When rweb refuses to start, its message names what is wrong and, for a file or folder, ends with a
`Fix:` line holding the command or change that puts it right. Run it and start rweb again; a second
message means a second thing to fix.

| You see | Why, and what to do |
| --- | --- |
| A message about a file or folder (the token file, the backend secret, the upload folder, the socket's folder, the `tailscale` program, or a folder above one of them), with a `Fix:` line | Another user could read, change or replace it: it is too open, not yours, a link where rweb follows none, has an access list entry for someone else, or is on a disk rweb does not trust. Do what the `Fix:` line says. The rules are below. |
| `… is on a network disk` (or a FUSE filesystem, Linux OverlayFS, a disk image, a disk a user mounted, or a non-fixed/non-NTFS/`subst` Windows drive) | rweb keeps its files only on trusted local disks. `rweb tailscale --config-dir /local/path` (or `rweb ssh --config-dir …`) moves them; for an upload folder or socket, name a local path. |
| `Rex is not running: …` | rweb found no Rex socket, or nothing answers on it. rweb keeps running and asks again; start Rex, or pass `--rex-socket PATH` if the socket is elsewhere. Local-only and saved-label setups wait for local Rex. Explicit remote addresses do not require local Rex to be up. |
| The page never loads right after rweb started | The same: rweb holds its socket or port but answers nothing until Rex is up. Check the log. |
| `the socket … is served by another user` | The Rex socket rweb found does not belong to your user: rweb refuses it. Check `--rex-socket` and `XDG_RUNTIME_DIR`. |
| `Rex … speaks an API revision this rweb does not` | Rex is newer or older than this rweb supports (`rweb --version` shows the range): update rweb or Rex. |
| `this node is a tagged Tailscale device` | Use `--owner` and `--allow-host` (section 4, tagged machines). |
| `cannot find the tailscale program …` or `there is no tailscale program at …` | Tailscale is not where rweb looks (section 4): install it, or pass `--tailscale /absolute/path`. |
| A message about `the tailscale program` with a `Fix:` line | That program, or a folder above it, can be changed by another account. rweb does not try the other install locations after a refusal: fix that one, or pass `--tailscale` with another. |
| `cannot read this node's Tailscale …` | Tailscale is down, or not signed in. rweb keeps running and asks again; start Tailscale or sign in. |
| The page stops loading and the log says `this node's Tailscale addresses have not been confirmed …` | Tailscale has not answered rweb for two and a half minutes, so rweb cannot tell a request from this machine itself and refuses all until it answers. Start Tailscale or sign in; rweb carries on by itself. |
| `rweb knows none of this node's Tailscale addresses` | Pass them with `--own-address IP` (from `tailscale ip`). |
| `--owner needs --allow-host NAME` | Add `--allow-host <machine>.<tailnet>.ts.net` (section 4, tagged machines). |
| `--token: must be at least 32 characters …` | Use `rweb ssh`, which makes a token file, instead of `--token` (tokens must be 32 to 256 URL-safe characters). |
| A token file that `is too short`, `is too long` or `holds characters other than …` | A token is 32 to 256 letters, digits, `-` and `_`. Remove the file and start `rweb ssh` again: it makes a new one. |
| `another program is already listening on …` | Another rweb is running, or another program holds the port: stop it, or choose another port (`--port N`) or socket. |
| `… is too long for a unix socket` | A unix socket's path may be about 100 characters. Choose a shorter `--config-dir` (macOS `rweb ssh`) or `--listen-unix` path. |
| `… exists and is not a socket` | Something else sits at the socket's path; rweb never replaces it. Move it away. |
| `HOME is not set …` | rweb cannot tell where `<config>` is: set `HOME` or pass `--config-dir PATH`. |
| `made a random token; it is not shown …` | `--random-token` (or `--listen-tcp` with no access rule) shows its address only in a terminal, never in a log. Use `rweb ssh`. |
| The page keeps reconnecting while others work | rweb accepts up to 64 viewer WebSockets. Each extra visible pane in a live split uses another socket. If the bridge returns 503 "too many viewers", close unused tabs or switch to one pane at a time. |
| 403 from your phone through Tailscale | The phone is signed in to a different Tailscale account, or is a tagged or shared device; or you opened the page on the Rex machine itself (use another device). The log line `refused: …` says which. |
| The token form says "Wrong token" | Paste the whole contents of the token file (section 7), with nothing added. |
| 429, or the form says "Too many attempts" | More than 10 wrong direct token attempts (or 30 wrong cookies) were tried in a minute. Wait a minute (valid existing session cookies keep working during a direct-token lockout). |
| **Disconnected**, with a Reconnect button (SSH tunnel) | The tunnel dropped. Start it again, then tap Reconnect (section 7). |
| 404 for everything (macOS, Tailscale) | Serve does not point at the current secret: run the `tailscale serve` line rweb printed again. |
| The browser cannot connect at all | Tailscale: `tailscale serve status` on the Rex machine. SSH: is the tunnel still open? |
| Sessions do not appear | rweb cannot reach Rex, or Rex refused its API revision: check the log and `rweb --version`. |
| Typing does nothing | View only is on (sidebar or Settings), or rweb runs with `--observe-only`. |
| The page loads but never connects, and the log says `refused: bad Origin` | The page was opened at another address than the one rweb serves: over `http://` behind Tailscale, on another port, or through another name. Open the `https://` address `rweb tailscale` printed (or, for a tunnel, the `http://127.0.0.1:<port>/` one). |
| A dot on Tools | A newer rweb is released: Settings → "rweb X.Y.Z is available" opens its notes; section 11 says how to upgrade. |
| `rweb doctor` notes `could not ask GitHub for rweb's latest release` | This machine could not reach `api.github.com` (offline, a proxy, a firewall). A note, not a failure; `--no-update-check` leaves the check out. |
| `brew install rweb` will not load the formula | Homebrew loads a third-party tap's formulae only once the tap is trusted: `brew trust lexlapax/rweb`, then install again. |

**Files and folders rweb checks.** The backend secret, the token file, the upload folder, the unix
socket's folder and the `tailscale` program must be such that no other account could change them. The
rules:

- **The item itself.** A secret or token is a regular file of yours, mode `0600`. The upload folder and
  the socket's folder are yours, mode `0700`. None of them may be a link. The `tailscale` program is
  root's or yours and not writable by anyone else.
- **Every folder above it**, up to `/`, belongs to you or root and is not writable by others (a sticky
  folder such as `/tmp` is fine).
- **No group is trusted.** A folder or program its group can write to is refused, even when that group
  holds only you: who is in a group cannot be known for certain. The one exception is macOS's `admin`
  group, whose members can become root anyway, and only for folders above an item and for programs; a
  secret, token, upload folder or socket folder may be open to no group at all.
- **Access control lists count too.** An entry that lets another user or a group change one of these (or
  read a private one) is refused, including default ACLs on Linux (`system.posix_acl_default`) and
  extended-attribute ACLs on macOS; entries that only deny (such as macOS's default on your home folder)
  are fine.
- **Local disks only.** Network file systems (NFS, SMB), FUSE, Linux OverlayFS, a disk image, a disk a
  user mounted, a volume that ignores ownership, and a filesystem rweb does not know are refused: on those,
  someone else decides who owns and reads the files. If your home folder is on a network disk or OverlayFS,
  use `--config-dir`.
- **Links.** A link on the path is followed only when root or you own it and the folder it sits in has
  passed the checks; the walk continues from where it leads (so macOS's `/tmp` and `/var` work). The item
  itself is opened without following a link and checked on what was opened.
- **On Windows (NTFS).** Every checked path must sit on a local fixed ACL-capable NTFS volume (`DRIVE_FIXED`
  + `FILE_PERSISTENT_ACLS`, no `subst` drives, no reparse points, and no reserved DOS device names). Secret
  files and private folders are created with protected owner/`SYSTEM`/`Administrators`-only DACLs
  (`D:P(...)`) and Medium mandatory integrity labels (`S:(ML;;NWNRNX;;;ME)`), rejecting permissive
  inherit-only ACEs; `TrustedInstaller` is additionally allowed on ancestor folders and `tailscale.exe`.

rweb also checks that the Rex endpoint it connects to is served by your own user (peer UID on Unix sockets;
on Windows named pipes, both the pipe's kernel object owner SID and the server process SID).

## 13. Advanced: every option

`rweb tailscale` and `rweb ssh` are the supported setups. Everything they set can also be given by hand,
for unusual setups and for services written for rweb 0.1.0; these options still work, alone or added to
a command (an option given overrides what the command would set). `rweb --help` is the full list.

What the two commands are equal to:

```sh
# rweb tailscale, Linux
rweb --listen-unix "$XDG_RUNTIME_DIR/rweb/bridge.sock" --owner-from-tailscale
# rweb tailscale, macOS (rweb tailscale also makes the secret file)
rweb --listen-tcp 7695 --owner-from-tailscale --backend-secret-file ~/.config/rweb/backend-secret
# rweb tailscale, Windows (rweb.exe tailscale also makes the secret file)
rweb.exe --listen-tcp 7695 --owner-from-tailscale --backend-secret-file "$env:LOCALAPPDATA\rweb\backend-secret"
# rweb ssh, Linux (rweb ssh also makes the token file; macOS: ~/.config/rweb/run/ssh.sock)
rweb --listen-unix "$XDG_RUNTIME_DIR/rweb/ssh.sock" --allow-peer-uid self --token-file ~/.config/rweb/token
# rweb ssh, Windows (single-user machines only; default allowed hosts cover ports 7696 and 7700)
rweb.exe --listen-tcp 7696 --token-file "$env:LOCALAPPDATA\rweb\token"
```

With the options alone, rweb makes no secret or token: a file you name must exist, be yours, private
(`0600` on Unix or protected NTFS DACL on Windows) and hold 32 to 256 letters, digits, `-` or `_`.

- **Where it listens.** `--listen-unix PATH` (Linux/macOS only, absolute; the socket is made `0600` in a
  `0700` folder of yours) or `--listen-tcp PORT` (loopback only, `127.0.0.1` and `::1`; `0` picks a port).
  A port is free while rweb is not running, so on a machine with other accounts prefer a socket.
- **Who gets in.** `--owner-from-tailscale`, or `--owner LOGIN` with `--allow-host NAME`; or
  `--token-file PATH` (absolute). `--allow-peer-uid N|self` (Linux/macOS only) says which local users may
  connect to a unix socket (default: root, which is `tailscaled`; `rweb ssh` sets `self`).
  `--backend-secret-file PATH` (absolute) is needed with an owner rule on a TCP port. `--own-address IP`
  names this machine's Tailscale addresses when rweb should not ask `tailscale ip` (it asks at start and
  every minute after).
- **Additional Rex hosts.** Use `--rex-host NAME=SPEC` to configure hosts at startup or `--enable-host-management` to add SSH hosts and remove remote hosts in the browser. See [Several machines](#8-several-machines) for addresses, saved labels, and the browser controls.
- **Rex and Tailscale.** `--rex-socket PATH` (absolute path, or `\\.\pipe\...` / `npipe://...` on Windows),
  `--tailscale PATH` (absolute).
- **What the page may do.** `--observe-only`, `--history-lines N` (default 1000),
  `--enable-file-transfer`, `--upload-dir PATH`, `--max-transfer-mb N` (section 10).
- **Diagnostics.** `--enable-lab`, `--debug-input` (logs what browsers send, typed text included).
- **The update check.** `--no-update-check`: rweb does not ask GitHub, once a day, whether a newer rweb is
  released (section 11), and `rweb doctor` leaves that check out.
- **For tests only, never in a service.** `--token TOKEN` (visible in the process list), `--random-token`
  (a token for one run, shown only in a terminal), `--allow-own-address` and
  `--allow-forgeable-loopback-identity` (each removes a protection; `rweb --help` says which).

A token on a loopback port (`--listen-tcp 7700 --token-file …` with
`ssh -L 127.0.0.1:7700:127.0.0.1:7700`) still works, and rweb holds the port from the moment it starts,
but the port is free while rweb is not running: use it only on a Rex machine where you are the only
account. rweb prints a warning when it runs that way.
