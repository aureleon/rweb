# Agent context map

Last updated 2026-12-10. The macOS update deadline and upstream intake are on main. The latest release is 0.6.0.
Read first; load linked context lazily. Keep this file short: the handoff and where things are. Durable
evidence goes in `docs/`; Git history holds what happened. This repository is public: nothing about the
owner's machines, tailnet, accounts or private repositories goes here (AGENTS.md). Operational detail
(machines, deployment, signing and package-upload credentials) is kept in the owner's private
`setup-repo`, not here.

## Where things are

| What | Where |
|---|---|
| Plan, phases, owner's decisions, open items | [docs/PLAN.md](../docs/PLAN.md) ("Open items") |
| The 0.6.0 plan | [docs/plan-0.6.0.md](../docs/plan-0.6.0.md) |
| 0.5.0 split layout and three views: design, steps, results | [docs/split-layout.md](../docs/split-layout.md) |
| How the bridge is built | [docs/architecture.md](../docs/architecture.md) |
| Users' install, setup and troubleshooting | [docs/user-guide.md](../docs/user-guide.md) |
| Security reviews (latest: the 0.6.0 surface) | `docs/security-review-*.md` ([2026-12-06-060](../docs/security-review-2026-12-06-060.md)) |
| Upstream checks after each release | [docs/upstream-check.md](../docs/upstream-check.md), the `upstream-intake` skill |
| Release and packaging | `tools/release.sh`, `tools/packaging.sh`, [packaging/README.md](../packaging/README.md) |
| Zig practice | [docs/zig-idiom-audit-2026-11-26.md](../docs/zig-idiom-audit-2026-11-26.md) |
| The owner's notes from daily use | [docs/feedback.md](../docs/feedback.md) |
| History rewrite of 2026-12-05 (old and new commit IDs) | [docs/history-rewrite-2026-12-05.md](../docs/history-rewrite-2026-12-05.md) |
| Workflow state | `python3 repostate/repostate.py status` (workflows `release`, `upstream-check`) |

## Handoff

Work is on `wt/stuck-key`, not merged or pushed. Lost releases no longer leave a key held, and input now reaches the terminal it is meant for or says why not (`tests/web/input_target_test.py`). All `tests/web` Python suites and `keys.test.mjs` passed in Chromium with emulated touch and composition; no WebKit, simulator, phone or real Rex run. In progress on the same branch: state lost on brief connection drops, then layout and scrolling.
