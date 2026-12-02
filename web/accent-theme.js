// Curated accent presets for the Mini App waveform, orb and ambient backdrop.
// Kept DOM-free so Node tests can verify preset safety, fallback behavior and storage handling.
// Preset IDs are a closed allow-list; user input is never interpolated into CSS or HTML.

export const DEFAULT_ACCENT_ID = "green";
export const ACCENT_PREFERENCE_KEY = "telegram-talk.accent";

export const ACCENT_PRESETS = Object.freeze([
  Object.freeze({
    id: "green",
    label: "Green",
    swatch: "#68f59d",
    waveform: Object.freeze({
      assistant: "#a7ff4f",
      user: "#49ffc5",
      working: "#70ffa2",
      idle: "#68f59d",
      subdued: "#547361",
    }),
  }),
  Object.freeze({
    id: "cyan",
    label: "Cyan",
    swatch: "#4ce8ff",
    waveform: Object.freeze({
      assistant: "#7ef2ff",
      user: "#38cfff",
      working: "#5ce1ff",
      idle: "#4ce8ff",
      subdued: "#4c6b78",
    }),
  }),
  Object.freeze({
    id: "amber",
    label: "Amber",
    swatch: "#ffbe4f",
    waveform: Object.freeze({
      assistant: "#ffe066",
      user: "#ffaa3b",
      working: "#ffc857",
      idle: "#ffbe4f",
      subdued: "#78664c",
    }),
  }),
  Object.freeze({
    id: "violet",
    label: "Violet",
    swatch: "#b884ff",
    waveform: Object.freeze({
      assistant: "#d6a6ff",
      user: "#9d6bff",
      working: "#c08cff",
      idle: "#b884ff",
      subdued: "#65567a",
    }),
  }),
  Object.freeze({
    id: "coral",
    label: "Coral",
    swatch: "#ff758f",
    waveform: Object.freeze({
      assistant: "#ff9e7d",
      user: "#ff6b8b",
      working: "#ff8484",
      idle: "#ff758f",
      subdued: "#7a555e",
    }),
  }),
  Object.freeze({
    id: "mono",
    label: "White",
    swatch: "#eef2f7",
    waveform: Object.freeze({
      assistant: "#ffffff",
      user: "#cfd8e3",
      working: "#e4eaf2",
      idle: "#dde4ee",
      subdued: "#5e6670",
    }),
  }),
]);

const PRESET_BY_ID = new Map(ACCENT_PRESETS.map((preset) => [preset.id, preset]));
const DEFAULT_PRESET = PRESET_BY_ID.get(DEFAULT_ACCENT_ID);

export const ACCENT_PRESET_IDS = Object.freeze(ACCENT_PRESETS.map((preset) => preset.id));

/** True only for a curated preset id in the closed allow-list. */
export function isAccentPresetId(value) {
  return typeof value === "string" && PRESET_BY_ID.has(value);
}

/** Return the matching curated preset, or fall back cleanly to default green. */
export function resolveAccentPreset(requested) {
  return isAccentPresetId(requested) ? PRESET_BY_ID.get(requested) : DEFAULT_PRESET;
}

/** Map a visualizer state and accent preset id to a hex stroke/particle color. */
export function waveformColorForState(state, accentId = DEFAULT_ACCENT_ID) {
  const palette = resolveAccentPreset(accentId).waveform;
  if (state === "assistant") return palette.assistant;
  if (state === "user" || state === "listening") return palette.user;
  if (state === "working") return palette.working;
  if (state === "muted" || state === "ended" || state === "error") return palette.subdued;
  return palette.idle;
}

/** Read a saved preset id safely (survives private webviews and corrupted values). */
export function readAccentPreference(storage = globalThis.localStorage) {
  try {
    const raw = storage?.getItem?.(ACCENT_PREFERENCE_KEY);
    return resolveAccentPreset(raw).id;
  } catch {
    return DEFAULT_ACCENT_ID;
  }
}

/** Persist a curated preset id only; rejects unknown or non-string values without writing. */
export function writeAccentPreference(requested, storage = globalThis.localStorage) {
  if (!isAccentPresetId(requested)) return false;
  try {
    if (typeof storage?.setItem !== "function") return false;
    storage.setItem(ACCENT_PREFERENCE_KEY, requested);
    return true;
  } catch {
    return false;
  }
}
