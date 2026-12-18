<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo/lockup.svg">
    <source media="(prefers-color-scheme: light)" srcset="assets/logo/lockup-light.svg">
    <img alt="rweb" src="assets/logo/lockup-light.svg" width="253" height="80">
  </picture>
</h1>

**A web client for [Rex](https://www.superlogical.com/rex), the terminal multiplexer, for when you are
away from your Rex machines.** Open your Rex sessions in a phone, tablet or laptop browser, answer a
waiting prompt, run a quick command, and go. Not affiliated with Superlogical.

Use the session list to see which panes are joined, or choose **Needs attention** to open a waiting prompt.
Drag a terminal tab onto a pane edge to make a split. On your phone, tap the pane count in the top bar to switch or split panes. **Tools → Find in this pane** searches retained output without typing into the shell.

<p align="center">
  <img src="assets/screenshots/desktop.png" alt="Editor and Build after dragging the Build tab to the right edge of Editor" width="650">
  &nbsp;
  <img src="assets/screenshots/phone.png" alt="Terminal with the phone touch controls" width="200">
</p>

[Workspace](assets/screenshots/workspace.png) · [Host picker on phone](assets/screenshots/phone-hosts.png) · [Phone session list](assets/screenshots/phone-list.png) · [Edit a session](assets/screenshots/edit-list.png) · [Tab switcher](assets/screenshots/phone-switcher.png) · [Tablet](assets/screenshots/tablet.png) · [Split preview](assets/screenshots/split-preview.png) · [Needs attention](assets/screenshots/attention.png) · [Light theme](assets/screenshots/desktop-light.png) · [Tools](assets/screenshots/menu.png) · [Settings](assets/screenshots/settings.png).

## What it does

- **Three views (phone, tablet, desktop):** the phone view has a grouped session list, pane pill,
  switcher with live thumbnails, swipes, touch key row with `Esc`/`^C`, `Enter` + modifiers, and arrow
  joystick. Tablet and desktop draw live splits and floating layers where the panes fit.
- **Full pane & window control:** create, rename, split, resize, move, swap and close panes; reorder tabs;
  float, raise, move, resize, minimize (to chips), restore and dock floating panes; opt-in `Follow Rex focus`
  with an active-typing guard.
- **Pane status:** see working, waiting, failed, and completed programs in the session list and tab strip. Fold a session to see counts. **Needs attention** lists reported blockers and errors separately from successful completions and transient notifications.
- **Optional file transfer:** download files from the Rex machine or upload into one private folder
  (`--enable-file-transfer`, off by default).
- **Multiple hosts:** use the sidebar host picker to browse one machine at a time. Search and Needs attention cover all configured hosts. Use SSH to a running Rex server, including over a tailnet, or select a saved SSH endpoint by label. See [Several machines](docs/user-guide.md#8-several-machines).
- **Private browser access:** use Tailscale Serve (your own Tailscale login) or an SSH tunnel (random token). Enable [browser host management](docs/user-guide.md#manage-hosts-in-the-browser) to add SSH hosts and edit or remove remote hosts in Settings.

## Quick start

Requires Rex (`0.1.0-preview.25`–`preview.27`, API revisions 18–31) on Linux (x86-64), macOS (Apple
silicon), or Windows (x86-64).

**Build and run** with Zig 0.17.1 from the repository root:

```sh
zig build -Doptimize=ReleaseSafe
./zig-out/bin/rweb tailscale
```

rweb prints the `tailscale serve` command and the HTTPS address to open on another device. To use an SSH tunnel instead, run `./zig-out/bin/rweb ssh`. On Windows, use `zig-out\bin\rweb.exe`.

The published 0.6.0 packages correspond to that release, not unreleased changes in this checkout. See the [user guide](docs/user-guide.md) for package verification, services, and connection setup.

## How it works

```mermaid
flowchart LR
  B["Phone, tablet<br/>or laptop browser"] -- "HTTPS + WebSocket" --> T["Tailscale Serve<br/>(or an SSH tunnel)"]
  T --> R["rweb<br/>authenticates & mirrors"]
  R -- "Local socket / named pipe" --> X["Local Rex"]
  R -- "Optional SSH socket forward" --> H["Remote Rex"]
```

`rweb` runs as your user next to Rex, mirrors viewed terminals into [libghostty-vt](https://ghostty.org)
so reconnecting browsers get an exact redraw, and embeds the entire web page in the binary. Details:
[docs/architecture.md](docs/architecture.md).

## Security

`rweb` never listens on the network. Behind Tailscale it accepts only your Tailscale login, refuses Funnel
and same-host requests, enforces host and `Origin` (scheme, host, port) checks, and verifies strict local
filesystem ownership/permissions/mounts for all secrets, sockets, uploads and `tailscale`. Paste input
strips control/BiDi escapes, terminal query replies are suppressed, and OSC 8 links require confirmation.

See [SECURITY.md](SECURITY.md) for the threat model, vulnerability reporting and signature verification,
and [docs/README.md](docs/README.md) for all pre-release security reviews (through
[0.6.0](docs/security-review-2026-12-06-060.md)) and the [Zig idiom audit](docs/zig-idiom-audit-2026-11-26.md).

## Building from source

Requires [Zig](https://ziglang.org) 0.17.1:

```sh
zig build -Doptimize=ReleaseSafe     # build zig-out/bin/rweb (plain `zig build` is Debug)
zig build test                        # unit tests (REX_SOCKET=<path> adds live Rex tests)
zig build web-test                    # browser logic tests (Node)
# Optional UI tests: Python, Playwright, and Chromium (RWEB_BROWSER=webkit selects WebKit).
python3 -B -m unittest discover -s tests/web -p '*_test.py'
zig build fuzz --fuzz=1M              # fuzz parsers (or tools/fuzz-long.sh for all 18 targets)
tools/release.sh [COMMIT]             # reproducible signed release archives
```

## Documentation

| | |
| --- | --- |
| [User guide](docs/user-guide.md) | Install, Tailscale / SSH setup, services, using the page, file transfer, `rweb doctor`, all options |
| [Architecture](docs/architecture.md) | Components, diagrams, request checks, browser protocol, source layout, pinned versions |
| [Changelog](CHANGELOG.md) | Unreleased changes and published release history |
| [Security policy](SECURITY.md) | Vulnerability reporting, threat model, release signature verification |
| [All documents](docs/README.md) | Security reviews, Zig audit, design plans, phase records |
| [Third-party notices](THIRD-PARTY-NOTICES.md) | Embedded libraries and licences |

## Related project

[rterm](https://github.com/lexlapax/rterm) is a sibling project exploring a terminal-first Android
client for Rex. It plans to support direct Rex connections and an optional rweb adapter.
rweb works independently in a browser and has its own releases.
See [rterm’s compatibility matrix](https://github.com/lexlapax/rterm/blob/main/docs/COMPATIBILITY.md)
for tested combinations and open questions.

## About this project

From the original maintainer, Sandeep Puri:

I built rweb for my own workflow across machines joined by Tailscale, reusing the Rex ecosystem
(`libghostty-vt`, Rex's protocols, and Zig) to keep it small and plain. If Superlogical, or anyone else,
comes up with something better, I may pause or stop work on it.

I built it with AI coding assistants rather than writing each line by hand: Anthropic's Claude,
OpenAI's Codex and Google's Antigravity wrote, tested and reviewed the code and helped prepare the
releases, under my direction. The design decisions and the responsibility for the result are mine, and
[docs/README.md](docs/README.md) lists the reviews and checks it went through.

rweb is a one-person project: pull requests are not taken, forks are welcome, and issues are for bug
reports only (see [CONTRIBUTING.md](CONTRIBUTING.md)). Thank you to Superlogical for Rex (rweb does not
use Rex's logo, by Superlogical's request).

Maintainer: Sandeep Puri <lexlapax@gmail.com> · [MIT Licence](LICENSE).
