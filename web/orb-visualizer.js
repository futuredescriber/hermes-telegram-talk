export function rmsAudioLevel(samples) {
  if (!samples || samples.length === 0) return 0;
  let sum = 0;
  for (const sample of samples) {
    const centered = (sample - 128) / 128;
    sum += centered * centered;
  }
  return Math.min(1, Math.sqrt(sum / samples.length) * 4.5);
}

export function smoothAudioLevel(previous, next, rise = 0.34, fall = 0.12) {
  const boundedPrevious = Math.min(1, Math.max(0, Number(previous) || 0));
  const boundedNext = Math.min(1, Math.max(0, Number(next) || 0));
  const amount = boundedNext > boundedPrevious ? rise : fall;
  return boundedPrevious + (boundedNext - boundedPrevious) * amount;
}
