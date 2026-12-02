# Security

## Reporting a vulnerability

Please report privately through GitHub's
[private vulnerability reporting](https://github.com/futuredescriber/hermes-telegram-talk/security/advisories/new)
rather than a public issue. Include the affected version or commit, steps to
reproduce, and the impact you expect. You should get an acknowledgement within
a week.

## What the gate protects

The service is built for exactly one owner. Before any call can start:

- Telegram `initData` must carry a valid HMAC signature from the bot token, be
  fresh (bounded age and clock skew) and name the configured owner id.
- A replay guard accepts each signed launch once, also across restarts, and
  fails closed if its state file is unreadable, corrupt, or cannot be written
  (only a genuinely absent file starts empty).
- A short-lived launch token (random, in memory only, one active at a time),
  not the raw `initData`, authorizes later requests and is renewed during long
  calls.
- A failed-auth limiter caps repeated bad attempts per client.
- The menu button is installed for the owner's chat only.
- The OpenAI key and the Hermes `API_SERVER_KEY` stay server-side: the service
  exchanges the browser's WebRTC offer itself, so the browser never holds a key.
- The service binds to loopback; transcripts and state files are written with
  owner-only permissions.

## What it does not protect

- The host itself: anyone with access to the machine, its environment, `.env`
  or the transcript directory has everything.
- A leaked bot token: it lets an attacker forge `initData`. Rotate it with
  BotFather if exposed.
- The owner's Telegram account or device: a compromised account is the owner as
  far as the gate can tell.
- The reverse proxy and TLS in front of the service; their configuration is
  yours.
- What Hermes does with a delegated request: tool permissions and approvals are
  enforced by Hermes, not by this service. Spoken content is processed by the
  voice provider under its terms.
