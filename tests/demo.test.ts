// The scripted demo (scripts/demo.ts) runs the real gate, service and menu code against in-process
// fakes and checks each step itself. Here: it runs clean, prints none of its fixture values, and
// the transcript in the README is its actual output.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { DEMO_VALUES, runDemo } from "../scripts/demo.ts";

const README = new URL("../README.md", import.meta.url);

describe("npm run demo", () => {
  it("passes its own checks, prints no fixture secret or id, and matches the README transcript", async () => {
    const lines: string[] = [];
    await runDemo((line) => lines.push(line));
    const output = lines.join("\n");

    for (const [name, value] of Object.entries(DEMO_VALUES)) {
      assert.equal(output.includes(value), false, `the demo printed ${name}`);
    }
    for (const expected of [
      "-> 403 origin_rejected",
      "-> 429 auth_rate_limited",
      "-> 401 talk_token_rejected",
      "approval   systemctl restart web-staging",
      "moved to the background, not aborted",
      "[1] From your Talk call: ",
      "[2] Talk call recap:",
      "refused: global_talk_menu_conflict, 0 writes",
      "demo finished: every step checked its own result.",
    ]) {
      assert.ok(output.includes(expected), expected);
    }

    const readme = readFileSync(README, "utf8");
    const block = /<!-- demo:begin -->\n```text\n([\s\S]*?)\n```\n<!-- demo:end -->/u.exec(readme);
    assert.ok(block, "README has a demo transcript block");
    assert.equal(block[1], output, "README demo transcript is out of date: paste the output of `npm run demo`");
  });
});
