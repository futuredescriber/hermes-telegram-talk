// Menu-button installer. Default is a dry run that touches no network; `--status` reads the
// current buttons; `--apply` health-checks the public Mini App and writes the exact-owner button.
//   node src/menu/cli.ts menu [--config path] [--status | --apply | --remove] [--via-loopback URL]
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadTalkConfig, readSecret } from "../service/config.ts";
import { createMenuService, desiredMenuButton } from "./menu-service.ts";
import { createTelegramBotApi } from "./telegram-api.ts";

function usage(): never {
  process.stderr.write(
    "usage: node src/menu/cli.ts menu [--config path] [--status | --apply | --remove] [--via-loopback http://127.0.0.1:18790]\n",
  );
  process.exit(2);
}

/** Route requests for the public Mini App origin to a loopback origin instead, keeping every other
 *  check intact: the returned Response reports the public URL, so the installer's exact-URL,
 *  marker, content-type and no-store checks run unchanged. For hosts whose reverse proxy cannot be
 *  reached from the machine itself (some overlay networks refuse self-connections); verify the
 *  public route from another device then. Other origins pass through. */
export function loopbackFetch(publicOrigin: string, loopbackOrigin: string, fetchImpl: typeof fetch = fetch): typeof fetch {
  const pub = new URL(publicOrigin);
  const loop = new URL(loopbackOrigin);
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const requested = new URL(input instanceof Request ? input.url : String(input));
    if (requested.origin !== pub.origin) return fetchImpl(input, init);
    const rewritten = new URL(requested.href);
    rewritten.protocol = loop.protocol;
    rewritten.host = loop.host;
    const upstream = await fetchImpl(rewritten.href, init);
    const response = new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers: upstream.headers });
    Object.defineProperty(response, "url", { value: requested.href });
    Object.defineProperty(response, "redirected", { value: upstream.redirected });
    Object.defineProperty(response, "type", { value: upstream.type });
    return response;
  }) as typeof fetch;
}

export async function runCli(argv: string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const [command, ...rest] = argv;
  if (command !== "menu") usage();
  let mode: "dry-run" | "status" | "apply" | "remove" = "dry-run";
  let configPath = env.TALK_CONFIG ?? path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "config.toml");
  let viaLoopback: string | undefined;
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index]!;
    if (arg === "--config") configPath = rest[++index] ?? usage();
    else if (arg === "--via-loopback") viaLoopback = rest[++index] ?? usage();
    else if (arg === "--status") mode = "status";
    else if (arg === "--apply") mode = "apply";
    else if (arg === "--remove") mode = "remove";
    else usage();
  }
  const config = loadTalkConfig(configPath, env);
  const desired = desiredMenuButton(config);
  if (mode === "dry-run") {
    process.stdout.write(
      `${JSON.stringify(
        {
          mode: "dry-run",
          wouldCall: ["GET mini app root + health", "getChatMenuButton (exact owner)", "getChatMenuButton (global)", "setChatMenuButton (exact owner)"],
          chatScope: "exact owner from TALK_OWNER_ID (not printed)",
          menuButton: desired,
          networkCallsMade: 0,
          next: "re-run with --status to read, --apply to install",
        },
        null,
        2,
      )}\n`,
    );
    return 0;
  }
  const botToken = readSecret(env, "TELEGRAM_BOT_TOKEN");
  if (!botToken) {
    process.stderr.write("TELEGRAM_BOT_TOKEN is required for --status/--apply/--remove\n");
    return 1;
  }
  if (viaLoopback !== undefined && !/^http:\/\/127\.0\.0\.1(:\d+)?$/u.test(viaLoopback)) {
    process.stderr.write("--via-loopback must be http://127.0.0.1[:port]\n");
    return 2;
  }
  const fetchImpl = viaLoopback === undefined ? fetch : loopbackFetch(config.miniAppOrigin, viaLoopback, fetch);
  const service = createMenuService(config, { botApi: createTelegramBotApi({ config, botToken }), fetchImpl });
  const result = mode === "status" ? await service.status() : mode === "apply" ? await service.install() : await service.remove();
  process.stdout.write(`${JSON.stringify({ mode, ...(viaLoopback === undefined ? {} : { healthVia: "loopback" }), ...result }, null, 2)}\n`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error) => {
      process.stderr.write(`telegram-talk menu: ${error instanceof Error ? error.message : "failed"}\n`);
      process.exit(1);
    },
  );
}
