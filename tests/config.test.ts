import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { resolvePort, resolveTalkConfig, TALK_ROUTE, TALK_VERSION, validateTimeZone } from "../src/service/config.ts";
import { parseToml } from "../src/service/toml.ts";
import { OWNER_ID } from "./helpers.ts";

const env = { TALK_OWNER_ID: OWNER_ID, HOME: "/home/you" };
const url = `https://talk.example${TALK_ROUTE}`;
const resolve = (extra: Record<string, unknown> = {}) => resolveTalkConfig({ mini_app_url: url, ...extra } as never, env);

describe("resolveTalkConfig", () => {
  it("applies defaults and keeps the owner id out of the file", () => {
    const config = resolve();
    assert.equal(config.ownerId, OWNER_ID);
    assert.equal(config.miniAppOrigin, "https://talk.example");
    assert.equal(config.hermes.baseUrl, "http://127.0.0.1:8642");
    assert.equal(config.hermes.sessionId, "telegram-talk");
    assert.equal(config.live.model, "gpt-live-1");
    assert.equal(config.live.voice, "marin");
    assert.equal(config.authMaxAgeSeconds, 300);
    assert.equal(config.stateDir, "/home/you/.hermes/plugin-data/hermes-telegram-talk");
    assert.equal(config.talkTokenTtlMs, 2 * 3_600_000, "a long call must not out-live the launch token");
    assert.deepEqual(config.transcripts, { dir: "/home/you/.hermes/plugin-data/hermes-telegram-talk/transcripts", timeZone: "UTC" });
    assert.equal(resolve({ transcripts: { dir: "/x/y" } }).transcripts.dir, "/x/y");
    const profiled = resolveTalkConfig(
      { mini_app_url: url } as never,
      { TALK_OWNER_ID: OWNER_ID, HOME: "/home/you", HERMES_HOME: "/srv/hermes/profiles/work" },
    );
    assert.equal(profiled.stateDir, "/srv/hermes/profiles/work/plugin-data/hermes-telegram-talk");
    assert.equal(profiled.transcripts.dir, "/srv/hermes/profiles/work/plugin-data/hermes-telegram-talk/transcripts");
    assert.equal(TALK_VERSION, "0.1.2");
  });

  it("reads hermes.model and hermes.effort (unset = Hermes defaults) and rejects bad values", () => {
    const base = resolve();
    assert.deepEqual([base.hermes.model, base.hermes.effort], [null, null]);
    const set = resolve({ hermes: { model: "opus", effort: "medium" } });
    assert.deepEqual([set.hermes.model, set.hermes.effort], ["opus", "medium"]);
    assert.throws(() => resolve({ hermes: { effort: "turbo" } }), /hermes.effort/u);
    assert.throws(() => resolve({ hermes: { model: "a b" } }), /hermes.model/u);
  });

  it("rejects a wrong path, non-https url, bad owner id and out-of-range limits", () => {
    assert.throws(() => resolveTalkConfig({ mini_app_url: "https://talk.example/other/" }, env), /path must be/u);
    assert.throws(() => resolveTalkConfig({ mini_app_url: `http://talk.example${TALK_ROUTE}` }, env), /invalid mini_app_url/u);
    assert.throws(() => resolveTalkConfig({ mini_app_url: url }, { TALK_OWNER_ID: "0x12" }), /TALK_OWNER_ID/u);
    assert.throws(() => resolveTalkConfig({ mini_app_url: url }, {}), /TALK_OWNER_ID/u);
    assert.throws(() => resolve({ auth: { max_age_seconds: 5 } }), /auth.max_age_seconds/u);
    assert.throws(() => resolve({ hermes: { session_id: "a b" } }), /hermes.session_id/u);
    assert.throws(() => resolve({ hermes: { base_url: "http://user:pass@localhost:8642" } }), /hermes.base_url/u);
    assert.throws(() => resolve({ hermes: { base_url: "not a url" } }), /hermes.base_url/u);
    assert.throws(() => resolve({ hermes: { base_url: "http://198.51.100.5:8642" } }), /hermes.base_url/u);
    assert.throws(() => resolve({ hermes: { base_url: "http://hermes.example.com" } }), /hermes.base_url/u);
    assert.throws(() => resolve({ hermes: { base_url: "http://localhost.evil.example:8642" } }), /hermes.base_url/u);
    assert.throws(() => resolve({ hermes: { base_url: "http://0.0.0.0:8642" } }), /hermes.base_url/u);
    assert.equal(resolve({ hermes: { base_url: "http://127.0.0.1:8642" } }).hermes.baseUrl, "http://127.0.0.1:8642");
    assert.equal(resolve({ hermes: { base_url: "http://localhost:8642" } }).hermes.baseUrl, "http://localhost:8642");
    assert.equal(resolve({ hermes: { base_url: "http://[::1]:8642" } }).hermes.baseUrl, "http://[::1]:8642");
    assert.equal(resolve({ hermes: { base_url: "https://hermes.example.com" } }).hermes.baseUrl, "https://hermes.example.com");
    assert.throws(() => resolve({ live: { base_url: "https://user:pass" + "@api.openai.com/v1" } }), /live.base_url/u);
    assert.throws(() => resolve({ live: { base_url: "https://evil.example/v1" } }), /live.base_url/u);
    assert.throws(() => resolve({ live: { base_url: "https://api.openai.com.evil.example/v1" } }), /live.base_url/u);
    assert.throws(() => resolve({ live: { base_url: "https://api.openai.com:8443/v1" } }), /live.base_url/u);
    assert.throws(() => resolve({ live: { base_url: "http://api.openai.com/v1" } }), /live.base_url/u);
    assert.throws(() => resolve({ live: { base_url: "https://api.openai.com/v1?x=1" } }), /live.base_url/u);
    assert.throws(() => resolve({ telegram: { api_root: "https://not a url" } }), /telegram.api_root/u);
    assert.throws(() => resolve({ telegram: { api_root: "https://user:pass" + "@api.telegram.org" } }), /telegram.api_root/u);
    assert.throws(() => resolve({ telegram: { api_root: "https://evil.example" } }), /telegram.api_root/u);
    assert.throws(() => resolve({ telegram: { api_root: "https://api.telegram.org.evil.example" } }), /telegram.api_root/u);
    assert.throws(() => resolve({ telegram: { api_root: "https://api.telegram.org:8443" } }), /telegram.api_root/u);
    assert.throws(() => resolve({ telegram: { api_root: "http://api.telegram.org" } }), /telegram.api_root/u);
    assert.throws(() => resolve({ telegram: { api_root: "https://api.telegram.org?x=1" } }), /telegram.api_root/u);
    assert.equal(resolve({ live: { base_url: "https://api.openai.com/v1/" } }).live.baseUrl, "https://api.openai.com/v1");
    assert.equal(resolve({ telegram: { api_root: "https://api.telegram.org/" } }).telegramApiRoot, "https://api.telegram.org");
  });

  it("has no subscription voice route: the old live.route keys are simply not read", () => {
    const config = resolve({ live: { route: "subscription" } }) as unknown as Record<string, unknown>;
    assert.equal("subscription" in config, false);
    assert.equal("route" in (config.live as object), false);
  });

  it("reads [app] display names with defaults and bounds", () => {
    assert.deepEqual(resolve().app, { assistantName: "Assistant", ownerName: "Owner" });
    assert.deepEqual(resolve({ app: { assistant_name: "Ada", owner_name: "Sam" } }).app, { assistantName: "Ada", ownerName: "Sam" });
    assert.throws(() => resolve({ app: { assistant_name: "" } }), /app.assistant_name/u);
    assert.throws(() => resolve({ app: { assistant_name: "x".repeat(41) } }), /app.assistant_name/u);
    assert.throws(() => resolve({ app: { owner_name: "Sam: hi" } }), /app.owner_name/u, "a colon would break transcript lines");
    assert.throws(() => resolve({ app: { owner_name: "two\nlines" } }), /app.owner_name/u);
  });

  it("validates [transcripts] time_zone as an IANA zone, default UTC", () => {
    assert.equal(resolve({ transcripts: { time_zone: "Europe/Berlin" } }).transcripts.timeZone, "Europe/Berlin");
    assert.equal(resolve({ transcripts: { time_zone: "America/New_York" } }).transcripts.timeZone, "America/New_York");
    assert.throws(() => resolve({ transcripts: { time_zone: "Mars/Olympus" } }), /transcripts.time_zone/u);
    assert.throws(() => resolve({ transcripts: { time_zone: "" } }), /transcripts.time_zone/u);
    assert.throws(() => resolve({ transcripts: { time_zone: 5 } }), /transcripts.time_zone/u);
    assert.equal(validateTimeZone("UTC"), "UTC");
  });

  it("reads [brief] (off by default) and live.about with defaults and range checks", () => {
    const base = resolve();
    assert.deepEqual(base.brief, {
      enabled: false,
      file: "",
      fileMaxChars: 12_000,
      staleAfterMs: 36 * 3_600_000,
      recentCalls: 2,
      recentCallChars: 1_800,
      maxChars: 24_000,
    });
    assert.equal(base.live.about, "");
    const custom = resolve({
      live: { about: "The owner runs a small bakery in Springfield." },
      brief: { enabled: true, file: "/srv/brief.md", file_max_chars: 2_000, recent_calls: 0, max_chars: 5_000, stale_after_hours: 12 },
    });
    assert.equal(custom.live.about, "The owner runs a small bakery in Springfield.");
    assert.deepEqual(
      [custom.brief.enabled, custom.brief.file, custom.brief.fileMaxChars, custom.brief.recentCalls, custom.brief.maxChars, custom.brief.staleAfterMs],
      [true, "/srv/brief.md", 2_000, 0, 5_000, 12 * 3_600_000],
    );
    assert.throws(() => resolve({ brief: { recent_calls: 9 } }), /brief.recent_calls/u);
    assert.throws(() => resolve({ brief: { max_chars: 100 } }), /brief.max_chars/u);
    assert.throws(() => resolve({ brief: { enabled: "yes" } }), /brief.enabled/u);
    assert.throws(() => resolve({ brief: { file: 3 } }), /brief.file/u);
    assert.throws(() => resolve({ live: { about: "x".repeat(4_001) } }), /live.about/u);
  });

  it("reads [wrapup] with defaults and range checks", () => {
    assert.deepEqual(resolve().wrapup, { enabled: true, idleMs: 4 * 60_000, tailChars: 3_000 });
    assert.deepEqual(resolve({ wrapup: { enabled: false, idle_minutes: 2, tail_chars: 900 } }).wrapup, { enabled: false, idleMs: 120_000, tailChars: 900 });
    assert.throws(() => resolve({ wrapup: { idle_minutes: 0 } }), /wrapup.idle_minutes/u);
    assert.throws(() => resolve({ wrapup: { enabled: 1 } }), /wrapup.enabled/u);
  });

  it("resolves the port from env with the loopback default", () => {
    assert.equal(resolvePort({}), 18790);
    assert.equal(resolvePort({ TALK_PORT: "18791" }), 18791);
    assert.throws(() => resolvePort({ TALK_PORT: "80" }), /TALK_PORT/u);
  });
});

describe("shipped examples", () => {
  const shipped = (name: string) => readFileSync(new URL(`../${name}`, import.meta.url), "utf8");

  it("config.example.toml parses and passes validation exactly as shipped", () => {
    const config = resolveTalkConfig(parseToml(shipped("config.example.toml")), env);
    assert.equal(config.miniAppUrl, `https://talk.example.com${TALK_ROUTE}`);
    assert.equal(config.brief.enabled, false, "the brief is off by default");
    assert.equal(config.wrapup.enabled, true);
    assert.equal(config.live.about, "");
    assert.equal(config.talkTokenTtlMs, 7_200_000);
  });

  it("package.json, plugin.yaml, SKILL.md and the service agree on the version", () => {
    const pkg = JSON.parse(shipped("package.json")) as { version: string };
    assert.equal(pkg.version, TALK_VERSION);
    assert.ok(shipped("plugin.yaml").split("\n").includes(`version: ${TALK_VERSION}`));
    assert.ok(shipped("skills/telegram-talk/SKILL.md").split("\n").includes(`version: ${TALK_VERSION}`));
  });

  it(".env.example names every variable plugin.yaml declares", () => {
    const declared = [...shipped("plugin.yaml").matchAll(/^  - name: ([A-Z_]+)$/gmu)].map((match) => match[1]!);
    assert.ok(declared.length >= 6, "plugin.yaml declares the env variables");
    const example = shipped(".env.example");
    for (const name of declared) assert.match(example, new RegExp(`^${name}=`, "mu"), name);
  });
});
