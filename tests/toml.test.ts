import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseToml, TomlError } from "../src/service/toml.ts";

describe("parseToml", () => {
  it("parses sections, scalars, comments and multi-line strings", () => {
    const parsed = parseToml(`
# comment
mini_app_url = "https://talk.example/plugins/telegram-talk/" # trailing
count = 42
ratio = 0.5
flag = true
single = 'raw \\n kept'

[hermes]
base_url = "http://127.0.0.1:8642"

[live]
instructions = """
Line one.
Line "two".
"""
[a.b]
x = -1
`);
    assert.deepEqual(parsed, {
      mini_app_url: "https://talk.example/plugins/telegram-talk/",
      count: 42,
      ratio: 0.5,
      flag: true,
      single: "raw \\n kept",
      hermes: { base_url: "http://127.0.0.1:8642" },
      live: { instructions: 'Line one.\nLine "two".\n' },
      a: { b: { x: -1 } },
    });
  });

  it("handles escaped quotes in basic strings and rejects prototype-polluting keys", () => {
    const parsed = parseToml('greeting = "Say \\"hi\\"\\\\ok" # comment\n');
    assert.deepEqual(parsed, { greeting: 'Say "hi"\\ok' });
    assert.throws(() => parseToml('__proto__ = "x"'), TomlError);
    assert.throws(() => parseToml('[__proto__]\npolluted = true'), TomlError);
    assert.throws(() => parseToml('[constructor]\nx = 1'), TomlError);
    assert.throws(() => parseToml('prototype = "x"'), TomlError);
  });

  it("rejects duplicate keys, unterminated strings and unsupported values", () => {
    assert.throws(() => parseToml('a = "x"\na = "y"'), TomlError);
    assert.throws(() => parseToml('a = "x'), TomlError);
    assert.throws(() => parseToml("a = [1, 2]"), TomlError);
    assert.throws(() => parseToml("just text"), TomlError);
  });
});
