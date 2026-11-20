// Render the edit plan of an audio recording to one finished file: every kept
// range is trimmed, the pieces are joined with 5 ms fades, and an optional
// voice chain (rumble filter, noise reduction, compression, loudness) runs on
// the joined result. Loudness uses two passes: the first measures the joined
// voice, the second applies one fixed gain so the level does not pump.
import { mkdtemp, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { run } from "./process.js";
import { JOIN_FADE_SECONDS } from "./render-video.js";

const num = (value) => Number(value.toFixed(6)).toString();

/**
 * Voice presets. `loudness` is the integrated target in LUFS (−16 is the usual
 * podcast level; −14 matches music streaming); `compressor` is FFmpeg's
 * acompressor in dB and milliseconds.
 */
export const VOICE_PRESETS = Object.freeze({
  off: null,
  light: { highpass: 70, compressor: { threshold: -18, ratio: 2, attack: 15, release: 250, makeup: 1 }, deesser: false, loudness: { target: -16, truePeak: -1.5, range: 11 } },
  podcast: { highpass: 80, compressor: { threshold: -21, ratio: 3, attack: 10, release: 200, makeup: 2 }, deesser: true, loudness: { target: -16, truePeak: -1.5, range: 9 } },
  radio: { highpass: 90, compressor: { threshold: -26, ratio: 5, attack: 5, release: 150, makeup: 3 }, deesser: true, loudness: { target: -14, truePeak: -1, range: 7 } },
});

export const DEFAULT_AUDIO_PROCESSING = Object.freeze({ preset: "podcast", denoise: false });

/** Validate a renderer or CLI processing choice; unknown values fall back to defaults. */
export function normalizeAudioProcessing(value) {
  const preset = Object.hasOwn(VOICE_PRESETS, value?.preset) ? value.preset : DEFAULT_AUDIO_PROCESSING.preset;
  return { preset, denoise: value?.denoise === true };
}

export const AUDIO_FORMATS = Object.freeze({
  mp3: { extension: "mp3", codec: (channels) => ["-c:a", "libmp3lame", "-b:a", channels > 1 ? "192k" : "128k", "-ar", "44100", "-id3v2_version", "3"] },
  m4a: { extension: "m4a", codec: (channels) => ["-c:a", "aac", "-b:a", channels > 1 ? "192k" : "128k", "-ar", "48000", "-movflags", "+faststart"] },
  wav: { extension: "wav", codec: () => ["-c:a", "pcm_s16le", "-ar", "48000"] },
});

function audioFormat(format) {
  const target = AUDIO_FORMATS[format];
  if (!target) throw new Error("Unsupported audio export format.");
  return target;
}

/** The filters that run on the joined voice, without loudness normalization. */
export function voiceFilters(processing) {
  const { preset, denoise } = normalizeAudioProcessing(processing);
  const voice = VOICE_PRESETS[preset];
  if (!voice) return [];
  const c = voice.compressor;
  return [
    `highpass=f=${voice.highpass}`,
    // Tracks the room's noise so a fan or hum is reduced without a profile.
    ...(denoise ? ["afftdn=nr=12:nf=-40:tn=1"] : []),
    `acompressor=threshold=${c.threshold}dB:ratio=${c.ratio}:attack=${c.attack}:release=${c.release}:makeup=${c.makeup}dB`,
    ...(voice.deesser ? ["deesser=i=0.4"] : []),
  ];
}

/** loudnorm for a measuring pass (`measured` null) or the final linear pass. */
export function loudnessFilter(processing, measured = null) {
  const voice = VOICE_PRESETS[normalizeAudioProcessing(processing).preset];
  if (!voice) return null;
  const { target, truePeak, range } = voice.loudness;
  const base = `loudnorm=I=${target}:TP=${truePeak}:LRA=${range}`;
  if (!measured) return `${base}:print_format=json`;
  return `${base}:measured_I=${measured.input_i}:measured_TP=${measured.input_tp}:measured_LRA=${measured.input_lra}:measured_thresh=${measured.input_thresh}:offset=${measured.target_offset}:linear=true:print_format=summary`;
}

/** The FFmpeg filter graph: kept ranges in seconds, joined, then the voice chain. */
export function audioFilterGraph(keeps, { processing, measured = null, channels = 1, fade = JOIN_FADE_SECONDS } = {}) {
  if (!keeps.length) throw new Error("The edit plan removes the entire recording.");
  const parts = [];
  keeps.forEach((keep, i) => {
    const length = keep.end - keep.start;
    const fadeLength = Math.min(fade, length / 4);
    parts.push(`[0:a:0]atrim=start=${num(keep.start)}:end=${num(keep.end)},asetpts=PTS-STARTPTS,afade=t=in:d=${num(fadeLength)},afade=t=out:st=${num(Math.max(0, length - fadeLength))}:d=${num(fadeLength)}[a${i}]`);
  });
  const joined = keeps.length === 1 ? "[a0]" : "[joined]";
  if (keeps.length > 1) parts.push(`${keeps.map((_, i) => `[a${i}]`).join("")}concat=n=${keeps.length}:v=0:a=1[joined]`);
  const loudness = loudnessFilter(processing, measured);
  // loudnorm works at 192 kHz; the encoder arguments pick the final rate.
  const chain = [...voiceFilters(processing), ...(loudness ? [loudness, "aresample=48000"] : []), `aformat=channel_layouts=${channels > 1 ? "stereo" : "mono"}`];
  parts.push(`${joined}${chain.join(",")}[aout]`);
  return parts.join(";\n");
}

/** The JSON block loudnorm prints at the end of a measuring pass. */
export function parseLoudnessMeasurement(stderr) {
  const start = stderr.lastIndexOf("{");
  const end = stderr.lastIndexOf("}");
  if (start < 0 || end < start) throw new Error("FFmpeg did not report the recording's loudness.");
  const measured = JSON.parse(stderr.slice(start, end + 1));
  for (const key of ["input_i", "input_tp", "input_lra", "input_thresh", "target_offset"]) {
    if (!Number.isFinite(Number(measured[key]))) throw new Error("The recording is too quiet to measure its loudness.");
  }
  return measured;
}

/**
 * Render `keeps` (seconds) of `inputPath` to `outputPath` as `format`
 * (mp3, m4a or wav). Writes to a temporary file first, so a failed or
 * cancelled render never leaves a half-written file under the chosen name.
 */
export async function renderAudio(inputPath, outputPath, {
  keeps, media, format = "mp3", processing = DEFAULT_AUDIO_PROCESSING, ffmpegCommand = "ffmpeg", signal, onProgress,
  runCommand = run,
} = {}) {
  const target = audioFormat(format);
  const normalized = normalizeAudioProcessing(processing);
  const channels = Math.min(2, Math.max(1, Number(media?.audioChannels) || 1));
  const total = keeps.reduce((sum, keep) => sum + keep.end - keep.start, 0);
  const twoPass = Boolean(VOICE_PRESETS[normalized.preset]);
  const directory = await mkdtemp(path.join(tmpdir(), "roughcut-audio-"));
  const partialPath = path.join(path.dirname(outputPath), `.${path.basename(outputPath, path.extname(outputPath))}.${randomUUID()}.partial.${target.extension}`);
  const progressFor = (from, span) => (line) => {
    const match = line.match(/^out_time_(?:us|ms)=(\d+)$/);
    if (match && total > 0) onProgress?.({ percent: Math.max(0, Math.min(99, Math.round(from + Number(match[1]) / 1e6 / total * span))) });
  };
  const pass = async (graph, outputArgs, { from, span, logLevel = "error" }) => {
    const graphPath = path.join(directory, `graph-${randomUUID()}.txt`);
    await writeFile(graphPath, graph, "utf8");
    const args = (scriptOption) => ["-y", "-hide_banner", "-loglevel", logLevel, "-nostats", "-progress", "pipe:2", "-i", inputPath, "-vn", scriptOption, graphPath, "-map", "[aout]", ...outputArgs];
    try { return await runCommand(ffmpegCommand, args("-/filter_complex"), { signal, onStderrLine: progressFor(from, span) }); }
    catch (error) {
      // FFmpeg before 7.0 only knows the older spelling.
      if (signal?.aborted || !/Unrecognized option|Option not found/i.test(error.message)) throw error;
      return runCommand(ffmpegCommand, args("-filter_complex_script"), { signal, onStderrLine: progressFor(from, span) });
    }
  };
  try {
    onProgress?.({ percent: 0 });
    let measured = null;
    if (twoPass) {
      const { stderr } = await pass(audioFilterGraph(keeps, { processing: normalized, channels }), ["-f", "null", "-"], { from: 0, span: 45, logLevel: "info" });
      measured = parseLoudnessMeasurement(stderr);
    }
    await pass(audioFilterGraph(keeps, { processing: normalized, measured, channels }), [...target.codec(channels), partialPath], { from: twoPass ? 45 : 0, span: twoPass ? 55 : 100 });
    if ((await stat(partialPath)).size < 200) throw new Error("FFmpeg did not produce a valid audio file.");
    await rename(partialPath, outputPath);
    onProgress?.({ percent: 100 });
    return { outputPath, durationSeconds: total, pieces: keeps.length, format, processing: normalized, measuredLoudness: measured ? Number(measured.input_i) : null };
  } catch (error) {
    if (/libmp3lame|Unknown encoder/i.test(error.message)) throw new Error("This FFmpeg build cannot write MP3. Export M4A or WAV, or run setup again.", { cause: error });
    throw error;
  } finally {
    await unlink(partialPath).catch(() => {});
    await rm(directory, { recursive: true, force: true });
  }
}
