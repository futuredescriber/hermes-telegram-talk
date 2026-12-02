// A scripted call through the real gate, HTTP handler, delegator, transcript store and menu
// installer. Telegram, the voice vendor and the Hermes api_server are in-process fakes: no keys,
// no outside network (one ephemeral loopback port), temp files only, synthetic values only.
//
//   npm run demo
//
// Every step checks its own result and the run fails loudly on a mismatch. tests/demo.test.ts runs
// it and compares the output with the transcript printed in the README.
import { createHmac } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loopbackFetch } from "../src/menu/cli.ts";
import { createMenuService } from "../src/menu/menu-service.ts";
import { createTelegramBotApi, type TelegramMenuButton } from "../src/menu/telegram-api.ts";
import { resolveTalkConfig, TALK_ROUTE } from "../src/service/config.ts";
import { createDelegator, parseSse, WRAPUP_TURN_NOTE, type DelegateEvent } from "../src/service/delegate.ts";
import { createTalkHttpHandler } from "../src/service/http.ts";
import { createLiveSession } from "../src/service/live-session.ts";
import { callSessionId } from "../src/service/session-id.ts";
import { createTranscriptStore, transcriptOptions } from "../src/service/transcript-store.ts";
import { approvalNoticeLine, delegationOutcomeLine } from "../web/call-support.js";

// Synthetic values only. None of them is printed; tests/demo.test.ts checks that.
export const DEMO_VALUES = {
  botToken: "123456:DEMO_TOKEN",
  otherBotToken: "654321:OTHER_BOT",
  ownerId: "123456789",
  strangerId: "987654321",
  hermesBearer: "demo-api-server-value",
  voiceBearer: "demo-voice-value",
};
const CALL_ID = "demo-call-0001";
const START_MS = Date.UTC(2026, 10, 21, 15, 4, 0);
// Documentation address ranges: the owner's phone and somebody else, as the reverse proxy reports them.
const PHONE = "198.51.100.7";
const ELSEWHERE = "203.0.113.9";
const QUESTION = "What's on my calendar tomorrow?";
const ANSWER = "You have two things tomorrow: the dentist at nine and the team sync at two.";
const REQUEST = "Restart the staging web server.";
const COMMAND = "systemctl restart web-staging";
const LATE_ANSWER = "The staging web server is restarted and back up.";
const RECAP = "Calendar checked. Staging restart done after your approval in chat. Nothing open.";

type Write = (line: string) => void;
type Frame = { event: string; data: unknown };

function signedInitData(userId: string, authDateMs: number, botToken: string): string {
  const fields: Array<[string, string]> = [
    ["auth_date", String(Math.floor(authDateMs / 1000))],
    ["query_id", "AAE demo"],
    ["user", JSON.stringify({ id: Number(userId), first_name: "Sam" })],
  ];
  const check = [...fields]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => `${key}=${value}`)
    .join("\n");
  const secret = createHmac("sha256", "WebAppData").update(botToken).digest();
  const hash = createHmac("sha256", secret).update(check).digest("hex");
  return new URLSearchParams([...fields, ["hash", hash]]).toString();
}

function sse(frames: Frame[]): Uint8Array {
  return new TextEncoder().encode(frames.map((frame) => `event: ${frame.event}\ndata: ${JSON.stringify(frame.data)}\n\n`).join(""));
}

function expect(condition: unknown, what: string): asserts condition {
  if (!condition) throw new Error(`demo check failed: ${what}`);
}

async function waitFor(check: () => boolean, what: string, ms = 5_000): Promise<void> {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error(`demo check failed: timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const octal = (mode: number) => `0${(mode & 0o777).toString(8)}`;

export async function runDemo(write: Write): Promise<void> {
  const work = mkdtempSync(path.join(tmpdir(), "telegram-talk-demo-"));
  let clock = START_MS;
  const now = () => clock;
  const env: NodeJS.ProcessEnv = {
    TALK_OWNER_ID: DEMO_VALUES.ownerId,
    HOME: work,
    API_SERVER_KEY: DEMO_VALUES.hermesBearer,
    VOICE_TOOLS_OPENAI_KEY: DEMO_VALUES.voiceBearer,
  };
  const config = resolveTalkConfig(
    {
      mini_app_url: `https://talk.example.com${TALK_ROUTE}`,
      state_dir: path.join(work, "state"),
      app: { assistant_name: "Ada", owner_name: "Sam" },
      auth: { failed_max_attempts: 3 },
      transcripts: { dir: path.join(work, "transcripts") },
    },
    env,
  );
  const row = (label: string, result: string) => write(`${label.padEnd(47)} -> ${result}`);
  const section = (title: string) => {
    write("");
    write(`== ${title} ==`);
  };

  // ---- fake Hermes api_server: session create, then one SSE stream per turn
  const hermesCalls: Array<{ line: string; brief?: string }> = [];
  let approveInChat: () => void = () => undefined;
  const eventStream = { status: 200, headers: { "content-type": "text/event-stream" } };
  const hermesFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if ((init?.headers as Record<string, string>).authorization !== `Bearer ${DEMO_VALUES.hermesBearer}`) {
      return new Response("{}", { status: 401 });
    }
    const body = JSON.parse(String(init?.body)) as { id?: string; message?: string; system_message?: string };
    if (url.pathname === "/api/sessions") {
      hermesCalls.push({ line: `POST /api/sessions  (create ${body.id})` });
      return new Response("{}", { status: 201 });
    }
    hermesCalls.push({ line: `POST ${url.pathname}`, brief: body.system_message });
    const message = body.message ?? "";
    if (message.includes(WRAPUP_TURN_NOTE)) {
      return new Response(sse([{ event: "assistant.completed", data: { content: RECAP } }]), eventStream);
    }
    if (message.startsWith(REQUEST)) {
      // The agent stops at a command that needs approval and waits for the owner's answer in chat.
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              sse([
                { event: "tool.started", data: { tool_name: "terminal" } },
                { event: "approval.request", data: { command: COMMAND } },
              ]),
            );
            approveInChat = () => {
              controller.enqueue(
                sse([
                  { event: "assistant.delta", data: { delta: LATE_ANSWER } },
                  { event: "assistant.completed", data: { content: LATE_ANSWER } },
                ]),
              );
              controller.close();
            };
            init?.signal?.addEventListener("abort", () => {
              try {
                controller.error(new Error("aborted"));
              } catch {
                // already closed
              }
            });
          },
        }),
        eventStream,
      );
    }
    const split = ANSWER.indexOf(": ") + 2;
    return new Response(
      sse([
        { event: "tool.started", data: { tool_name: "calendar_list" } },
        { event: "assistant.delta", data: { delta: ANSWER.slice(0, split) } },
        { event: "assistant.delta", data: { delta: ANSWER.slice(split) } },
        { event: "assistant.completed", data: { content: ANSWER } },
      ]),
      eventStream,
    );
  }) as typeof fetch;

  // ---- fake voice vendor: answers the SDP exchange and adds fields the browser must never see
  const vendor = { url: "", keyInHeader: false, delegation: "", model: "" };
  const voiceFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { session: { model: string; delegation: { type: string } } };
    vendor.url = String(input);
    vendor.keyInHeader = (init?.headers as Record<string, string>).authorization === `Bearer ${DEMO_VALUES.voiceBearer}`;
    vendor.delegation = body.session.delegation.type;
    vendor.model = body.session.model;
    return Response.json({
      session: { id: "live_demo_1", region: "vendor-internal" },
      transport: { type: "webrtc", sdp: "v=0 demo answer" },
      account: "vendor-internal",
    });
  }) as typeof fetch;

  // ---- fake Telegram Bot API: the owner's chat for messages, and menu-button state
  const chat: string[] = [];
  const menuState: { owner: TelegramMenuButton; global: TelegramMenuButton } = {
    owner: { type: "commands" },
    global: { type: "commands" },
  };
  const botCalls: Array<{ method: string; ownerScoped: boolean }> = [];
  const botFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const method = String(input).split("/").pop() ?? "";
    const body = JSON.parse(String(init?.body)) as { chat_id?: string; menu_button?: TelegramMenuButton };
    const ownerScoped = body.chat_id === DEMO_VALUES.ownerId;
    botCalls.push({ method, ownerScoped });
    if (method === "getChatMenuButton") {
      return Response.json({ ok: true, result: ownerScoped ? menuState.owner : menuState.global });
    }
    if (method === "setChatMenuButton" && ownerScoped && body.menu_button) {
      menuState.owner = body.menu_button;
      return Response.json({ ok: true, result: true });
    }
    return Response.json({ ok: false, error_code: 400 }, { status: 400 });
  }) as typeof fetch;

  // ---- the real service, wired to the fakes
  const log: string[] = [];
  const transcripts = createTranscriptStore({
    ...transcriptOptions(config),
    now,
    sessionIdFor: (callId) => callSessionId(config.hermes.sessionId, callId),
  });
  const delegator = createDelegator({
    config,
    env,
    fetchImpl: hermesFetch,
    now,
    log: (line) => log.push(line),
    transcripts,
    notifyOwner: async (text) => void chat.push(text),
    wrapUpGraceMs: 20,
  });
  const handler = createTalkHttpHandler(config, {
    env,
    botToken: DEMO_VALUES.botToken,
    delegator,
    transcripts,
    now,
    log: (line) => log.push(line),
    createLive: (params) => createLiveSession({ config, env, ...params, fetchImpl: voiceFetch }),
  });
  const server = createServer((req, res) => {
    void handler(req, res).then((handled) => {
      if (!handled) {
        res.statusCode = 404;
        res.end();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  const post = (
    route: string,
    body: unknown,
    options: { origin?: string; bearer?: string; client?: string; signal?: AbortSignal } = {},
  ) =>
    fetch(`${base}${TALK_ROUTE}api/${route}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: options.origin ?? config.miniAppOrigin,
        "x-forwarded-for": options.client ?? PHONE,
        ...(options.bearer ? { authorization: `Bearer ${options.bearer}` } : {}),
      },
      body: JSON.stringify(body),
      signal: options.signal,
    });
  const step = async (label: string, response: Response, want: string) => {
    const body = (await response.json()) as { error?: string };
    const got = `${response.status}${body.error ? ` ${body.error}` : ""}`;
    expect(got === want, `${label}: wanted ${want}, got ${got}`);
    row(label, got);
  };
  const printEvent = (event: DelegateEvent) => {
    const detail =
      event.type === "delta" ? event.text
      : event.type === "tool" ? event.name
      : event.type === "approval" ? event.command
      : event.type === "error" ? event.code
      : "";
    write(`  ${event.type.padEnd(10)} ${detail}`.trimEnd());
  };

  try {
    write("hermes-telegram-talk demo: the real gate, service and menu code. Telegram, the voice vendor");
    write("and Hermes are in-process fakes. No keys, no outside network, synthetic values only.");

    // ---------------------------------------------------------------- 1. the gate
    section("1. The gate: who gets a launch token (api/exchange)");
    const elsewhere = { client: ELSEWHERE };
    await step(
      "wrong Origin header",
      await post("exchange", { initData: signedInitData(DEMO_VALUES.ownerId, clock, DEMO_VALUES.botToken) }, { ...elsewhere, origin: "https://elsewhere.example" }),
      "403 origin_rejected",
    );
    await step(
      "launch data signed with another bot's token",
      await post("exchange", { initData: signedInitData(DEMO_VALUES.ownerId, clock, DEMO_VALUES.otherBotToken) }, elsewhere),
      "401 authentication_failed",
    );
    await step(
      "valid signature, a different Telegram user",
      await post("exchange", { initData: signedInitData(DEMO_VALUES.strangerId, clock, DEMO_VALUES.botToken) }, elsewhere),
      "401 authentication_failed",
    );
    await step(
      "the owner's launch data, ten minutes old",
      await post("exchange", { initData: signedInitData(DEMO_VALUES.ownerId, clock - 600_000, DEMO_VALUES.botToken) }, elsewhere),
      "401 authentication_failed",
    );
    await step(
      "next request from that client (3 failures)",
      await post("exchange", { initData: signedInitData(DEMO_VALUES.ownerId, clock, DEMO_VALUES.botToken) }, elsewhere),
      "429 auth_rate_limited",
    );
    clock += 5_000;
    const launch = signedInitData(DEMO_VALUES.ownerId, clock, DEMO_VALUES.botToken);
    const exchanged = await post("exchange", { initData: launch });
    expect(exchanged.status === 200, "the owner's launch is accepted");
    const issued = (await exchanged.json()) as { talkToken: string; expiresAtMs: number; live: { available: boolean } };
    expect(issued.live.available, "voice is reported available");
    const token = issued.talkToken;
    row(
      "the owner's fresh launch, from their phone",
      `200 token issued (${token.length} chars, ${Math.round((issued.expiresAtMs - clock) / 60_000)} min, memory only)`,
    );
    await step("the same launch data again (replay)", await post("exchange", { initData: launch }), "401 authentication_failed");
    await step("api/session without the token", await post("session", { sdp: "v=0 demo offer" }), "401 talk_token_rejected");
    await step(
      "api/session with the token, wrong Origin",
      await post("session", { sdp: "v=0 demo offer" }, { bearer: token, origin: "https://elsewhere.example" }),
      "403 origin_rejected",
    );
    write("service log for the above (stage and reason code only):");
    for (const line of log.splice(0)) write(`  ${line}`);

    // ---------------------------------------------------------------- 2. voice session
    section("2. The voice session: the vendor key stays on the server (api/session)");
    const session = await post("session", { sdp: "v=0 demo offer" }, { bearer: token });
    const sessionText = await session.text();
    const sessionBody = JSON.parse(sessionText) as { session: Record<string, unknown>; transport: Record<string, unknown> };
    expect(session.status === 200 && vendor.keyInHeader && vendor.delegation === "client", "the vendor exchange ran with the server-side key");
    expect(!sessionText.includes(DEMO_VALUES.voiceBearer) && !sessionText.includes("vendor-internal"), "nothing else from the vendor reaches the browser");
    expect(Object.keys(sessionBody).sort().join() === "session,transport" && Object.keys(sessionBody.session).join() === "id", "only session.id and transport pass through");
    row("SDP offer with the launch token", "200");
    write(`voice vendor (fake) received: POST ${vendor.url}`);
    write(`  key in the Authorization header: yes; session.delegation: ${vendor.delegation}; model: ${vendor.model}`);
    write("browser received: session.id, transport.type, transport.sdp (the vendor's other fields are dropped)");

    // ---------------------------------------------------------------- 3. a delegated turn
    section("3. A spoken request becomes one Hermes turn (api/delegate, server-sent events)");
    clock += 12_000;
    write(`Sam: "${QUESTION}"`);
    const saveLines = async (label: string, items: Array<{ id: string; speaker: string; text: string; atMs: number }>) => {
      const saved = await post("transcript", { callId: CALL_ID, items }, { bearer: token });
      const stored = ((await saved.json()) as { stored?: number }).stored;
      expect(saved.status === 200 && stored === items.length, `${label}: the batch is stored`);
      row(label, `200 stored=${stored}`);
    };
    await saveLines("page saves the line as the call goes", [{ id: "u1", speaker: "user", text: QUESTION, atMs: clock }]);
    const first = await post("delegate", { delegationId: "turn-1", prompt: QUESTION, context: "", callId: CALL_ID }, { bearer: token });
    expect(first.status === 200 && first.body !== null, "the delegate stream opens");
    const firstEvents: DelegateEvent[] = [];
    for await (const frame of parseSse(first.body)) {
      const event = JSON.parse(frame.data) as DelegateEvent;
      firstEvents.push(event);
      printEvent(event);
    }
    expect(firstEvents.map((event) => event.type).join() === "tool,delta,delta,completed,done", "turn 1 streams and completes");
    write("Hermes api_server (fake) received:");
    for (const call of hermesCalls) write(`  ${call.line}${call.brief ? "  (per-call brief as system_message)" : ""}`);

    // ---------------------------------------------------------------- 4. approval
    section("4. The agent needs approval for a command");
    clock += 20_000;
    write(`Sam: "${REQUEST}"`);
    const hangUp = new AbortController();
    const second = await post(
      "delegate",
      { delegationId: "turn-2", prompt: REQUEST, context: `Sam: ${QUESTION}\nAda: ${ANSWER}`, callId: CALL_ID },
      { bearer: token, signal: hangUp.signal },
    );
    expect(second.status === 200 && second.body !== null, "the second delegate stream opens");
    let sawApproval = false;
    for await (const frame of parseSse(second.body)) {
      const event = JSON.parse(frame.data) as DelegateEvent;
      printEvent(event);
      if (event.type === "approval") {
        sawApproval = true;
        break;
      }
    }
    expect(sawApproval, "the approval request reaches the page");
    write("the page has the voice say (web/call-support.js):");
    write(`  "${approvalNoticeLine("Ada")}"`);
    write("The service has no route that grants an approval. The turn keeps waiting on Hermes.");

    // ---------------------------------------------------------------- 5. hang-up, background, wrap-up
    section("5. The owner hangs up while that turn is still waiting");
    clock += 15_000;
    await saveLines("page flushes the rest of the transcript", [
      { id: "h1", speaker: "hermes", text: ANSWER, atMs: START_MS + 24_000 },
      { id: "u2", speaker: "user", text: REQUEST, atMs: START_MS + 37_000 },
      { id: "a2", speaker: "assistant", text: approvalNoticeLine("Ada"), atMs: START_MS + 43_000 },
      { id: "u3", speaker: "user", text: "Okay, I'll do that later. Goodbye.", atMs: START_MS + 50_000 },
    ]);
    await step("page signals the end of the call (api/end)", await post("end", { callId: CALL_ID }, { bearer: token }), "200");
    hangUp.abort();
    await waitFor(() => log.includes("delegate backgrounded reason=client_gone"), "the waiting turn to move to the background");
    row("page closes; the waiting turn is", "moved to the background, not aborted");
    write("(had the owner stayed on the line past the wait limit, the voice would say:");
    write(`  "${delegationOutcomeLine("backgrounded", "Ada")}")`);
    write("... four minutes later the owner approves the command in the Hermes chat; the agent finishes ...");
    clock += 4 * 60_000;
    approveInChat();
    const transcriptFile = () => {
      const names = readdirSync(config.transcripts.dir);
      expect(names.length === 1, "one transcript file for the one call");
      return path.join(config.transcripts.dir, names[0]!);
    };
    await waitFor(
      () => chat.length === 2 && readFileSync(transcriptFile(), "utf8").includes("[recap sent to Telegram]"),
      "the late answer and the recap to reach the owner's chat",
    );
    expect(chat[0] === `From your Talk call: ${LATE_ANSWER}` && chat[1] === `Talk call recap:\n${RECAP}`, "the chat holds the late answer, then the recap");
    write("the owner's Telegram chat now holds:");
    chat.forEach((message, index) => {
      const [head, ...rest] = message.split("\n");
      write(`  [${index + 1}] ${head}`);
      for (const more of rest) write(`      ${more}`);
    });
    write("service log:");
    for (const line of log.splice(0)) write(`  ${line}`);
    const briefs = hermesCalls.filter((call) => call.brief !== undefined).map((call) => call.brief);
    expect(briefs.length === 3 && new Set(briefs).size === 1, "three turns on the call's session, one byte-identical brief");
    write(`Hermes turns on session ${callSessionId(config.hermes.sessionId, CALL_ID)}: ${briefs.length} (two spoken, one wrap-up), same brief bytes on each`);

    // ---------------------------------------------------------------- 6. audit trail
    section("6. The audit trail on disk");
    const file = transcriptFile();
    write(`transcripts/${path.basename(file)}  (file mode ${octal(statSync(file).mode)}, directory ${octal(statSync(config.transcripts.dir).mode)})`);
    for (const line of readFileSync(file, "utf8").trimEnd().split("\n")) write(`  | ${line}`.trimEnd());
    const replayFile = path.join(config.stateDir, "init-data-replay.json");
    const used = Object.keys(JSON.parse(readFileSync(replayFile, "utf8")) as Record<string, number>);
    expect(used.length === 1 && /^[0-9a-f]{64}$/u.test(used[0]!), "one used launch on disk, as a digest");
    write(`state/init-data-replay.json  (file mode ${octal(statSync(replayFile).mode)}): ${used.length} used launch, stored as a SHA-256 digest`);

    // ---------------------------------------------------------------- 7. menu installer
    section("7. The menu-button installer (fake Bot API; health check routed to this demo's server)");
    const menu = createMenuService(config, {
      botApi: createTelegramBotApi({ config, botToken: DEMO_VALUES.botToken, fetchImpl: botFetch }),
      fetchImpl: loopbackFetch(config.miniAppOrigin, base),
    });
    const writes = () => botCalls.filter((call) => call.method === "setChatMenuButton").length;
    const before = await menu.status();
    expect(!before.exactChat.installed, "no Talk button before the install");
    row("--status", `owner's chat: no Talk button; everyone else: ${before.globalDefault.type}`);
    const installed = await menu.install();
    expect(installed.exactChat.matches && writes() === 1, "the install wrote once and read back");
    row("--apply", "health check passed, 1 write to the owner's chat, readback matches");
    await menu.install();
    expect(writes() === 1, "a second apply writes nothing");
    row("--apply again", "no drift, 0 writes");
    const removed = await menu.remove();
    expect(removed.exactChat.current.type === "default", "the button is removed");
    row("--remove", `owner's chat: ${removed.exactChat.current.type}`);
    menuState.global = { type: "web_app", text: "Talk", web_app: { url: config.miniAppUrl } };
    const writesBefore = writes();
    let refusal = "";
    try {
      await menu.install();
    } catch (error) {
      refusal = error instanceof Error ? error.message : "";
    }
    expect(refusal === "global_talk_menu_conflict" && writes() === writesBefore, "a global Talk button blocks the install");
    row("--apply while a Talk button exists for everyone", `refused: ${refusal}, 0 writes`);
    expect(botCalls.filter((call) => call.method === "setChatMenuButton").every((call) => call.ownerScoped), "every write is scoped to the owner's chat");
    write(`Bot API writes in total: ${writes()}, all scoped to the owner's chat. The global menu was only read.`);

    write("");
    write("demo finished: every step checked its own result.");
  } finally {
    delegator.interrupt();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runDemo((line) => process.stdout.write(`${line}\n`)).then(
    () => process.exit(0),
    (error) => {
      process.stderr.write(`${error instanceof Error ? error.message : "demo failed"}\n`);
      process.exit(1);
    },
  );
}
