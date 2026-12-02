// Tests for the curated Mini App visualizer accent presets (web/accent-theme.js) and
// accent-aware waveform rendering (web/waveform-visualizer.js).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
  ACCENT_PREFERENCE_KEY,
  ACCENT_PRESETS,
  ACCENT_PRESET_IDS,
  DEFAULT_ACCENT_ID,
  isAccentPresetId,
  readAccentPreference,
  resolveAccentPreset,
  waveformColorForState,
  writeAccentPreference,
} from "../web/accent-theme.js";
import { createWaveformRenderer } from "../web/waveform-visualizer.js";

const HEX_COLOR = /^#[0-9a-f]{6}$/iu;

function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map<string, string>(Object.entries(initial));
  const writes: Array<[string, string]> = [];
  return {
    writes,
    getItem(key: string) {
      return data.has(key) ? data.get(key)! : null;
    },
    setItem(key: string, value: string) {
      writes.push([key, value]);
      data.set(key, String(value));
    },
  };
}

function throwingStorage() {
  return {
    getItem() {
      throw new Error("SecurityError: storage blocked");
    },
    setItem() {
      throw new Error("QuotaExceededError: storage blocked");
    },
  };
}

describe("accent theme presets", () => {
  it("keeps green as the default and defines a frozen, valid curated hex palette", () => {
    assert.equal(DEFAULT_ACCENT_ID, "green");
    assert.deepEqual(ACCENT_PRESET_IDS, ["green", "cyan", "amber", "violet", "coral", "mono"]);
    assert.equal(Object.isFrozen(ACCENT_PRESETS), true);
    assert.equal(Object.isFrozen(ACCENT_PRESET_IDS), true);

    const seenIds = new Set<string>();
    for (const preset of ACCENT_PRESETS) {
      assert.equal(Object.isFrozen(preset), true);
      assert.equal(Object.isFrozen(preset.waveform), true);
      assert.match(preset.id, /^[a-z]+$/u);
      assert.equal(seenIds.has(preset.id), false);
      seenIds.add(preset.id);
      assert.ok(preset.label.length > 0);
      assert.match(preset.swatch, HEX_COLOR);
      for (const key of ["assistant", "user", "working", "idle", "subdued"] as const) {
        assert.match(preset.waveform[key], HEX_COLOR, `${preset.id}.${key}`);
      }
    }

    // Default green preserves the original waveform palette verbatim.
    const green = resolveAccentPreset("green");
    assert.deepEqual(green.waveform, {
      assistant: "#a7ff4f",
      user: "#49ffc5",
      working: "#70ffa2",
      idle: "#68f59d",
      subdued: "#547361",
    });
  });

  it("accepts curated preset ids and falls back to green on unknown, corrupted or injection keys", () => {
    for (const id of ACCENT_PRESET_IDS) {
      assert.equal(isAccentPresetId(id), true);
      assert.equal(resolveAccentPreset(id).id, id);
    }

    const invalidInputs: unknown[] = [
      "",
      "   ",
      "GREEN",
      " green ",
      "red",
      "green; background: red",
      "url(javascript:alert(1))",
      "<script>alert(1)</script>",
      "__proto__",
      "constructor",
      "toString",
      "hasOwnProperty",
      null,
      undefined,
      42,
      { id: "cyan" },
      ["cyan"],
    ];
    for (const bad of invalidInputs) {
      assert.equal(isAccentPresetId(bad), false, String(bad));
      assert.equal(resolveAccentPreset(bad).id, DEFAULT_ACCENT_ID, String(bad));
    }
  });

  it("maps every visualizer state to the chosen preset palette and falls back safely", () => {
    assert.equal(waveformColorForState("assistant", "cyan"), "#7ef2ff");
    assert.equal(waveformColorForState("user", "cyan"), "#38cfff");
    assert.equal(waveformColorForState("listening", "cyan"), "#38cfff");
    assert.equal(waveformColorForState("working", "amber"), "#ffc857");
    assert.equal(waveformColorForState("muted", "violet"), "#65567a");
    assert.equal(waveformColorForState("ended", "coral"), "#7a555e");
    assert.equal(waveformColorForState("error", "mono"), "#5e6670");
    assert.equal(waveformColorForState("idle", "mono"), "#dde4ee");
    assert.equal(waveformColorForState("ready", "not-a-preset"), "#68f59d");
  });

  it("persists only valid preset ids and survives private webview storage errors", () => {
    const store = memoryStorage();
    assert.equal(readAccentPreference(store), "green");

    assert.equal(writeAccentPreference("violet", store), true);
    assert.equal(readAccentPreference(store), "violet");
    assert.deepEqual(store.writes, [[ACCENT_PREFERENCE_KEY, "violet"]]);

    // Invalid keys are rejected without mutating storage.
    for (const bad of ["__proto__", "blue", "cyan; color:red", "", null, 123] as unknown[]) {
      assert.equal(writeAccentPreference(bad, store), false);
    }
    assert.equal(store.writes.length, 1);
    assert.equal(readAccentPreference(store), "violet");

    // Corrupted stored values fall back cleanly to default green.
    const corrupted = memoryStorage({ [ACCENT_PREFERENCE_KEY]: "corrupted; value" });
    assert.equal(readAccentPreference(corrupted), "green");

    // Throwing or missing storage (private webviews) never throws.
    assert.equal(readAccentPreference(throwingStorage()), "green");
    assert.equal(writeAccentPreference("amber", throwingStorage()), false);
    assert.equal(readAccentPreference(undefined), "green");
    assert.equal(writeAccentPreference("amber", undefined), false);
  });

  it("wires waveform renderer stroke color to the selected preset and sanitizes setAccent()", () => {
    const strokes: string[] = [];
    const ctx = {
      globalAlpha: 1,
      strokeStyle: "",
      fillStyle: "",
      lineWidth: 1,
      lineCap: "round",
      lineJoin: "round",
      shadowColor: "",
      shadowBlur: 0,
      setTransform() {},
      clearRect() {},
      save() {},
      restore() {},
      beginPath() {},
      moveTo() {},
      quadraticCurveTo() {},
      lineTo() {},
      arc() {},
      fill() {},
      stroke() {
        strokes.push(this.strokeStyle);
      },
    };
    const canvas = {
      width: 0,
      height: 0,
      clientWidth: 320,
      clientHeight: 160,
      getBoundingClientRect: () => ({ width: 320, height: 160 }),
      getContext: (kind: string) => (kind === "2d" ? ctx : null),
    };

    const renderer = createWaveformRenderer(canvas, { accent: "green" });
    renderer.render("assistant", 1_000, undefined, undefined, 0, 0);
    assert.ok(strokes.length > 0);
    assert.ok(strokes.every((color) => color === "#a7ff4f"));

    strokes.length = 0;
    assert.equal(renderer.setAccent("coral"), "coral");
    renderer.render("assistant", 1_050, undefined, undefined, 0, 0);
    assert.ok(strokes.length > 0);
    assert.ok(strokes.every((color) => color === "#ff9e7d"));

    strokes.length = 0;
    assert.equal(renderer.setAccent("invalid; background:url(x)"), "green");
    renderer.render("user", 1_100, undefined, undefined, 0, 0);
    assert.ok(strokes.length > 0);
    assert.ok(strokes.every((color) => color === "#49ffc5"));
    renderer.destroy();
  });

  it("keeps web/index.html swatches, web/styles.css presets and CSP (no inline styles) in sync", () => {
    const html = readFileSync(new URL("../web/index.html", import.meta.url), "utf8");
    const css = readFileSync(new URL("../web/styles.css", import.meta.url), "utf8");
    assert.doesNotMatch(html, /\sstyle=/iu, "CSP style-src 'self' forbids inline style attributes");
    const htmlOptions = [...html.matchAll(/data-accent-option="([a-z]+)"/gu)].map((match) => match[1]);
    assert.deepEqual(htmlOptions, [...ACCENT_PRESET_IDS]);
    for (const id of ACCENT_PRESET_IDS) {
      assert.ok(css.includes(`.accent-swatch[data-accent-option="${id}"]`), `CSS swatch rule for ${id}`);
      if (id !== DEFAULT_ACCENT_ID) {
        assert.ok(css.includes(`body[data-accent="${id}"]`), `CSS theme block for ${id}`);
      }
    }
  });
});
