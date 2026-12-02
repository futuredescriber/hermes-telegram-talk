# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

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

[Unreleased]: https://github.com/futuredescriber/hermes-telegram-talk/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/futuredescriber/hermes-telegram-talk/releases/tag/v0.1.0
