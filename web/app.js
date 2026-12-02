// Telegram Talk for Hermes Agent: browser side of the owner-only Mini App.
// Flow: the signed Telegram launch is exchanged for a short-lived bearer (api/exchange), the page
// opens a GPT-Live call over WebRTC (api/session carries the SDP offer, the vendor's SDP answer
// comes back), and every `session.delegation.created` event from the voice model becomes one agent
// turn through api/delegate (SSE), streamed back to the voice as `session.commentary.append`;
// tool progress goes out as `session.thinking.append`. The delegation loop follows the Hermes
// desktop client's live-voice conversation hook.
import {
  chooseOpeningGreeting,
  createFailClosedController,
  createStartupDeadline,
  openingGreetingInstruction,
} from "./talk-state.js";
import { rmsAudioLevel, smoothAudioLevel } from "./orb-visualizer.js";
import { createWaveformRenderer } from "./waveform-visualizer.js";
import {
  DEFAULT_ACCENT_ID,
  readAccentPreference,
  resolveAccentPreset,
  writeAccentPreference,
} from "./accent-theme.js";
import {
  approvalNoticeLine,
  createContextCursor,
  createDisconnectGrace,
  createPrefetchPolicy,
  createTranscriptSync,
  delegationOutcomeLine,
  tokenRefreshDelayMs,
} from "./call-support.js";

const statusEl = document.querySelector("#status");
const relaunchEl = document.querySelector("#relaunch");
const transcriptEl = document.querySelector("#transcript");
const transcriptCountEl = document.querySelector("#transcript-count");
const transcriptEmptyEl = document.querySelector("#transcript-empty");
const visualizerStage = document.querySelector("#visualizer-stage");
const orbEl = document.querySelector("#orb");
const waveformCanvas = document.querySelector("#waveform");
const muteButton = document.querySelector("#mute");
const endButton = document.querySelector("#end");
const diagnosticsEl = document.querySelector("#diagnostics");
const audioRecovery = document.querySelector("#audio-recovery");
const resumeAudioButton = document.querySelector("#resume-audio");
const voiceSelect = document.querySelector("#voice-select");
const visualizerSelect = document.querySelector("#visualizer-select");
const accentPicker = document.querySelector("#accent-picker");
const accentButtons = Array.from(document.querySelectorAll(".accent-swatch[data-accent-option]"));

const audioRecoveryTextEl = document.querySelector("#audio-recovery-text");

const VOICE_PREFERENCE_KEY = "telegram-talk.voice";
const VISUALIZER_PREFERENCE_KEY = "telegram-talk.visualizer";
const OPENING_GREETING_HISTORY_KEY = "telegram-talk.opening-greetings";
const VISUALIZER_OPTIONS = new Set(["waveform", "orb"]);
// Vendor cap: 500 tokens per append. ~4 chars/token, keep headroom.
const APPEND_CHAR_LIMIT = 1_400;
// Fragments arrive a word or two at a time (~100 a minute), so the cap is by time and chars, not
// by a small fragment count: a long run-up to the first question must reach the agent whole.
const CONTEXT_WINDOW_MS = 12 * 60_000;
const CONTEXT_MAX_FRAGMENTS = 1_500;
// Read-along turns: after this much new speech with no delegation, the agent gets the exchange as a
// background turn and prepares (createPrefetchPolicy); the voice receives its notes silently.
const PREFETCH_MIN_USER_CHARS = 450;
const PREFETCH_MIN_GAP_MS = 60_000;
// After a turn has reached the agent, the next delegation carries only what was said since it (plus
// this overlap): the per-call Hermes session already holds the earlier requests and their context.
const CONTEXT_OVERLAP_MS = 45_000;
const CLOSE_TIMEOUT_MS = 15_000;
const ICE_GATHER_TIMEOUT_MS = 10_000;
const UTTERANCE_SETTLE_MS = 1_500;
const DISCONNECT_GRACE_MS = 5_000;
const STOP_WORDS = /^(stop|stop talking|end call|end the call|goodbye|bye|that's all)[.!]?$/iu;

function newCallId() {
  try {
    return crypto.randomUUID();
  } catch {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  }
}
// One id per launch: names the saved transcript items and keeps re-sent batches idempotent.
const callId = newCallId();

const launchedAt = performance.now();
const diagnostics = {
  version: 3,
  backend: "hermes",
  startupStage: "telegram_auth",
  startupOutcome: "pending",
  stageTimingsMs: {},
  peerState: "not_started",
  dataChannelState: "not_started",
  liveSession: "not_started",
  launchToReadyMs: null,
  sessionCreatedMs: null,
  microphoneReadyMs: null,
  peerReadyMs: null,
  microphoneActivatedMs: null,
  firstSpokenResponseMs: null,
  openingGreetingOutcome: "not_started",
  microphone: "not_requested",
  microphonePermission: "unknown",
  microphoneRequests: 0,
  delegations: 0,
  delegationsSuperseded: 0,
  delegationsBackgrounded: 0,
  delegationErrors: 0,
  lastDelegationCode: null,
  toolProgressNotes: 0,
  providerErrors: 0,
  transcriptFragments: 0,
  transcriptLinesSaved: 0,
  transcriptSaveErrors: 0,
  tokenRefreshes: 0,
  tokenRefreshErrors: 0,
  usageSeconds: null,
  voiceSelected: null,
  visualizerSelected: null,
  visualizerFallbackReason: null,
  accentSelected: null,
  endOutcome: "not_ended",
  lastFatalEvent: null,
  lastFatalReason: null,
};

let talkToken = null;
let launchExpiresAtMs;
let tokenRefreshTimer;
let liveStatus = null;
// Display name for the agent, from api/exchange (`app.assistantName`); see setAssistantName.
let assistantName = "Assistant";
let disconnectGrace = null;
let peer;
let channel;
let media;
let mediaRequest;
let preparedMicrophone;
let audio;
let muted = false;
let connectionClosing = false;
let startInFlight = false;
let liveStarted = false;
let microphoneActivated = false;
let closeTimer;
let eventCounter = 0;
let transcriptLineCount = 0;
const transcript = []; // {speaker, text, startMs, endMs}
const renderedTranscriptEntries = new Set();
let activeDelegation = null; // {id, controller}
let openingGreetingPending = false;
let orbBaseState = "idle";
let orbLevel = 0;
let orbAudioContext;
let orbAnimationFrame;
let orbInputAnalyser;
let orbOutputAnalyser;
let orbInputSource;
let orbOutputSource;
let orbInputStream;
let orbOutputStream;
const orbAnalyserSamples = new WeakMap();
let selectedVoice;
let selectedVisualizer = "waveform";
let selectedAccent = DEFAULT_ACCENT_ID;
let waveformRenderer;
let talkMediaSession;
let talkMediaSessionRequest;
let failClosed = () => Promise.resolve();
const startupAbort = new AbortController();
const startupDeadline = createStartupDeadline(() => {
  diagnostics.startupOutcome = "timeout";
  diagnostics.lastFatalReason = "startup_timeout";
  renderDiagnostics();
  void failClosed();
});

// ---------------------------------------------------------------- UI plumbing (kept)
function renderDiagnostics() {
  diagnosticsEl.textContent = JSON.stringify(diagnostics, null, 2);
}
function status(text) {
  statusEl.textContent = text;
}
// Every user-facing or voice-facing mention of the agent reads this one name. Until api/exchange
// answers it is "Assistant"; static HTML says "the assistant".
function setAssistantName(name) {
  const clean = typeof name === "string" ? name.replace(/\s+/g, " ").trim().slice(0, 40) : "";
  assistantName = clean || "Assistant";
  audioRecoveryTextEl.textContent = `Your phone blocked automatic playback. Tap below to hear ${assistantName}.`;
  talkMediaSession?.setTitle(assistantName);
}
function startupStage(stage, text) {
  if (connectionClosing) return;
  diagnostics.startupStage = stage;
  diagnostics.stageTimingsMs[stage] ??= Math.round(performance.now() - launchedAt);
  status(text);
  renderDiagnostics();
}
function assertCallOpen() {
  if (connectionClosing) throw new Error("Talk closed during startup");
}
function renderMuteButton() {
  muteButton.dataset.muted = String(muted);
  muteButton.setAttribute("aria-label", muted ? "Unmute microphone" : "Mute microphone");
  talkMediaSession?.syncMuted(muted);
}
function startTalkMediaSession() {
  if (talkMediaSessionRequest || connectionClosing) return;
  try {
    if (!navigator.mediaSession) return;
  } catch {
    return;
  }
  talkMediaSessionRequest = import("./media-session.js")
    .then(({ createTalkMediaSession }) => {
      if (connectionClosing || !microphoneActivated) return;
      talkMediaSession = createTalkMediaSession({
        title: assistantName,
        isCallActive: () => microphoneActivated && !connectionClosing,
        setMicrophoneMuted,
      });
      talkMediaSession.start(muted);
    })
    .catch(() => {});
}
function setMicrophoneMuted(value) {
  if (!microphoneActivated || connectionClosing) return;
  muted = value;
  media?.getAudioTracks().forEach((track) => {
    track.enabled = !muted;
  });
  sendLive({ type: muted ? "session.input_audio.mute" : "session.input_audio.unmute" });
  renderMuteButton();
  status(muted ? "Muted" : "Listening");
  setOrbState(muted ? "muted" : "listening");
}
// Telegram Mini App bridge without the hosted SDK script (the CSP allows scripts from 'self'
// only): events go straight to the client's postEvent channel. If an SDK object is present anyway,
// it is preferred.
function postTelegramEvent(eventType, eventData = {}) {
  try {
    if (typeof window.TelegramWebviewProxy?.postEvent === "function") {
      window.TelegramWebviewProxy.postEvent(eventType, JSON.stringify(eventData));
      return true;
    }
  } catch {}
  try {
    if (typeof window.external?.notify === "function") {
      window.external.notify(JSON.stringify({ eventType, eventData }));
      return true;
    }
  } catch {}
  try {
    if (window.parent !== window) {
      const referrer = new URL(document.referrer);
      const trustedTelegramOrigin =
        referrer.protocol === "https:" &&
        (referrer.hostname === "telegram.org" || referrer.hostname.endsWith(".telegram.org"));
      if (trustedTelegramOrigin) {
        window.parent.postMessage(JSON.stringify({ eventType, eventData }), referrer.origin);
        return true;
      }
    }
  } catch {}
  return false;
}
function telegramWebApp() {
  try {
    return window.Telegram?.WebApp ?? null;
  } catch {
    return null;
  }
}
function bootstrapTelegram() {
  const webApp = telegramWebApp();
  try {
    if (webApp) {
      webApp.ready?.();
      webApp.expand?.();
      return;
    }
  } catch {}
  postTelegramEvent("web_app_ready");
  postTelegramEvent("web_app_expand");
}
// Asked only while a call is live, so a swipe-down does not drop the call by accident; cleared on
// teardown so the relaunch card and our own close() never prompt.
function setClosingConfirmation(enabled) {
  const webApp = telegramWebApp();
  try {
    if (webApp) {
      if (enabled) webApp.enableClosingConfirmation?.();
      else webApp.disableClosingConfirmation?.();
      return;
    }
  } catch {}
  postTelegramEvent("web_app_setup_closing_behavior", { need_confirmation: enabled });
}
function requestTelegramMiniAppClose() {
  setClosingConfirmation(false);
  const webApp = telegramWebApp();
  try {
    if (typeof webApp?.close === "function") {
      webApp.close();
      return true;
    }
  } catch {}
  return postTelegramEvent("web_app_close");
}
function readPreference(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function writePreference(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch {}
}
function readOpeningGreetingHistory() {
  try {
    const parsed = JSON.parse(readPreference(OPENING_GREETING_HISTORY_KEY) || "[]");
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}
function ensureVisualizerAnimation() {
  if (orbAnimationFrame === undefined) orbAnimationFrame = requestAnimationFrame(animateOrb);
}
function renderVisualizerState(nextState) {
  if (orbEl.dataset.state !== nextState) orbEl.dataset.state = nextState;
  if (document.body.dataset.talkState !== nextState) document.body.dataset.talkState = nextState;
}
function prepareWaveformRenderer() {
  if (waveformRenderer) return true;
  try {
    waveformRenderer = createWaveformRenderer(waveformCanvas, { accent: selectedAccent });
    diagnostics.visualizerFallbackReason = null;
    return true;
  } catch {
    diagnostics.visualizerFallbackReason = "canvas_unavailable";
    return false;
  }
}
function selectAccent(requested, { persist = false } = {}) {
  const preset = resolveAccentPreset(requested);
  selectedAccent = preset.id;
  document.body.dataset.accent = preset.id;
  for (const button of accentButtons) {
    const active = button.dataset.accentOption === preset.id;
    button.setAttribute("aria-checked", String(active));
  }
  diagnostics.accentSelected = preset.id;
  if (persist) writeAccentPreference(preset.id);
  waveformRenderer?.setAccent(preset.id);
  if (orbAnimationFrame === undefined && selectedVisualizer === "waveform" && waveformRenderer) {
    waveformRenderer.render(orbBaseState, performance.now(), undefined, undefined, 0, 0);
  }
  renderDiagnostics();
}
function configureAccent() {
  selectAccent(readAccentPreference());
}
function selectVisualizer(requested, { persist = false, announce = false } = {}) {
  const preferred = VISUALIZER_OPTIONS.has(requested) ? requested : "waveform";
  const next = preferred === "waveform" && !prepareWaveformRenderer() ? "orb" : preferred;
  selectedVisualizer = next;
  visualizerStage.dataset.visualizer = next;
  document.body.dataset.visualizer = next;
  orbEl.hidden = next !== "orb";
  waveformCanvas.hidden = next !== "waveform";
  visualizerSelect.value = next;
  diagnostics.visualizerSelected = next;
  if (persist) writePreference(VISUALIZER_PREFERENCE_KEY, preferred);
  if (next === "waveform") {
    waveformRenderer.reset();
    if (!connectionClosing) ensureVisualizerAnimation();
  }
  renderDiagnostics();
  if (announce) {
    status(
      next === preferred
        ? `${visualizerSelect.selectedOptions[0].text} visualizer active`
        : "Waveform unavailable — using Orb",
    );
  }
}
function configureVisualizer() {
  selectVisualizer(readPreference(VISUALIZER_PREFERENCE_KEY) || "waveform");
  visualizerSelect.disabled = false;
}
function configureVoices(live) {
  const options = Array.isArray(live?.voices)
    ? live.voices.filter((voice) => typeof voice === "string" && voice.length > 0)
    : [];
  if (options.length === 0) throw new Error("Voice selection is unavailable");
  const stored = readPreference(VOICE_PREFERENCE_KEY);
  selectedVoice = options.includes(stored)
    ? stored
    : options.includes(live.voice)
      ? live.voice
      : options[0];
  voiceSelect.replaceChildren(
    ...options.map((voice) => {
      const option = document.createElement("option");
      option.value = voice;
      option.textContent = voice[0].toUpperCase() + voice.slice(1);
      return option;
    }),
  );
  voiceSelect.value = selectedVoice;
  voiceSelect.disabled = false;
  diagnostics.voiceSelected = selectedVoice;
}
function renderOrbEnergy(level) {
  const bounded = Math.min(1, Math.max(0, level));
  orbEl.style.setProperty("--orb-scale", (1 + bounded * 0.105).toFixed(4));
  orbEl.style.setProperty("--orb-core-scale", (1 + bounded * 0.075).toFixed(4));
  orbEl.style.setProperty("--orb-glow-opacity", (0.5 + bounded * 0.38).toFixed(3));
}
function setOrbState(nextState) {
  orbBaseState = nextState;
  if (orbLevel < 0.035 || ["muted", "ended", "error"].includes(nextState)) {
    renderVisualizerState(nextState);
  }
  if (orbAnimationFrame === undefined && selectedVisualizer === "waveform" && waveformRenderer) {
    waveformRenderer.render(nextState, performance.now(), undefined, undefined, 0, 0);
  }
}
function analyserSamples(analyser) {
  if (!analyser) return undefined;
  let samples = orbAnalyserSamples.get(analyser);
  if (!samples || samples.length !== analyser.fftSize) {
    samples = new Uint8Array(analyser.fftSize);
    orbAnalyserSamples.set(analyser, samples);
  }
  analyser.getByteTimeDomainData(samples);
  return samples;
}
function animateOrb(nowMs = performance.now()) {
  const inputSamples = muted ? undefined : analyserSamples(orbInputAnalyser);
  const outputSamples = analyserSamples(orbOutputAnalyser);
  const inputLevel = muted ? 0 : rmsAudioLevel(inputSamples);
  const outputLevel = rmsAudioLevel(outputSamples);
  orbLevel = smoothAudioLevel(orbLevel, Math.max(inputLevel, outputLevel));
  const visualState = muted
    ? "muted"
    : outputLevel > 0.035
      ? "assistant"
      : inputLevel > 0.035
        ? "user"
        : orbBaseState;
  renderVisualizerState(visualState);
  if (selectedVisualizer === "orb") renderOrbEnergy(orbLevel);
  else
    waveformRenderer?.render(visualState, nowMs, inputSamples, outputSamples, inputLevel, outputLevel);
  orbAnimationFrame = requestAnimationFrame(animateOrb);
}
function prepareOrbVisualizer() {
  try {
    const AudioContextConstructor = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextConstructor) return;
    orbAudioContext ??= new AudioContextConstructor();
    if (orbAudioContext.state === "suspended") void orbAudioContext.resume().catch(() => {});
    ensureVisualizerAnimation();
  } catch {}
}
function attachOrbStream(stream, kind) {
  try {
    prepareOrbVisualizer();
    if (!orbAudioContext) return;
    if (kind === "input" && orbInputStream === stream) return;
    if (kind === "output" && orbOutputStream === stream) return;
    const analyser = orbAudioContext.createAnalyser();
    analyser.fftSize = 256;
    analyser.smoothingTimeConstant = 0.72;
    const source = orbAudioContext.createMediaStreamSource(stream);
    source.connect(analyser);
    if (kind === "input") {
      orbInputSource?.disconnect();
      orbInputSource = source;
      orbInputAnalyser = analyser;
      orbInputStream = stream;
    } else {
      orbOutputSource?.disconnect();
      orbOutputSource = source;
      orbOutputAnalyser = analyser;
      orbOutputStream = stream;
    }
  } catch {}
}
function stopOrbVisualizer() {
  if (orbAnimationFrame !== undefined) cancelAnimationFrame(orbAnimationFrame);
  orbAnimationFrame = undefined;
  try {
    orbInputSource?.disconnect();
    orbOutputSource?.disconnect();
  } catch {}
  orbInputAnalyser = undefined;
  orbOutputAnalyser = undefined;
  orbInputSource = undefined;
  orbOutputSource = undefined;
  orbInputStream = undefined;
  orbOutputStream = undefined;
  const currentContext = orbAudioContext;
  orbAudioContext = undefined;
  if (currentContext && currentContext.state !== "closed") void currentContext.close().catch(() => {});
  orbLevel = 0;
  renderOrbEnergy(0);
  waveformRenderer?.reset();
}
async function inspectMicrophonePermission() {
  try {
    const permission = await navigator.permissions?.query({ name: "microphone" });
    if (permission && ["granted", "prompt", "denied"].includes(permission.state)) {
      diagnostics.microphonePermission = permission.state;
      renderDiagnostics();
    }
  } catch {}
}
async function requestMicrophoneOnce() {
  if (media?.getAudioTracks().some((track) => track.readyState === "live")) return media;
  if (!mediaRequest) {
    diagnostics.microphone = "requested";
    diagnostics.microphoneRequests += 1;
    renderDiagnostics();
    mediaRequest = navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      video: false,
    });
  }
  try {
    return await mediaRequest;
  } catch (error) {
    mediaRequest = undefined;
    throw error;
  }
}
function prepareMicrophone() {
  if (!preparedMicrophone) {
    startupStage("microphone_permission", "Allow microphone access to start talking…");
    preparedMicrophone = requestMicrophoneOnce().then((grantedMedia) => {
      if (connectionClosing) {
        grantedMedia.getTracks().forEach((track) => track.stop());
        throw new Error("Talk closed while requesting microphone access");
      }
      media = grantedMedia;
      grantedMedia.getAudioTracks().forEach((track) => {
        track.enabled = false;
      });
      diagnostics.microphone = "granted";
      diagnostics.microphonePermission = "granted";
      diagnostics.microphoneReadyMs ??= Math.round(performance.now() - launchedAt);
      startupStage("voice_session", "Preparing voice connection…");
      renderDiagnostics();
      attachOrbStream(grantedMedia, "input");
      return grantedMedia;
    });
    void preparedMicrophone.catch((error) => {
      if (connectionClosing) return;
      diagnostics.microphone = error?.name === "NotAllowedError" ? "denied" : "failed";
      if (error?.name === "NotAllowedError") diagnostics.microphonePermission = "denied";
      renderDiagnostics();
      void failClosed();
    });
  }
  return preparedMicrophone;
}
function addTranscript(entry) {
  if (!entry?.text || renderedTranscriptEntries.has(entry.entryId)) return;
  renderedTranscriptEntries.add(entry.entryId);
  transcriptEmptyEl.remove();
  const line = document.createElement("p");
  line.className = "line";
  const name = document.createElement("b");
  name.textContent = entry.role === "user" ? "You: " : `${assistantName}: `;
  line.append(name, document.createTextNode(entry.text));
  transcriptEl.append(line);
  transcriptLineCount += 1;
  transcriptCountEl.textContent = String(transcriptLineCount);
  transcriptCountEl.setAttribute(
    "aria-label",
    `${String(transcriptLineCount)} transcript ${transcriptLineCount === 1 ? "line" : "lines"}`,
  );
  transcriptEl.scrollTop = transcriptEl.scrollHeight;
}
function telegramInitData() {
  const fromSdk = telegramWebApp()?.initData;
  if (typeof fromSdk === "string" && fromSdk) return fromSdk;
  const hash = new URLSearchParams(location.hash.replace(/^#/u, ""));
  const value = hash.get("tgWebAppData");
  if (!value) throw new Error("Open this page from the configured Telegram menu.");
  history.replaceState(null, "", `${location.pathname}${location.search}`);
  return value;
}
function hideAudioRecovery() {
  audioRecovery.classList.add("hidden");
}
function showAudioRecovery() {
  audioRecovery.classList.remove("hidden");
  status(`Audio is paused — tap Resume audio to hear ${assistantName}`);
}
async function playRemoteAudio(currentAudio) {
  try {
    await currentAudio.play();
    if (audio === currentAudio) {
      hideAudioRecovery();
      setOrbState("assistant");
    }
  } catch {
    if (audio === currentAudio) showAudioRecovery();
  }
}

// ---------------------------------------------------------------- service calls
async function serviceFetch(route, body, { signal, accept = "application/json", keepalive = false } = {}) {
  const response = await fetch(`./api/${route}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept,
      ...(talkToken ? { authorization: `Bearer ${talkToken}` } : {}),
    },
    body: JSON.stringify(body),
    cache: "no-store",
    signal,
    keepalive,
  });
  return response;
}

// While the call is open, an empty transcript batch every minute tells the service the call is still
// live, so its idle fallback (a wrap-up after a few minutes with no activity, for a killed webview)
// cannot fire during a long silence.
const ALIVE_HEARTBEAT_MS = 60_000;
let aliveTimer;
function startAliveHeartbeat() {
  clearInterval(aliveTimer);
  aliveTimer = setInterval(() => {
    if (connectionClosing || !talkToken) return;
    serviceFetch("transcript", { callId, items: [] }).catch(() => undefined);
  }, ALIVE_HEARTBEAT_MS);
}

// The service wraps the call up (follow-ups the agent promised, a recap posted to the chat) on this
// signal; without it, after a few idle minutes. Sent after the transcript flush so the wrap-up sees
// the last lines; idempotent on the service side. Skipped when no voice session was ever created.
let endSignalled = false;
async function signalCallEnd({ keepalive = false } = {}) {
  if (endSignalled || !talkToken || diagnostics.liveSession === "not_started") return;
  endSignalled = true;
  try {
    await serviceFetch("end", { callId }, { keepalive });
  } catch {
    endSignalled = false;
  }
}

// ---------------------------------------------------------------- saved transcript
// Every finalized spoken line (the user's and the voice's) plus the agent's delegated replies go to
// the service, which keeps one transcript file per call. Batched; ids are stable so the keepalive
// flush on pagehide can safely overlap an in-flight batch.
const transcriptSync = createTranscriptSync({
  callId,
  post: async (body, { keepalive }) => {
    if (!talkToken) return false;
    try {
      const response = await fetch("./api/transcript", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${talkToken}` },
        body: JSON.stringify(body),
        cache: "no-store",
        keepalive,
      });
      if (!response.ok) throw new Error(`transcript_http_${response.status}`);
      const result = await response.json().catch(() => ({}));
      diagnostics.transcriptLinesSaved += Number(result?.stored) || 0;
      renderDiagnostics();
      return true;
    } catch {
      diagnostics.transcriptSaveErrors += 1;
      renderDiagnostics();
      return false;
    }
  },
});

// ---------------------------------------------------------------- talk token refresh
// Telegram launch data is single-use, so a long call renews its bearer here instead: a valid
// token is swapped for a fresh one well before it expires (see tokenRefreshDelayMs).
function scheduleTokenRefresh(expiresAtMs) {
  clearTimeout(tokenRefreshTimer);
  if (!Number.isFinite(expiresAtMs) || connectionClosing) return;
  tokenRefreshTimer = setTimeout(() => void refreshTalkToken(), tokenRefreshDelayMs(Date.now(), expiresAtMs));
}
async function refreshTalkToken() {
  if (!talkToken || connectionClosing) return;
  try {
    const response = await fetch("./api/refresh", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${talkToken}` },
      body: "{}",
      cache: "no-store",
    });
    if (!response.ok) throw new Error(`refresh_http_${response.status}`);
    const refreshed = await response.json();
    if (typeof refreshed?.talkToken !== "string") throw new Error("refresh_malformed");
    if (connectionClosing) return;
    talkToken = refreshed.talkToken;
    diagnostics.tokenRefreshes += 1;
    scheduleTokenRefresh(refreshed.expiresAtMs);
  } catch {
    diagnostics.tokenRefreshErrors += 1;
    // Try again shortly; the current token is still valid until its own expiry.
    if (!connectionClosing) tokenRefreshTimer = setTimeout(() => void refreshTalkToken(), 60_000);
  }
  renderDiagnostics();
}

// ---------------------------------------------------------------- transcript window + delegation
function pushTranscript(fragment) {
  transcript.push(fragment);
  if (transcript.length > 2_000) transcript.splice(0, transcript.length - 1_500);
  diagnostics.transcriptFragments += 1;
}
const contextCursor = createContextCursor({ overlapMs: CONTEXT_OVERLAP_MS });
const prefetch = createPrefetchPolicy({ minUserChars: PREFETCH_MIN_USER_CHARS, minGapMs: PREFETCH_MIN_GAP_MS });
let backgroundTurns = 0;
function contextWindow() {
  return contextCursor.select(transcript, { windowMs: CONTEXT_WINDOW_MS, maxFragments: CONTEXT_MAX_FRAGMENTS });
}
// Port of delegationPrompt(): prompt = the user's last words, context = the recent exchange.
function delegationPrompt(fragments) {
  const turns = [];
  for (const fragment of fragments) {
    const last = turns.at(-1);
    if (last && last.speaker === fragment.speaker) last.text += fragment.text;
    else turns.push({ speaker: fragment.speaker, text: fragment.text });
  }
  const lastUser = [...turns].reverse().find((turn) => turn.speaker === "user");
  const prompt = (lastUser?.text ?? "").replace(/\s+/g, " ").trim();
  const context = turns
    .map((turn) => `${turn.speaker === "user" ? "User" : "Voice assistant"}: ${turn.text.replace(/\s+/g, " ").trim()}`)
    .filter((line) => !line.endsWith(": "))
    .join("\n");
  return { prompt: prompt || context.slice(-400), context };
}
// Port of chunkForCommentary(): split on sentence boundaries under the vendor append cap.
function chunkForCommentary(text, limit = APPEND_CHAR_LIMIT) {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return [];
  if (clean.length <= limit) return [clean];
  const chunks = [];
  let current = "";
  for (const sentence of clean.split(/(?<=[.!?])\s+/)) {
    if (sentence.length > limit) {
      if (current) {
        chunks.push(current);
        current = "";
      }
      for (let index = 0; index < sentence.length; index += limit) chunks.push(sentence.slice(index, index + limit));
      continue;
    }
    const candidate = current ? `${current} ${sentence}` : sentence;
    if (candidate.length > limit) {
      chunks.push(current);
      current = sentence;
    } else current = candidate;
  }
  if (current) chunks.push(current);
  return chunks;
}
function sanitizeForSpeech(text) {
  return text
    .replace(/```[\s\S]*?```/gu, " ")
    .replace(/`([^`]*)`/gu, "$1")
    .replace(/\*\*|__|~~|^#{1,6}\s*/gmu, "")
    .replace(/^\s*[-*+]\s+/gmu, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/gu, "$1")
    .replace(/\s+/g, " ")
    .trim();
}
function nextEventId(prefix) {
  eventCounter += 1;
  return `${prefix}_${eventCounter}`;
}
function sendLive(event) {
  if (channel?.readyState !== "open") return false;
  try {
    channel.send(JSON.stringify({ event_id: nextEventId(event.type.split(".").at(-1) || "evt"), ...event }));
    return true;
  } catch {
    return false;
  }
}
function think(delegationId, content) {
  const text = content.replace(/\s+/g, " ").trim().slice(0, APPEND_CHAR_LIMIT);
  if (text) sendLive({ type: "session.thinking.append", delegation_id: delegationId, content: text });
}
function speak(delegationId, content) {
  for (const chunk of chunkForCommentary(content)) {
    sendLive({ type: "session.commentary.append", delegation_id: delegationId, content: chunk });
  }
}
function instruct(content) {
  const text = content.trim().slice(0, APPEND_CHAR_LIMIT);
  if (text) sendLive({ type: "session.instructions.append", delegation_id: null, content: text });
}

async function runDelegation(delegationId, { background = false } = {}) {
  const fragments = contextWindow();
  const { prompt, context } = delegationPrompt(fragments);
  const sentThroughMs = fragments.at(-1)?.endMs;
  if (!background && prompt && STOP_WORDS.test(prompt)) {
    void endTalkAndClose();
    return;
  }
  if (background) backgroundTurns += 1;
  else prefetch.noteDelegation(Date.now());
  // A newer request supersedes the in-flight turn so the answer spoken is for what was asked last.
  // The service ends the old turn when the new one arrives; aborting its stream here would look like
  // a hang-up, which moves a turn to the background (answer → chat) instead.
  if (activeDelegation) diagnostics.delegationsSuperseded += 1;
  const controller = new AbortController();
  const mine = { id: delegationId, controller };
  activeDelegation = mine;
  diagnostics.delegations += 1;
  status(background ? `${assistantName} is reading along…` : `${assistantName} is working…`);
  if (!background) setOrbState("working");
  renderDiagnostics();
  let spokenLength = 0;
  let streamed = "";
  let completedText = null;
  let outcomeSpoken = false;
  let backgrounded = false;
  let streaming = false;
  // One truthful line per turn that ends without an answer (see delegationOutcomeLine).
  const sayOutcome = (code) => {
    const line = delegationOutcomeLine(code, assistantName);
    if (background || outcomeSpoken || line === null) return;
    outcomeSpoken = true;
    speak(delegationId, line);
  };
  try {
    const response = await serviceFetch(
      "delegate",
      background ? { delegationId, prompt: "", context, callId, mode: "background" } : { delegationId, prompt, context, callId },
      { signal: controller.signal, accept: "text/event-stream" },
    );
    if (!response.ok || !response.body) throw new Error(`delegate_http_${response.status}`);
    streaming = true;
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let boundary = buffer.indexOf("\n\n");
      while (boundary !== -1) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        boundary = buffer.indexOf("\n\n");
        const dataLine = frame.split("\n").find((line) => line.startsWith("data:"));
        if (!dataLine) continue;
        let event;
        try {
          event = JSON.parse(dataLine.slice(5).trim());
        } catch {
          continue;
        }
        if (activeDelegation !== mine) continue;
        // Any of these means the turn reached Hermes: its context is now in the session.
        if (event.type === "delta" || event.type === "tool" || event.type === "completed" || event.type === "backgrounded" || event.type === "commentary") {
          contextCursor.markDelegated(sentThroughMs);
        }
        if (background) {
          // Read-along turn: nothing is spoken; the result becomes silent notes for the voice.
          if (event.type === "delta") streamed += event.text;
          else if (event.type === "completed") completedText = event.text;
          continue;
        }
        if (event.type === "delta") {
          streamed += event.text;
          // Append only completed sentences while streaming; the tail lands on completion.
          const spoken = sanitizeForSpeech(streamed);
          const boundaryIndex = spoken.lastIndexOf(". ", spoken.length - 2);
          const cut = boundaryIndex > spokenLength ? boundaryIndex + 1 : spokenLength;
          if (cut > spokenLength) {
            speak(delegationId, spoken.slice(spokenLength, cut));
            spokenLength = cut;
          }
        } else if (event.type === "commentary") {
          speak(delegationId, sanitizeForSpeech(event.text));
        } else if (event.type === "tool") {
          diagnostics.toolProgressNotes += 1;
          think(delegationId, `${assistantName} is working: ${event.name}. Not done yet.`);
        } else if (event.type === "approval") {
          diagnostics.toolProgressNotes += 1;
          speak(delegationId, approvalNoticeLine(assistantName));
        } else if (event.type === "completed") {
          completedText = event.text;
        } else if (event.type === "backgrounded") {
          // Still running on the agent's side; the answer is posted to your chat, not spoken.
          backgrounded = true;
          diagnostics.delegationsBackgrounded += 1;
          diagnostics.lastDelegationCode = "backgrounded";
          sayOutcome("backgrounded");
        } else if (event.type === "error") {
          diagnostics.delegationErrors += 1;
          diagnostics.lastDelegationCode = event.code;
          sayOutcome(event.code);
        }
      }
    }
    if (activeDelegation === mine && background) {
      const notes = sanitizeForSpeech(completedText ?? "") || sanitizeForSpeech(streamed);
      if (notes && !/^ready:\s*nothing to add\.?$/iu.test(notes)) {
        instruct(
          `${assistantName} read along and has these notes ready (do not read them out; use them only when it clearly matters or the user asks): ${notes}`,
        );
        addTranscript({ entryId: `delegation-${delegationId}`, role: "assistant", text: `[read-along notes] ${notes}` });
        transcriptSync.add("hermes", `[read-along notes] ${notes}`, Date.now());
      }
    } else if (activeDelegation === mine && !backgrounded) {
      // The streamed deltas cover the whole turn (text before tool calls included) while
      // `completed` carries only the final message; the tail must come from the string the
      // spoken offsets were taken from.
      const streamedSpoken = sanitizeForSpeech(streamed);
      const source = streamedSpoken || sanitizeForSpeech(completedText ?? "");
      if (source.length > spokenLength) speak(delegationId, source.slice(spokenLength));
      else if (spokenLength === 0 && completedText !== null && !outcomeSpoken) {
        think(delegationId, `${assistantName} finished that request without a spoken result.`);
      }
      const transcriptText = sanitizeForSpeech(completedText ?? "") || streamedSpoken;
      if (transcriptText) {
        addTranscript({ entryId: `delegation-${delegationId}`, role: "assistant", text: transcriptText });
        transcriptSync.add("hermes", transcriptText, Date.now());
      }
    }
  } catch (error) {
    if (activeDelegation === mine && !controller.signal.aborted && !background) {
      // Before the stream: the service never got the turn. Mid-stream: it sees a hang-up and keeps
      // the turn going in the background if it can.
      const code = streaming ? "delegate_stream_lost" : "delegate_unreachable";
      diagnostics.delegationErrors += 1;
      diagnostics.lastDelegationCode = code;
      sayOutcome(code);
    }
  } finally {
    if (activeDelegation === mine) {
      activeDelegation = null;
      if (!connectionClosing) {
        status(muted ? "Muted" : "Listening");
        setOrbState(muted ? "muted" : "listening");
      }
    }
    renderDiagnostics();
  }
}

// ---------------------------------------------------------------- GPT-Live events
function handleLive(event) {
  if (connectionClosing) return;
  switch (event.type) {
    case "session.started":
      liveStarted = true;
      diagnostics.liveSession = "started";
      if (audio) audio.muted = false;
      activateMicrophoneForConversation();
      if (openingGreetingPending) {
        openingGreetingPending = false;
        const selection = chooseOpeningGreeting(readOpeningGreetingHistory());
        writePreference(OPENING_GREETING_HISTORY_KEY, JSON.stringify(selection.nextRecentIds));
        instruct(openingGreetingInstruction(selection.greeting.text));
        diagnostics.openingGreetingOutcome = "requested";
      }
      renderDiagnostics();
      return;
    case "session.input_transcript.delta":
    case "session.output_transcript.delta": {
      const speaker = event.type === "session.input_transcript.delta" ? "user" : "assistant";
      pushTranscript({ speaker, text: event.delta ?? "", startMs: event.start_ms ?? 0, endMs: event.end_ms ?? 0 });
      renderPartialTranscript(speaker, event.delta ?? "");
      transcriptSync.delta(speaker, event.delta ?? "", Date.now());
      if (speaker === "user") observeUserUtterance(event.delta ?? "");
      return;
    }
    case "session.delegation.created": {
      const id = event.delegation?.id;
      if (id) void runDelegation(id);
      return;
    }
    case "error": {
      const code = event.error?.code ?? "";
      if (code === "context_injection_incomplete") return;
      diagnostics.providerErrors += 1;
      renderDiagnostics();
      return;
    }
    case "session.closed":
      diagnostics.usageSeconds = event.usage?.seconds ?? null;
      diagnostics.lastFatalEvent = event.type;
      diagnostics.lastFatalReason = event.reason ?? "live_session_ended";
      renderDiagnostics();
      if (diagnostics.endOutcome === "not_ended") void failClosed();
      return;
    default:
      return;
  }
}
// The voice model answers a bare "stop" / "goodbye" itself and never delegates it, so the spoken
// stop phrase is judged on the user transcript once the utterance settles (desktop behaviour).
let userUtterance = "";
let utteranceTimer;
function observeUserUtterance(delta) {
  userUtterance += delta;
  prefetch.observeUser(delta);
  clearTimeout(utteranceTimer);
  utteranceTimer = setTimeout(() => {
    const utterance = userUtterance.replace(/\s+/g, " ").trim();
    userUtterance = "";
    if (connectionClosing) return;
    if (STOP_WORDS.test(utterance)) {
      void endTalkAndClose();
      return;
    }
    // The user has been talking for a while with nothing delegated: let the agent read along.
    const nowMs = Date.now();
    if (prefetch.due(nowMs, { busy: activeDelegation !== null })) {
      prefetch.fire(nowMs);
      void runDelegation(`bg-${backgroundTurns + 1}-${nowMs.toString(36)}`, { background: true });
    }
  }, UTTERANCE_SETTLE_MS);
}
// Transcript deltas arrive word by word; render per speaker turn so the panel stays readable.
let partialLine = null;
function renderPartialTranscript(speaker, delta) {
  if (!delta) return;
  if (!partialLine || partialLine.speaker !== speaker) {
    transcriptEmptyEl.remove();
    const line = document.createElement("p");
    line.className = "line";
    const name = document.createElement("b");
    name.textContent = speaker === "user" ? "You: " : `${assistantName}: `;
    const text = document.createTextNode("");
    line.append(name, text);
    transcriptEl.append(line);
    transcriptLineCount += 1;
    transcriptCountEl.textContent = String(transcriptLineCount);
    partialLine = { speaker, text };
  }
  partialLine.text.data += delta;
  transcriptEl.scrollTop = transcriptEl.scrollHeight;
}

function activateMicrophoneForConversation() {
  const connected = peer?.connectionState === "connected";
  if (microphoneActivated || connectionClosing || !liveStarted || !connected) {
    return false;
  }
  microphoneActivated = true;
  startupDeadline.finish();
  diagnostics.startupOutcome = "ready";
  startupStage("listening", muted ? "Muted" : "Listening");
  diagnostics.microphoneActivatedMs = Math.round(performance.now() - launchedAt);
  diagnostics.launchToReadyMs ??= diagnostics.microphoneActivatedMs;
  media?.getAudioTracks().forEach((track) => {
    track.enabled = !muted;
  });
  status(muted ? "Muted" : "Listening");
  setOrbState(muted ? "muted" : "listening");
  muteButton.disabled = false;
  endButton.disabled = false;
  setClosingConfirmation(true);
  startTalkMediaSession();
  renderDiagnostics();
  return true;
}

// ---------------------------------------------------------------- WebRTC session
async function waitForIceGathering(connection) {
  if (connection.iceGatheringState === "complete") return;
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      connection.removeEventListener("icegatheringstatechange", onState);
      resolve(); // trickle is fine: the vendor answers with the candidates it has
    }, ICE_GATHER_TIMEOUT_MS);
    function onState() {
      if (connection.iceGatheringState !== "complete") return;
      clearTimeout(timeout);
      connection.removeEventListener("icegatheringstatechange", onState);
      resolve();
    }
    connection.addEventListener("icegatheringstatechange", onState);
    connection.addEventListener("connectionstatechange", () => {
      if (connection.connectionState === "failed") {
        clearTimeout(timeout);
        reject(new Error("WebRTC connection failed"));
      }
    });
  });
}

async function startTalking() {
  if (connectionClosing || startInFlight) return;
  startInFlight = true;
  prepareOrbVisualizer();
  setOrbState("listening");
  try {
    const grantedMedia = await prepareMicrophone();
    assertCallOpen();
    startupStage("audio_setup", "Connecting audio…");
    const microphoneTracks = grantedMedia.getAudioTracks();
    if (microphoneTracks.length === 0) throw new Error("Microphone did not provide an audio track");
    const currentPeer = new RTCPeerConnection();
    peer = currentPeer;
    diagnostics.peerState = currentPeer.connectionState;
    const currentAudio = document.createElement("audio");
    audio = currentAudio;
    currentAudio.autoplay = true;
    currentAudio.playsInline = true;
    currentAudio.setAttribute("playsinline", "");
    currentAudio.hidden = true;
    currentAudio.addEventListener(
      "playing",
      () => {
        hideAudioRecovery();
        if (diagnostics.firstSpokenResponseMs === null) {
          diagnostics.firstSpokenResponseMs = Math.round(performance.now() - launchedAt);
          renderDiagnostics();
        }
      },
      { once: true },
    );
    document.body.append(currentAudio);
    currentPeer.addEventListener("track", (event) => {
      const stream = event.streams[0] ?? new MediaStream([event.track]);
      currentAudio.srcObject = stream;
      attachOrbStream(stream, "output");
      void playRemoteAudio(currentAudio);
    });
    microphoneTracks.forEach((track) => currentPeer.addTrack(track, grantedMedia));
    // Register the data channel before the offer so its m-line is negotiated.
    const currentChannel = currentPeer.createDataChannel("oai-events");
    channel = currentChannel;
    diagnostics.dataChannelState = currentChannel.readyState;
    currentChannel.addEventListener("open", () => {
      diagnostics.dataChannelState = "open";
      renderDiagnostics();
    });
    currentChannel.addEventListener("message", (event) => {
      let liveEvent;
      try {
        liveEvent = JSON.parse(String(event.data));
      } catch {
        return;
      }
      handleLive(liveEvent);
    });
    currentChannel.addEventListener("close", () => {
      diagnostics.dataChannelState = "closed";
      renderDiagnostics();
      if (!connectionClosing && diagnostics.endOutcome === "not_ended") void failClosed();
    });
    // `disconnected` is often transient on a phone (Wi-Fi → cellular); give it 5 s to recover.
    disconnectGrace?.dispose();
    disconnectGrace = createDisconnectGrace({
      graceMs: DISCONNECT_GRACE_MS,
      onEnd: (reason) => {
        if (connectionClosing || peer !== currentPeer) return;
        diagnostics.lastFatalReason = reason;
        renderDiagnostics();
        void failClosed();
      },
    });
    currentPeer.addEventListener("connectionstatechange", () => {
      diagnostics.peerState = currentPeer.connectionState;
      renderDiagnostics();
      if (currentPeer.connectionState === "connected") activateMicrophoneForConversation();
      if (currentPeer.connectionState === "disconnected" && !connectionClosing) status("Reconnecting…");
      disconnectGrace?.state(currentPeer.connectionState);
    });
    const offer = await currentPeer.createOffer();
    assertCallOpen();
    await currentPeer.setLocalDescription(offer);
    await waitForIceGathering(currentPeer);
    assertCallOpen();
    const sdp = currentPeer.localDescription?.sdp;
    if (!sdp) throw new Error("Missing local SDP offer");
    startupStage("voice_session", "Starting the voice session…");
    openingGreetingPending = true;
    const response = await serviceFetch("session", { sdp, voice: selectedVoice }, { signal: startupAbort.signal });
    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      throw new Error(
        body?.error === "live_key_missing"
          ? "Voice is not configured on the server (no API key)"
          : `Voice session failed (${response.status})`,
      );
    }
    const created = await response.json();
    assertCallOpen();
    if (typeof created?.transport?.sdp !== "string") throw new Error("Voice session answer is missing");
    diagnostics.sessionCreatedMs = Math.round(performance.now() - launchedAt);
    diagnostics.liveSession = "created";
    await currentPeer.setRemoteDescription({ type: "answer", sdp: created.transport.sdp });
    diagnostics.peerReadyMs = Math.round(performance.now() - launchedAt);
    renderDiagnostics();
  } catch (error) {
    if (error?.name === "NotAllowedError") {
      diagnostics.microphone = "denied";
      diagnostics.microphonePermission = "denied";
    } else if (diagnostics.microphone === "requested" && !connectionClosing) {
      diagnostics.microphone = "failed";
    }
    if (error instanceof Error) status(error.message);
    renderDiagnostics();
    await failClosed();
  }
}

function teardownRealtime() {
  talkMediaSession?.dispose();
  setClosingConfirmation(false);
  const currentMedia = media;
  const currentChannel = channel;
  const currentPeer = peer;
  const currentAudio = audio;
  media = null;
  mediaRequest = undefined;
  channel = null;
  peer = null;
  audio = null;
  muted = false;
  microphoneActivated = false;
  clearTimeout(closeTimer);
  try {
    currentMedia?.getTracks().forEach((track) => {
      try {
        track.stop();
      } catch {}
    });
  } catch {}
  try {
    if (currentChannel && currentChannel.readyState !== "closed") currentChannel.close();
  } catch {}
  try {
    if (currentPeer && currentPeer.connectionState !== "closed") currentPeer.close();
  } catch {}
  if (currentAudio) {
    try {
      currentAudio.pause();
    } catch {}
    try {
      currentAudio.srcObject = null;
      currentAudio.remove();
    } catch {}
  }
  stopOrbVisualizer();
  try {
    hideAudioRecovery();
    muteButton.disabled = true;
    renderMuteButton();
  } catch {}
}

function closeConnection() {
  startupDeadline.finish();
  startupAbort.abort();
  connectionClosing = true;
  clearTimeout(utteranceTimer);
  clearTimeout(tokenRefreshTimer);
  clearInterval(aliveTimer);
  disconnectGrace?.dispose();
  // Hanging up never kills the agent's work: the service finishes a turn that already reached it in
  // the background and posts the answer to the chat.
  if (activeDelegation) {
    activeDelegation.controller.abort();
    activeDelegation = null;
  }
  // Last lines out before the bearer is dropped (keepalive: survives the webview closing).
  void transcriptSync.flush({ keepalive: true });
  teardownRealtime();
  void signalCallEnd({ keepalive: true });
  talkToken = null;
}

async function endTalkAndClose() {
  if (connectionClosing) return;
  connectionClosing = true;
  startInFlight = true;
  endButton.disabled = true;
  diagnostics.endOutcome = "ending";
  renderDiagnostics();
  status("Ending call…");
  media?.getAudioTracks().forEach((track) => {
    track.enabled = false;
  });
  muted = true;
  renderMuteButton();
  clearTimeout(utteranceTimer);
  if (activeDelegation) {
    activeDelegation.controller.abort(); // the service backgrounds it (answer → chat)
    activeDelegation = null;
  }
  // Graceful close: ask for session.closed (carries usage), then tear down after it or a timeout.
  const closed = new Promise((resolve) => {
    closeTimer = setTimeout(resolve, Math.min(CLOSE_TIMEOUT_MS, 1_500));
    channel?.addEventListener("message", (event) => {
      try {
        const parsed = JSON.parse(String(event.data));
        if (parsed.type === "session.closed") {
          diagnostics.usageSeconds = parsed.usage?.seconds ?? null;
          resolve();
        }
      } catch {}
    });
  });
  const requested = sendLive({ type: "session.close" });
  await Promise.race([
    Promise.allSettled([requested ? closed : Promise.resolve(), transcriptSync.flush()]),
    new Promise((resolve) => setTimeout(resolve, 1_600)),
  ]);
  void signalCallEnd({ keepalive: true });
  closeConnection();
  diagnostics.endOutcome = "closed";
  renderDiagnostics();
  status("Call ended");
  setOrbState("ended");
  requestTelegramMiniAppClose();
}

failClosed = createFailClosedController({
  disableStart: () => {
    startupDeadline.finish();
    startupAbort.abort();
    if (diagnostics.startupOutcome === "pending") diagnostics.startupOutcome = "failed";
    connectionClosing = true;
    startInFlight = true;
    clearTimeout(tokenRefreshTimer);
    clearInterval(aliveTimer);
    disconnectGrace?.dispose();
    void transcriptSync.flush({ keepalive: true });
  },
  cancelRealtime: () => {
    sendLive({ type: "session.close" });
  },
  getActiveRunIds: () => (activeDelegation ? [activeDelegation.id] : []),
  cancelRuns: async (ids) => {
    if (ids.length === 0) return;
    activeDelegation?.controller.abort(); // the service backgrounds it (answer → chat)
    activeDelegation = null;
  },
  teardown: teardownRealtime,
  closeService: () => {
    void signalCallEnd({ keepalive: true });
    talkToken = null;
  },
  clearState: () => {
    transcript.length = 0;
  },
  showRelaunch: () => {
    renderDiagnostics();
    relaunchEl.classList.remove("hidden");
    setOrbState("error");
    status(
      diagnostics.startupOutcome === "timeout"
        ? "Connection timed out — close and reopen Talk to retry"
        : diagnostics.microphone === "denied"
          ? "Microphone access is blocked — allow it in Telegram or your phone's settings"
          : statusEl.textContent || "Call stopped — relaunch Talk from Telegram",
    );
  },
});

async function boot() {
  startupDeadline.start();
  bootstrapTelegram();
  // The owner check is silent: Telegram's signed launch data is verified server-side and the
  // call starts straight away. No prompt, PIN or confirmation is ever shown.
  startupStage("telegram_auth", "Connecting…");
  void inspectMicrophonePermission();
  const response = await fetch("./api/exchange", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ initData: telegramInitData() }),
    cache: "no-store",
    signal: startupAbort.signal,
  });
  if (!response.ok) throw new Error("Could not start the call. Close this and tap Talk again.");
  const exchanged = await response.json();
  assertCallOpen();
  talkToken = exchanged.talkToken;
  launchExpiresAtMs = exchanged.expiresAtMs;
  liveStatus = exchanged.live;
  setAssistantName(exchanged.app?.assistantName);
  scheduleTokenRefresh(launchExpiresAtMs);
  startAliveHeartbeat();
  startupStage("provider_check", "Checking voice availability…");
  if (!liveStatus?.available) {
    diagnostics.lastFatalReason = typeof liveStatus?.reason === "string" ? liveStatus.reason : "live_unavailable";
    throw new Error("Voice is not available on the server right now");
  }
  configureVoices(liveStatus);
  // Request permission while the first status renders; keep the track disabled until live.
  void prepareMicrophone().catch(() => {});
  status(`Connecting to ${assistantName}…`);
  setOrbState("ready");
  renderDiagnostics();
  if (!connectionClosing) void startTalking();
}

muteButton.addEventListener("click", () => {
  setMicrophoneMuted(!muted);
});
endButton.addEventListener("click", () => void endTalkAndClose());
document.querySelector("#retry-talk").addEventListener("click", () => {
  // Telegram launch data is single-use. Reloading would replay authentication.
  closeConnection();
  requestTelegramMiniAppClose();
  status("Tap Talk in Telegram to start a fresh call");
});
resumeAudioButton.addEventListener("click", () => {
  prepareOrbVisualizer();
  if (audio) void playRemoteAudio(audio);
});
voiceSelect.addEventListener("change", () => {
  selectedVoice = voiceSelect.value;
  diagnostics.voiceSelected = selectedVoice;
  writePreference(VOICE_PREFERENCE_KEY, selectedVoice);
  renderDiagnostics();
  if (channel?.readyState === "open") {
    status(`${voiceSelect.selectedOptions[0].text} will be used next call`);
  }
});
visualizerSelect.addEventListener("change", () => {
  selectVisualizer(visualizerSelect.value, { persist: true, announce: true });
});
accentPicker?.addEventListener("click", (event) => {
  const button = event.target?.closest?.(".accent-swatch[data-accent-option]");
  if (!button) return;
  selectAccent(button.dataset.accentOption, { persist: true });
});
accentPicker?.addEventListener("keydown", (event) => {
  if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
  const currentIndex = accentButtons.findIndex((button) => button.dataset.accentOption === selectedAccent);
  if (currentIndex === -1 || accentButtons.length === 0) return;
  event.preventDefault();
  const delta = event.key === "ArrowRight" ? 1 : -1;
  const nextButton = accentButtons[(currentIndex + delta + accentButtons.length) % accentButtons.length];
  selectAccent(nextButton.dataset.accentOption, { persist: true });
  nextButton.focus();
});
document.querySelector("#copy-diagnostics").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(diagnosticsEl.textContent);
    status("Safe diagnostics copied");
  } catch {
    status("Could not copy diagnostics");
  }
});
document.querySelector("#show-diagnostics").addEventListener("click", () => {
  document.querySelector("#safe-diagnostics").open = true;
});
const closeForNavigation = () => {
  if (!connectionClosing) sendLive({ type: "session.close" });
  void transcriptSync.flush({ keepalive: true });
  void signalCallEnd({ keepalive: true });
  closeConnection();
  waveformRenderer?.destroy();
};
window.addEventListener("pagehide", closeForNavigation);
window.addEventListener("beforeunload", closeForNavigation);
// Backgrounded webview: push what we have now in case Telegram kills the page without pagehide.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") void transcriptSync.flush({ keepalive: true });
});

configureAccent();
configureVisualizer();
renderDiagnostics();
boot().catch((error) => {
  if (error instanceof Error && !connectionClosing) status(error.message);
  void failClosed();
});
