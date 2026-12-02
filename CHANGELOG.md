# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.2] - 2026-12-02

### Security

- Scoped default plugin data paths to the active Hermes profile: `__init__.py`
  forwards `HERMES_HOME` via `hermes_constants.get_hermes_home()`, and
  `src/service/config.ts` defaults `state_dir` and `transcripts.dir` to
  `${HERMES_HOME:-$HOME/.hermes}/plugin-data/hermes-telegram-talk[/transcripts]`.
- Minimized the Node subprocess environment in `__init__.py` (`_child_env`) to
  an explicit allowlist (`PATH`, `HOME`, `HERMES_HOME`, `LANG`, `LC_*`, `TZ`,
  `TMPDIR`, `SYSTEMROOT`) plus declared plugin variables resolved through
  `agent.secret_scope`, preventing unrelated parent env vars from leaking to
  Node.
- Restricted plain `http:` for `hermes.base_url` to loopback hosts
  (`127.0.0.1`, `localhost`, `::1`); non-loopback `api_server` URLs must use
  `https:` so `API_SERVER_KEY` is never sent in cleartext over the network.

## [0.1.1] - 2026-12-02

### Security

- Constrained credential-bearing service URLs in `src/service/config.ts`:
  `live.base_url` is restricted to `https://api.openai.com` and
  `telegram.api_root` is restricted to `https://api.telegram.org` (default
  port only, no credentials/query/hash); arbitrary third-party hosts are
  rejected at config load.
- Made the `initData` replay guard (`src/gate/replay-guard.ts`) fail closed on
  all read, parse, and schema validation errors (unreadable files, directory
  paths, corrupt/truncated JSON, non-object JSON, or malformed entries)
  without overwriting the existing state file; only a genuinely absent
  (`ENOENT`) file starts empty.
- Clarified network disclosures in `README.md` to cover credential-bearing
  destinations and the menu installer's unauthenticated `GET` health checks to
  `<mini_app_url>` and `<mini_app_origin>/plugins/telegram-talk/health`.

## [0.1.0] - 2026-12-01

First public release.

### Added

- Owner gate (`src/gate/`): Telegram `initData` signature verification with
  freshness and clock-skew limits, a replay guard, a short-lived launch token
  renewed during long calls, and a per-client failed-auth limiter.
- Exact-owner menu-button installer (`src/menu/`): dry run by default,
  `--status` to read, `--apply` to health-check the public Mini App and set the
  button for the owner's chat only, `--remove` to clear it.
- Mini App call surface (`web/`): one-tap voice call over WebRTC with the
  OpenAI key kept server-side, call state, waveform and orb visualizers with a
  curated accent color selector (Green default, Cyan, Amber, Violet, Coral,
  White; persisted safely in `localStorage`), and media-session controls.
- Delegation to the Hermes `api_server`: one Hermes session per call, newer
  requests supersede older ones, turns that outlast the call finish in the
  background and post to the owner's chat, a spoken notice when the agent is
  waiting on an approval (granted only in the Hermes chat, never by voice),
  and a wrap-up turn after the call that posts a recap.
- Per-call transcripts (append-only, private file modes): what was said on
  the call, plus what the service posted to the owner's chat afterwards.
- Fakes-only test suite (no network, no vendor keys), a scripted demo of a
  whole call against the same kind of fakes (`npm run demo`), and GitHub
  Actions CI on Node 24 and 26, with a PII/secret scan and gitleaks.
- Hermes plugin packaging: `plugin.yaml` (`requires_hermes: ">=0.21.5"`), a
  stdlib-only `__init__.py` shim resolving declared variables via Hermes's
  `agent.secret_scope` and adding `hermes telegram-talk menu|serve|doctor`,
  and the `telegram-talk` skill.

[Unreleased]: https://github.com/futuredescriber/hermes-telegram-talk/compare/v0.1.2...HEAD
[0.1.2]: https://github.com/futuredescriber/hermes-telegram-talk/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/futuredescriber/hermes-telegram-talk/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/futuredescriber/hermes-telegram-talk/releases/tag/v0.1.0
