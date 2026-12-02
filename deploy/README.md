# Deploying hermes-telegram-talk

1. **Configure.** Copy `config.example.toml` to `config.toml` and `.env.example`
   to `.env` (`chmod 600 .env`). Secrets live only in the environment.
2. **Run as a user service** on loopback (`127.0.0.1:18790` by default):
   - Linux: `telegram-talk.service.example` (systemd user unit, `EnvironmentFile=.env`).
   - macOS: `launchd.plist.example` (launchd agent; a one-line wrapper sources `.env`).
   - Or in the foreground: `npm start`, or `hermes telegram-talk serve` when installed as a Hermes plugin.
3. **Put HTTPS in front** at the exact path `/plugins/telegram-talk/`. Telegram
   only opens Mini Apps over HTTPS. Any reverse proxy or tunnel works; keep the
   path prefix intact and do not expose the loopback port directly.

   Caddy:

   ```caddy
   talk.example.com {
       handle /plugins/telegram-talk/* {
           reverse_proxy 127.0.0.1:18790
       }
   }
   ```

   nginx:

   ```nginx
   location /plugins/telegram-talk/ {
       proxy_pass http://127.0.0.1:18790/plugins/telegram-talk/;
       proxy_set_header Host $host;
       proxy_set_header X-Forwarded-For $remote_addr;
       proxy_set_header X-Forwarded-Proto $scheme;
   }
   ```

   The failed-auth limiter keys on the first `X-Forwarded-For` entry, so the proxy
   must overwrite that header with the address it saw (as above), not append to
   whatever the client sent. Caddy does this by default for clients it does not
   trust.
4. **Verify health** locally, then through the proxy:
   `curl -s http://127.0.0.1:18790/plugins/telegram-talk/health` and
   `curl -s https://talk.example.com/plugins/telegram-talk/health`.
5. **Install the menu button** for the owner only. Read first, then write:
   `npm run menu -- --status`, then `npm run menu -- --apply`
   (`--remove` takes it out again). The plugin CLI equivalent is
   `hermes telegram-talk menu --status|--apply|--remove`.
6. **Check setup** any time with `hermes telegram-talk doctor` (prints variable
   names and set/missing only, never values).
