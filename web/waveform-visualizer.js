import { DEFAULT_ACCENT_ID, resolveAccentPreset, waveformColorForState } from "./accent-theme.js";

const POINT_COUNT = 96;
const HISTORY_SIZE = 12;
export const WAVEFORM_PARTICLE_LIMIT = 24;
export const WAVEFORM_PARTICLE_MIN_LIFE_MS = 5_000;
export const WAVEFORM_PARTICLE_MAX_LIFE_MS = 7_000;
const MAX_DEVICE_PIXEL_RATIO = 2;
const SUBDUED_STATES = new Set(["muted", "ended", "error"]);
const HEARTBEAT_STATES = new Set(["idle", "ready"]);

function clamp(value, minimum = 0, maximum = 1) {
  return Math.min(maximum, Math.max(minimum, Number(value) || 0));
}

export function normalizeWaveformSamples(samples, pointCount = POINT_COUNT) {
  const count = Math.min(256, Math.max(8, Math.floor(Number(pointCount) || POINT_COUNT)));
  const normalized = new Float32Array(count);
  if (!samples || samples.length === 0) return normalized;
  const lastSample = samples.length - 1;
  for (let index = 0; index < count; index += 1) {
    const sourceIndex = Math.round((index / (count - 1)) * lastSample);
    normalized[index] = clamp((samples[sourceIndex] - 128) / 128, -1, 1);
  }
  return normalized;
}

export function waveformPeak(samples) {
  if (!samples || samples.length === 0) return 0;
  let peak = 0;
  for (const sample of samples) peak = Math.max(peak, Math.abs((sample - 128) / 128));
  return clamp(peak);
}

function particleEmissionEligible(state, level, peak, elapsedMs, reducedMotion) {
  if (reducedMotion) return false;
  if (state === "assistant") return level >= 0.2 && peak >= 0.08 && elapsedMs >= 180;
  if (state === "user") return level >= 0.28 && peak >= 0.11 && elapsedMs >= 240;
  return false;
}

export function shouldEmitWaveformParticle({
  state,
  level,
  peak,
  elapsedMs,
  reducedMotion = false,
}) {
  return particleEmissionEligible(state, level, peak, elapsedMs, reducedMotion);
}

export function waveformParticleLifeMs(randomValue = Math.random()) {
  return (
    WAVEFORM_PARTICLE_MIN_LIFE_MS +
    clamp(randomValue) * (WAVEFORM_PARTICLE_MAX_LIFE_MS - WAVEFORM_PARTICLE_MIN_LIFE_MS)
  );
}

export function waveformParticleOpacity(ageMs, lifeMs) {
  const safeLifeMs = Math.max(1, Number(lifeMs) || 1);
  const safeAgeMs = Math.max(0, Number(ageMs) || 0);
  if (safeAgeMs >= safeLifeMs) return 0;
  const progress = safeAgeMs / safeLifeMs;
  const spark = 1 - clamp(safeAgeMs / 450);
  return Math.pow(1 - progress, 1.4) * (0.24 + spark * 0.48);
}

function fillNormalizedWaveform(samples, target) {
  if (!samples || samples.length === 0) {
    target.fill(0);
    return;
  }
  const lastSample = samples.length - 1;
  for (let index = 0; index < target.length; index += 1) {
    const sourceIndex = Math.round((index / (target.length - 1)) * lastSample);
    target[index] = clamp((samples[sourceIndex] - 128) / 128, -1, 1);
  }
}

function colorForState(state, accentId) {
  return waveformColorForState(state, accentId);
}

function amplitudeForState(state, height) {
  if (state === "assistant") return height * 0.33;
  if (state === "user") return height * 0.27;
  if (state === "listening") return height * 0.23;
  if (state === "working") return height * 0.17;
  return height * 0.12;
}

export function createWaveformRenderer(canvas, { accent = DEFAULT_ACCENT_ID } = {}) {
  const context = canvas?.getContext?.("2d");
  if (!context) throw new Error("canvas_unavailable");
  let currentAccent = resolveAccentPreset(accent).id;

  const current = new Float32Array(POINT_COUNT);
  const lastSignal = new Float32Array(POINT_COUNT);
  const history = Array.from({ length: HISTORY_SIZE }, () => ({
    atMs: Number.NEGATIVE_INFINITY,
    values: new Float32Array(POINT_COUNT),
  }));
  const particles = Array.from({ length: WAVEFORM_PARTICLE_LIMIT }, () => ({
    active: false,
    ageMs: 0,
    lifeMs: 0,
    x: 0,
    y: 0,
    vx: 0,
    vy: 0,
    phase: 0,
    wanderRadius: 0,
    radius: 0,
    color: colorForState("assistant", currentAccent),
  }));
  const motionQuery = globalThis.matchMedia?.("(prefers-reduced-motion: reduce)");
  let reducedMotion = motionQuery?.matches === true;
  let width = 0;
  let height = 0;
  let sizeDirty = true;
  let historyCursor = 0;
  let lastEmissionAtMs = Number.NEGATIVE_INFINITY;
  let lastFrameAtMs;
  let destroyed = false;

  const handleMotionPreference = (event) => {
    reducedMotion = event.matches === true;
    if (reducedMotion) for (const particle of particles) particle.active = false;
  };
  const markSizeDirty = () => {
    sizeDirty = true;
  };
  if (motionQuery?.addEventListener) motionQuery.addEventListener("change", handleMotionPreference);
  else motionQuery?.addListener?.(handleMotionPreference);
  globalThis.addEventListener?.("resize", markSizeDirty);
  const resizeObserver = globalThis.ResizeObserver
    ? new globalThis.ResizeObserver(markSizeDirty)
    : undefined;
  resizeObserver?.observe(canvas);

  function resize() {
    const nextWidth = Math.round(canvas.clientWidth || canvas.getBoundingClientRect().width);
    const nextHeight = Math.round(canvas.clientHeight || canvas.getBoundingClientRect().height);
    if (nextWidth <= 0 || nextHeight <= 0) return false;
    if (!sizeDirty && nextWidth === width && nextHeight === height) return true;
    width = nextWidth;
    height = nextHeight;
    const pixelRatio = Math.min(
      MAX_DEVICE_PIXEL_RATIO,
      Math.max(1, Number(globalThis.devicePixelRatio) || 1),
    );
    canvas.width = Math.round(width * pixelRatio);
    canvas.height = Math.round(height * pixelRatio);
    context.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
    sizeDirty = false;
    return true;
  }

  function applyProceduralState(state, nowMs, level) {
    if (SUBDUED_STATES.has(state)) {
      current.fill(0);
      return;
    }
    if (state === "working") {
      const phase = nowMs / 340;
      for (let index = 0; index < current.length; index += 1) {
        const position = index / (current.length - 1);
        current[index] = lastSignal[index] * 0.965 + Math.sin(position * 18 - phase) * 0.028;
        lastSignal[index] *= 0.988;
      }
      return;
    }
    if (!reducedMotion && HEARTBEAT_STATES.has(state) && level < 0.035) {
      const pulseTime = nowMs % 3_200;
      const first = Math.exp(-Math.pow((pulseTime - 105) / 62, 2));
      const second = Math.exp(-Math.pow((pulseTime - 285) / 78, 2)) * 0.68;
      const envelope = first + second;
      for (let index = 0; index < current.length; index += 1) {
        const position = index / (current.length - 1);
        const spatial = Math.exp(-Math.pow((position - 0.5) / 0.15, 2));
        current[index] = Math.sin((position - 0.5) * 28) * spatial * envelope * 0.11;
      }
    }
  }

  function rememberFrame(nowMs) {
    const frame = history[historyCursor];
    frame.atMs = nowMs;
    frame.values.set(current);
    historyCursor = (historyCursor + 1) % HISTORY_SIZE;
  }

  function historicFrame(nowMs, delayMs) {
    let selected;
    let smallestDifference = Number.POSITIVE_INFINITY;
    const target = nowMs - delayMs;
    for (const frame of history) {
      const difference = Math.abs(frame.atMs - target);
      if (difference < smallestDifference) {
        selected = frame;
        smallestDifference = difference;
      }
    }
    return selected?.values ?? current;
  }

  function drawLine(values, state, alpha, lineWidth, offsetX = 0, glow = 0) {
    const color = colorForState(state, currentAccent);
    const amplitude = amplitudeForState(state, height);
    const centreY = height / 2;
    const horizontalPadding = Math.min(18, width * 0.045);
    const availableWidth = Math.max(1, width - horizontalPadding * 2);
    context.save();
    context.globalAlpha = alpha;
    context.strokeStyle = color;
    context.lineWidth = lineWidth;
    context.lineCap = "round";
    context.lineJoin = "round";
    context.shadowColor = color;
    context.shadowBlur = glow;
    context.beginPath();
    context.moveTo(horizontalPadding + offsetX, centreY + values[0] * amplitude);
    for (let index = 1; index < values.length - 1; index += 1) {
      const x = horizontalPadding + (index / (values.length - 1)) * availableWidth + offsetX;
      const nextX =
        horizontalPadding + ((index + 1) / (values.length - 1)) * availableWidth + offsetX;
      const y = centreY + values[index] * amplitude;
      const nextY = centreY + values[index + 1] * amplitude;
      context.quadraticCurveTo(x, y, (x + nextX) / 2, (y + nextY) / 2);
    }
    context.lineTo(
      horizontalPadding + availableWidth + offsetX,
      centreY + values[values.length - 1] * amplitude,
    );
    context.stroke();
    context.restore();
  }

  function emitParticle(state, samples, nowMs, level) {
    if (!samples || samples.length === 0) return;
    let strongestIndex = 0;
    let strongestPeak = 0;
    for (let candidate = 0; candidate < samples.length; candidate += 1) {
      const value = Math.abs((samples[candidate] - 128) / 128);
      if (value > strongestPeak) {
        strongestIndex = candidate;
        strongestPeak = value;
      }
    }
    if (
      !particleEmissionEligible(
        state,
        level,
        clamp(strongestPeak),
        nowMs - lastEmissionAtMs,
        reducedMotion,
      )
    ) {
      return;
    }
    const particle = particles.find((candidate) => !candidate.active);
    if (!particle) return;
    const pointIndex = Math.round(
      (strongestIndex / Math.max(1, samples.length - 1)) * (current.length - 1),
    );
    const horizontalPadding = Math.min(18, width * 0.045);
    particle.active = true;
    particle.ageMs = 0;
    particle.lifeMs = waveformParticleLifeMs();
    particle.x =
      horizontalPadding +
      (pointIndex / (current.length - 1)) * Math.max(1, width - horizontalPadding * 2);
    particle.y = height / 2 + current[pointIndex] * amplitudeForState(state, height);
    const direction = current[pointIndex] >= 0 ? 1 : -1;
    particle.vx = (Math.random() - 0.5) * 4;
    particle.vy = direction * (5 + Math.random() * 5);
    particle.phase = Math.random() * Math.PI * 2;
    particle.wanderRadius = 2.5 + Math.random() * 5.5;
    particle.radius = state === "assistant" ? 1.35 : 1;
    particle.color = colorForState(state, currentAccent);
    lastEmissionAtMs = nowMs;
  }

  function renderParticles(nowMs) {
    const elapsedMs = clamp(nowMs - (lastFrameAtMs ?? nowMs), 0, 50);
    for (const particle of particles) {
      if (!particle.active) continue;
      particle.ageMs += elapsedMs;
      if (particle.ageMs >= particle.lifeMs) {
        particle.active = false;
        continue;
      }
      const elapsedSeconds = elapsedMs / 1_000;
      particle.x += particle.vx * elapsedSeconds;
      particle.y += particle.vy * elapsedSeconds;
      const spark = 1 - clamp(particle.ageMs / 450);
      const opacity = waveformParticleOpacity(particle.ageMs, particle.lifeMs);
      const drawX =
        particle.x + Math.sin(particle.ageMs / 850 + particle.phase) * particle.wanderRadius;
      context.save();
      context.globalAlpha = opacity;
      context.fillStyle = particle.color;
      context.shadowColor = particle.color;
      context.shadowBlur = 1.5 + spark * 4.5;
      context.beginPath();
      context.arc(drawX, particle.y, particle.radius * (0.9 + spark * 0.2), 0, Math.PI * 2);
      context.fill();
      context.restore();
    }
  }

  function render(state, nowMs, inputSamples, outputSamples, inputLevel = 0, outputLevel = 0) {
    if (destroyed || !resize()) return;
    const safeState = typeof state === "string" ? state : "idle";
    const selectedSamples = safeState === "assistant" ? outputSamples : inputSamples;
    const level = safeState === "assistant" ? clamp(outputLevel) : clamp(inputLevel);
    fillNormalizedWaveform(selectedSamples, current);
    if (safeState === "assistant" || safeState === "user") {
      const boost = 1.25 + level * (safeState === "assistant" ? 2.25 : 1.85);
      for (let index = 0; index < current.length; index += 1) {
        current[index] = clamp(current[index] * boost, -1, 1);
      }
      if (level > 0.035) lastSignal.set(current);
    } else {
      applyProceduralState(safeState, nowMs, level);
    }
    rememberFrame(nowMs);

    context.clearRect(0, 0, width, height);
    const subdued = SUBDUED_STATES.has(safeState);
    if (!subdued) emitParticle(safeState, selectedSamples, nowMs, level);
    if (!reducedMotion) renderParticles(nowMs);
    if (!reducedMotion) {
      const drift = safeState === "working" ? -10 : -3;
      drawLine(historicFrame(nowMs, 130), safeState, 0.09, 1, drift * 1.7);
      drawLine(historicFrame(nowMs, 65), safeState, 0.19, 1.15, drift);
    }
    drawLine(current, safeState, subdued ? 0.22 : 0.16, 5, 0, subdued ? 0 : 9);
    drawLine(current, safeState, subdued ? 0.48 : 0.96, subdued ? 1.2 : 1.65, 0, 2.5);
    lastFrameAtMs = nowMs;
  }

  function reset() {
    current.fill(0);
    lastSignal.fill(0);
    for (const frame of history) {
      frame.atMs = Number.NEGATIVE_INFINITY;
      frame.values.fill(0);
    }
    for (const particle of particles) particle.active = false;
    historyCursor = 0;
    lastEmissionAtMs = Number.NEGATIVE_INFINITY;
    lastFrameAtMs = undefined;
    sizeDirty = true;
    if (resize()) context.clearRect(0, 0, width, height);
  }

  function destroy() {
    if (destroyed) return;
    reset();
    destroyed = true;
    resizeObserver?.disconnect();
    if (motionQuery?.removeEventListener)
      motionQuery.removeEventListener("change", handleMotionPreference);
    else motionQuery?.removeListener?.(handleMotionPreference);
    globalThis.removeEventListener?.("resize", markSizeDirty);
  }

  function setAccent(nextAccent) {
    currentAccent = resolveAccentPreset(nextAccent).id;
    const activeColor = colorForState("assistant", currentAccent);
    for (const particle of particles) {
      if (particle.active) particle.color = activeColor;
    }
    return currentAccent;
  }

  return { destroy, render, reset, resize: markSizeDirty, setAccent };
}
