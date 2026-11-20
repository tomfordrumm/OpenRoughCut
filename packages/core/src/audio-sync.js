// Line up sound from a separate recorder with a camera's own sound, the way
// editors sync dual-system audio. Both tracks are reduced to a loudness
// envelope (how the level rises and falls, which survives different
// microphones and gain), and the envelopes are cross-correlated:
//
//   1. coarse: 10 ms envelopes of the whole recordings, any offset;
//   2. fine: 1 ms envelopes of two 30 s windows, ±80 ms around the coarse
//      offset. Two windows far apart also measure clock drift between the
//      camera and the recorder.
//
// offset: recorder time = video time × (1 + drift) + offset.
import { spawn } from "node:child_process";
import { abortError } from "./process.js";

export const COARSE_RATE = 8000;
export const COARSE_HOP_SECONDS = 0.01;
export const FINE_RATE = 16000;
export const FINE_HOP_SECONDS = 0.001;
const FINE_WINDOW_SECONDS = 30;
const FINE_SEARCH_SECONDS = 0.08;
const MAX_DRIFT = 0.001; // 1000 ppm: far beyond any real clock

/**
 * Stream a file's first audio track as mono s16 PCM through `onSamples`
 * (Int16Array chunks). `start` and `duration` read only part of the file.
 */
export function streamPcm(inputPath, { rate, start = null, duration = null, ffmpegCommand = "ffmpeg", signal, onSamples, spawnProcess = spawn }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(abortError()); return; }
    const child = spawnProcess(ffmpegCommand, [
      "-hide_banner", "-loglevel", "error",
      ...(start !== null ? ["-ss", String(Math.max(0, start))] : []),
      ...(duration !== null ? ["-t", String(duration)] : []),
      "-i", inputPath, "-map", "0:a:0", "-vn", "-ac", "1", "-ar", String(rate), "-f", "s16le", "pipe:1",
    ], { stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    let carry = null;
    const onAbort = () => child.kill();
    signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout.on("data", (chunk) => {
      const buffer = carry ? Buffer.concat([carry, chunk]) : chunk;
      const usable = buffer.length - (buffer.length % 2);
      carry = usable < buffer.length ? buffer.subarray(usable) : null;
      const copy = Buffer.from(buffer.subarray(0, usable));
      onSamples(new Int16Array(copy.buffer, copy.byteOffset, usable / 2));
    });
    child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-4000); });
    child.on("error", (error) => { signal?.removeEventListener("abort", onAbort); reject(error); });
    child.on("close", (code) => {
      signal?.removeEventListener("abort", onAbort);
      if (signal?.aborted) reject(abortError());
      else if (code === 0) resolve();
      else reject(new Error(`${ffmpegCommand} exited with code ${code} while reading audio.\n${stderr.trim()}`));
    });
  });
}

/** Accumulate PCM into a log-energy envelope with one value per `hop` samples. */
export function createEnvelope(hop) {
  const values = [];
  let sum = 0;
  let count = 0;
  return {
    write(samples) {
      for (let i = 0; i < samples.length; i++) {
        const value = samples[i] / 32768;
        sum += value * value;
        if (++count === hop) { values.push(Math.log10(sum / hop + 1e-9)); sum = 0; count = 0; }
      }
    },
    finish() { return Float64Array.from(values); },
  };
}

/**
 * Turn a log-energy envelope into a zero-mean, unit-variance onset curve:
 * the level minus its local average, so steady noise and gain differences
 * drop out and the starts of words remain.
 */
export function onsetCurve(envelope, smoothing) {
  const length = envelope.length;
  const output = new Float64Array(length);
  const half = Math.max(1, Math.floor(smoothing / 2));
  const prefix = new Float64Array(length + 1);
  for (let i = 0; i < length; i++) prefix[i + 1] = prefix[i] + envelope[i];
  for (let i = 0; i < length; i++) {
    const from = Math.max(0, i - half), to = Math.min(length, i + half + 1);
    output[i] = Math.max(0, envelope[i] - (prefix[to] - prefix[from]) / (to - from));
  }
  let mean = 0;
  for (const value of output) mean += value;
  mean /= length || 1;
  let variance = 0;
  for (let i = 0; i < length; i++) { output[i] -= mean; variance += output[i] * output[i]; }
  const scale = Math.sqrt(variance / (length || 1)) || 1;
  for (let i = 0; i < length; i++) output[i] /= scale;
  return output;
}

/** In-place iterative radix-2 FFT; `inverse` scales by 1/n. */
export function fft(re, im, inverse = false) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for (let size = 2; size <= n; size <<= 1) {
    const angle = (inverse ? 2 : -2) * Math.PI / size;
    const stepRe = Math.cos(angle), stepIm = Math.sin(angle);
    for (let start = 0; start < n; start += size) {
      let wRe = 1, wIm = 0;
      for (let k = 0; k < size / 2; k++) {
        const a = start + k, b = a + size / 2;
        const tRe = re[b] * wRe - im[b] * wIm;
        const tIm = re[b] * wIm + im[b] * wRe;
        re[b] = re[a] - tRe; im[b] = im[a] - tIm;
        re[a] += tRe; im[a] += tIm;
        const nextRe = wRe * stepRe - wIm * stepIm;
        wIm = wRe * stepIm + wIm * stepRe; wRe = nextRe;
      }
    }
  }
  if (inverse) for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
}

/**
 * Cross-correlation c[lag] = Σ a[i]·b[i + lag] for every lag, through the FFT.
 * Returns { at(lag), minLag, maxLag }.
 */
export function crossCorrelation(a, b) {
  let n = 1;
  while (n < a.length + b.length) n <<= 1;
  const aRe = new Float64Array(n), aIm = new Float64Array(n), bRe = new Float64Array(n), bIm = new Float64Array(n);
  aRe.set(a); bRe.set(b);
  fft(aRe, aIm); fft(bRe, bIm);
  for (let i = 0; i < n; i++) {
    // conj(A)·B
    const re = aRe[i] * bRe[i] + aIm[i] * bIm[i];
    const im = aRe[i] * bIm[i] - aIm[i] * bRe[i];
    aRe[i] = re; aIm[i] = im;
  }
  fft(aRe, aIm, true);
  return { at: (lag) => aRe[((lag % n) + n) % n], minLag: -(a.length - 1), maxLag: b.length - 1 };
}

/** The best lag between `minLag` and `maxLag`, and how clearly it wins. */
export function bestLag(a, b, { minLag, maxLag, guard }) {
  const correlation = crossCorrelation(a, b);
  const from = Math.max(minLag, correlation.minLag), to = Math.min(maxLag, correlation.maxLag);
  let best = from, bestValue = -Infinity;
  for (let lag = from; lag <= to; lag++) {
    const value = correlation.at(lag);
    if (value > bestValue) { bestValue = value; best = lag; }
  }
  let runnerUp = -Infinity;
  for (let lag = from; lag <= to; lag++) {
    if (Math.abs(lag - best) > guard) runnerUp = Math.max(runnerUp, correlation.at(lag));
  }
  // Overlap-normalized score: 1 means the curves match where they overlap.
  const overlap = Math.max(1, Math.min(a.length, b.length - best) - Math.max(0, -best));
  return { lag: best, score: bestValue / overlap, margin: runnerUp > 0 ? bestValue / runnerUp : Infinity };
}

async function envelopeOf(inputPath, { rate, hop, start = null, duration = null, ffmpegCommand, signal }) {
  const envelope = createEnvelope(Math.round(rate * hop));
  await streamPcm(inputPath, { rate, start, duration, ffmpegCommand, signal, onSamples: (samples) => envelope.write(samples) });
  return envelope.finish();
}

/**
 * Find where `audioPath` lines up with the sound of `videoPath`.
 * @returns { offset, drift, confidence: "high" | "low", score, windows }
 */
export async function findAudioOffset(videoPath, audioPath, { videoDuration, audioDuration, ffmpegCommand = "ffmpeg", signal, onProgress = () => {} }) {
  onProgress({ stage: "camera", percent: 0 });
  const cameraCoarse = onsetCurve(await envelopeOf(videoPath, { rate: COARSE_RATE, hop: COARSE_HOP_SECONDS, ffmpegCommand, signal }), 100);
  onProgress({ stage: "recorder", percent: 35 });
  const recorderCoarse = onsetCurve(await envelopeOf(audioPath, { rate: COARSE_RATE, hop: COARSE_HOP_SECONDS, ffmpegCommand, signal }), 100);
  onProgress({ stage: "match", percent: 70 });
  const coarse = bestLag(cameraCoarse, recorderCoarse, { minLag: -Infinity, maxLag: Infinity, guard: 100 });
  const coarseOffset = coarse.lag * COARSE_HOP_SECONDS;
  if (coarse.score < 0.15 || coarse.margin < 1.25) {
    throw new Error("Could not match the recorder’s sound to the camera’s. Check that the camera recorded sound of the same take.");
  }

  // Overlap of the two recordings, in video time.
  const overlapStart = Math.max(0, -coarseOffset);
  const overlapEnd = Math.min(videoDuration, audioDuration - coarseOffset);
  const overlap = overlapEnd - overlapStart;
  const centers = overlap > 4 * FINE_WINDOW_SECONDS
    ? [overlapStart + overlap * 0.2, overlapStart + overlap * 0.8]
    : [overlapStart + overlap / 2];
  const windows = [];
  for (const [index, center] of centers.entries()) {
    signal?.throwIfAborted();
    const length = Math.min(FINE_WINDOW_SECONDS, overlap);
    const start = Math.max(overlapStart, center - length / 2);
    const recorderStart = start + coarseOffset - FINE_SEARCH_SECONDS;
    const camera = onsetCurve(await envelopeOf(videoPath, { rate: FINE_RATE, hop: FINE_HOP_SECONDS, start, duration: length, ffmpegCommand, signal }), 50);
    const recorderEnvelope = await envelopeOf(audioPath, { rate: FINE_RATE, hop: FINE_HOP_SECONDS, start: Math.max(0, recorderStart), duration: length + 2 * FINE_SEARCH_SECONDS, ffmpegCommand, signal });
    // A window that starts before the recorder does is padded with its quietest level.
    const lead = Math.round(Math.max(0, -recorderStart) / FINE_HOP_SECONDS);
    const padded = lead ? Float64Array.from([...new Array(lead).fill(Math.min(...recorderEnvelope)), ...recorderEnvelope]) : recorderEnvelope;
    const recorder = onsetCurve(padded, 50);
    const search = Math.round(FINE_SEARCH_SECONDS / FINE_HOP_SECONDS);
    const fine = bestLag(camera, recorder, { minLag: 0, maxLag: 2 * search, guard: 10 });
    const offset = recorderStart + fine.lag * FINE_HOP_SECONDS - start;
    windows.push({ at: start, offset, score: fine.score });
    onProgress({ stage: "match", percent: 75 + Math.round((index + 1) / centers.length * 20) });
  }
  const usable = windows.filter((window) => window.score >= 0.2);
  let offset = coarseOffset;
  let drift = 0;
  if (usable.length === 2) {
    const [first, second] = usable;
    const measured = (second.offset - first.offset) / (second.at - first.at);
    // Below a millisecond over the whole overlap, drift is measurement noise.
    if (Math.abs(measured) <= MAX_DRIFT && Math.abs(measured * overlap) >= 0.001) drift = measured;
    offset = first.offset - first.at * drift;
  } else if (usable.length === 1) {
    offset = usable[0].offset;
  }
  onProgress({ stage: "done", percent: 100 });
  return {
    offset: Number(offset.toFixed(4)),
    drift: Number(drift.toFixed(7)),
    confidence: usable.length && coarse.margin >= 1.6 ? "high" : "low",
    score: Number(coarse.score.toFixed(3)),
    windows,
  };
}
