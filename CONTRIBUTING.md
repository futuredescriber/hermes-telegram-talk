# Contributing

Issues and pull requests are welcome.

- **Runtime:** Node.js 24 or newer. No dependencies and no build step: Node runs
  the TypeScript directly.
- **Tests:** `npm test`. The suite uses fakes only; it must never call Telegram,
  OpenAI or a real Hermes, and must never need a vendor key. Use obviously fake
  values (`123456789`, `123456:replace-me`, `example.com`).
- **Privacy scan:** `npm run check:pii` must pass. It blocks home-directory
  paths, credential shapes, phone numbers and real email addresses. Keep a
  private deny-list outside the repo and point `PII_DENYLIST` at it locally.
- **Demo:** `npm run demo` prints a scripted call against fakes. The README
  shows its output, and `npm test` fails if the two differ: after a change that
  alters the output, paste the new output into the README block.
- **Plugin shim:** `python3 scripts/test_plugin_shim.py` (stdlib only).
- Keep changes small and focused, add a test for behaviour changes, and add a
  line under `[Unreleased]` in `CHANGELOG.md`.
- Security issues: see `SECURITY.md`; please do not open a public issue.
