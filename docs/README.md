# rweb documents

## Using rweb

- [User guide](user-guide.md): build from source, connect through Tailscale or SSH, configure a service, and troubleshoot with `rweb doctor`. The signed 0.6.0 archives and packages do not include the current UI changes.
- [Using the page](user-guide.md#9-using-the-page): find a terminal, join tabs into a split, open a pane that needs attention, and search its output. See the [desktop](../assets/screenshots/desktop.png), [tablet](../assets/screenshots/tablet.png), and [phone](../assets/screenshots/phone.png) views.
- [Changelog](../CHANGELOG.md): what changed in each version.
- [Security policy](../SECURITY.md): private vulnerability reporting, supported versions, threat model and release verification.
- [Licence](../LICENSE): MIT.
- [Third-party notices](../THIRD-PARTY-NOTICES.md): the software rweb contains or serves, with licences.
- [Contributing](../CONTRIBUTING.md): a one-person project; forks are welcome, pull requests are not taken.
- [Logo](../assets/logo/README.md): the logo's files, colours, sizes and spacing, and how its images are built.

## How it works

- [Architecture](architecture.md): components, diagrams, request checks, data and input paths, the
  browser protocol, source layout, pinned dependencies.
- [File transfer](file-transfer.md): design, limits and threat model of the optional file transfer.
- [Vendored browser code](vendored-browser-code.md): where each vendored file comes from and how
  `tools/vendor/rebuild.sh` rebuilds them byte for byte.
- [Packaging](../packaging/README.md): the Homebrew tap, AUR package, and Windows winget manifests, and how each release
  updates them.
- [Native Windows](windows.md): native Windows architecture, named-pipe transport, NTFS security checks, `.zip` packaging, and live Tailscale Serve verification (shipped in 0.4.0).
- [Split layout](split-layout.md): 0.5.0's plan and record: the three views, drawing a Rex window's splits in the browser, splitting and moving borders, and how each step was checked.
- [Plan for 0.6.0](plan-0.6.0.md): 0.6.0's analysis, steps and verification (file transfer edge cases, Zig audit leftovers, moving and floating panes, optional focus following).
- [Upstream check](upstream-check.md): what changed upstream of rweb's pins (Rex, Ghostty, Zig, the
  vendored packages), what to do about each, and the results after each release.

## Historical release reviews

These reports cover the release candidates named below, not subsequent source changes.

Before the first release: a security review of the design, then six rounds on the release candidate;
a seventh before 0.3.0; a dedicated Windows security review plus round eight before 0.4.0; and focused
reviews for the 0.5.0 split-layout surface and 0.6.0 pane/transfer changes. Each round checks findings
against the code, adds tests for every fix, and verifies candidates live on macOS, Linux, Windows, and
simulators/phones.

- [Security review](security-review-2026-11-23.md) and [security hardening](security-hardening-2026-11-23.md)
  (before Phase 4): the threat model, every finding and its fix and test.
- [Round 1](release-review-2026-11-25.md): release readiness and a security scan.
- [Round 2](security-review-2026-11-25-round2.md): a rescan and the first internal adversarial review,
  fixed by mechanism.
- [Round 3](security-review-2026-11-25-round3.md): readiness, rescan and internal review.
- [Round 4](security-review-2026-11-25-round4.md): readiness, rescan, internal review, and the live test
  on macOS and Linux from Android and iOS browsers and a phone.
- [Round 5](security-review-2026-11-26-round5.md): readiness, rescan and an internal review by variant
  (endpoints, lookups, documented procedures); the command line redesigned around `rweb tailscale` and
  `rweb ssh`; a second pass over that new code and a Zig idiom audit.
- [Round 6](security-review-2026-11-26-round6.md): readiness and rescan of the round-5 fixes and the
  upload and `tailscale` changes made after them; fixed by one question, what can change while something
  waits.
- [Round 7](security-review-2026-11-27-round7.md): the security scan and readiness review of everything
  since round 6 (0.2.0, `rweb doctor`, the update check, signing and packages) and an internal review; the
  Origin compared on scheme and port, redirects refused.
- [Windows security review](security-review-2026-12-02-windows.md): dedicated review of native Windows
  named-pipe peer checks, NTFS ACL/reparse verification, exclusive loopback binding, and Job Object
  process execution.
- [Round 8](security-review-2026-12-03-round8.md): consolidated pre-0.4.0 security audit covering paste
  control/BiDi stripping, terminal reply guards, OSC 8 link confirmation, alert toast/rate-limit
  hardening, Linux OverlayFS refusal, Windows named-pipe kernel owner SID + `NtSetInformationFile` +
  `rweb ssh` fixes, split token/cookie rate limiting, and build/release script hardening.
- [Split layout review](security-review-2026-12-05-split.md): the 0.5.0 surface: the new browser messages,
  pane sockets, the tree frame's windows and the raised connection caps.
- [0.6.0 review](security-review-2026-12-06-060.md): the 0.6.0 surface: moving/swapping panes, tab
  reordering, floating layer operations, opt-in focus following, and the upload-disconnect rule change.
- [Zig idiom audit](zig-idiom-audit-2026-11-26.md): the code against Zig's own practice, a 38-item
  checklist, and Phase B, done in 0.2.0 and after.

## Original design and research

- [Plan](PLAN.md): goal, decisions, constraints and phases.
- [Design research](design-research.md): Rex's snapshot format, libghostty-vt, browser terminals,
  Tailscale Serve identity.
- [Rex web research](rex-web-research.md): Rex's protocol, streams and API revisions.

## Test and phase records

What was built in each phase, how it was tested, and what was found: [Phase 0](phase0-result.md) (the
proof that a browser can show a live Rex terminal), [Phase 1](phase1-result.md) (Rex client library),
[Phase 2](phase2-result.md) (the bridge), [Phase 3](phase3-result.md) (the page),
[Phase 4](phase4-result.md) (security review and first deployment), [Phase 5](phase5-result.md) (release
builds). Feedback from daily use: [feedback.md](feedback.md).

### Browser workspace refresh and wheel speed

The browser fixtures used synthetic Rex sessions and terminal output. Phone and tablet checks used
viewport and touch emulation. Chromium passed 59 tests. WebKit passed 58 tests with its Chromium-only
zoom check skipped. Wheel checks send browser wheel input and measure scrollback in both renderers.
They also check repeated small deltas in wterm and modifier keys in alternate-screen mouse reports.
Node passed 73 tests. The formatter passed using Zig 0.17.0. The checks cover the browser client
and repository workflow.

```sh
RWEB_SCREENSHOTS="$screens_dir" python3 -B -m unittest discover -s tests/web -p '*_test.py'
RWEB_BROWSER=webkit RWEB_BROWSER_PATH="$webkit_runner" python3 -B -m unittest discover -s tests/web -p '*_test.py'
node --test --test-reporter=dot tests/web/keys.test.mjs
node --check src/bridge/web/app.js
node --check src/bridge/web/wterm-shim.js
zig fmt --check src build.zig tools
python3 -B repostate/repostate.py verify
```

The WebKit runner was the installed Playwright `pw_run.sh`. The public gallery uses synthetic
Chromium screenshots. The phone terminal and tablet were captured after the sample notice cleared.

### Browser-managed SSH hosts

Zig 0.17.1 passed the macOS suite (444 passed, 18 skipped). Native tests cover the private host
store, startup with Rex offline, write permissions, stable local terminal IDs, renaming an active
remote without disconnecting it, and revoking pending downloads when removing a remote or changing
its endpoint. The Linux x86-64 musl ReleaseSafe
build passed, as did the Windows x86-64 GNU ReleaseSafe build with host management disabled.
Chromium passed 65 browser tests. WebKit passed 64 with the Chromium-only zoom test skipped.
The final phone focus change also passed all 13 host tests in both browsers.
Node passed 73 keyboard and browser state tests.

```sh
zig build test --summary all
zig build
zig build -Dtarget=x86_64-linux-musl -Doptimize=ReleaseSafe
zig build -Dtarget=x86_64-windows-gnu -Doptimize=ReleaseSafe
python3 -B -m unittest discover -s tests/web -p '*_test.py'
RWEB_BROWSER=webkit RWEB_BROWSER_PATH="$webkit_runner" python3 -B -m unittest discover -s tests/web -p '*_test.py'
node --test --test-reporter=dot tests/web/keys.test.mjs
node --check src/bridge/web/app.js
zig fmt --check src build.zig tools
python3 -B repostate/repostate.py verify
```

Loopback Chromium smoke tests used the compiled bridge, temporary tokens and configuration, and
unreachable SSH destinations. They verified startup host removal across restart, renames before
and after replacing a host's endpoint, and stable routes for those renames. An endpoint change
assigned a fresh route, and session trees omitted endpoint details. Terminal behavior used
synthetic Rex fixtures and phone viewport emulation. The build supports Rex API revisions 18–31.
Live Rex and a working SSH or Tailscale endpoint remain untested.

### Phone workspace and tab overview

The browser discovery and Node commands above passed 78 tests in Chromium, 77 in WebKit
(with the Chromium-only zoom test skipped), and 73 in Node. The browser fixtures cover
phone screen restoration on reload, touch and keyboard focus, inline edit controls on phone
and tablet, the workspace picker at all three widths, and desktop split-pane interaction.
The native `zig build` passed with Rex API revisions 18–31 supported.

An `xcodebuild test` smoke test using Mobile Safari on an iPhone 17e simulator with iOS 27.0
kept the viewport scale at 1 with the New session field focused and after opening the new
terminal. Touch opened and dismissed Tabs without leaving a visible focus ring. Safari's
reload button kept Sessions visible. The browser and simulator checks used synthetic sessions.

`PYTHONPATH=tests/web python3 -B -m unittest hosts_test focus_test` verified that the Tabs title
updates its local or remote icon when switching sessions. Chromium passed all 26 tests. WebKit,
using the same browser variables above, passed 25 with the Chromium-only test skipped.

`PYTHONPATH=tests/web python3 -B -m unittest layout_test.LayoutTest.test_phone hosts_test.HostsTest.test_phone_switcher focus_test`
verified the single-line split captions and standalone window titles in the phone tab overview.
Chromium passed 15 tests, and WebKit passed 14 with the Chromium-only test skipped. A Chromium
smoke check at 320 px verified that long captions truncate visually while preserving full
accessible names, including the fallback label for unnamed panes.
