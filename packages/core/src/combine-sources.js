// Build one source file out of several, so the single-source edit pipeline
// can work on it:
//
//   joinVideos      another recording added to the end of a video
//   replaceAudio    a separate recorder's sound placed under a video,
//                   lined up with audio-sync.js
//
// The first part of a joined file keeps its timing, so cuts and manual edits
// made before the join stay where they were.
import { randomUUID } from "node:crypto";
import { mkdtemp, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { run } from "./process.js";
import { videoBitrate } from "./render-video.js";

// Codecs a QuickTime file carries as they are, with PCM sound beside them.
const MOV_VIDEO_CODECS = new Set(["h264", "hevc", "prores", "dnxhd", "mjpeg", "mpeg4"]);

const sameRate = (a, b) => a.numerator * b.denominator === b.numerator * a.denominator;

/** Why two recordings cannot be joined without re-encoding, or null. */
export function copyJoinBlocker(first, next) {
  if (first.videoCodec !== next.videoCodec) return "video codec";
  if (first.width !== next.width || first.height !== next.height) return "frame size";
  if (!sameRate(first.frameRate, next.frameRate)) return "frame rate";
  if ((first.videoPixelFormat ?? null) !== (next.videoPixelFormat ?? null)) return "pixel format";
  return null;
}

/**
 * Sound for a copy join: each part decoded on its own (its encoder delay
 * dropped), fitted to that part's length and appended, so the sound stays
 * on the picture at every join whatever the parts' sound formats are.
 */
export function joinAudioGraph(medias) {
  const layout = medias.some((media) => media.audioChannels > 1) ? "stereo" : "mono";
  const parts = medias.map((media, i) => `[${i + 1}:a:0]aresample=48000,aformat=sample_fmts=s32:channel_layouts=${layout},apad,atrim=end=${media.duration.toFixed(6)},asetpts=PTS-STARTPTS[a${i}]`);
  return `${parts.join(";")};${medias.map((_, i) => `[a${i}]`).join("")}concat=n=${medias.length}:v=0:a=1[aout]`;
}

/** "Talk + Talk part 2.mov": joined names read in order and stay next to the first file. */
export function joinedPath(firstPath, nextPaths, extension) {
  const parsed = path.parse(firstPath);
  const names = [parsed.name, ...nextPaths.map((item) => path.parse(item).name)].join(" + ");
  return path.join(parsed.dir, `${names.slice(0, 180)}.${extension}`);
}

const concatLine = (filePath) => `file '${filePath.replaceAll("'", "'\\''")}'`;

function progressLine(total, onProgress, from = 0, span = 100) {
  return (line) => {
    const match = line.match(/^out_time_(?:us|ms)=(\d+)$/);
    if (match && total > 0) onProgress?.({ percent: Math.max(0, Math.min(99, Math.round(from + Number(match[1]) / 1e6 / total * span))) });
  };
}

async function writeAtomically(outputPath, extension, write) {
  const partialPath = path.join(path.dirname(outputPath), `.${path.basename(outputPath, path.extname(outputPath))}.${randomUUID()}.partial.${extension}`);
  try {
    await write(partialPath);
    if ((await stat(partialPath)).size < 1_000) throw new Error("FFmpeg did not produce a valid file.");
    await rename(partialPath, outputPath);
  } finally {
    await unlink(partialPath).catch(() => {});
  }
}

const timecodeArguments = (media, extension) => (["mov", "mp4", "m4v"].includes(extension) && media.sourceTimecode && media.sourceTimecode !== "00:00:00:00"
  ? ["-timecode", media.sourceTimecode]
  : []);

/** The re-encode graph: every part fitted to the first part's size and rate. */
export function joinEncodeGraph(medias) {
  const [first] = medias;
  const rate = `${first.frameRate.numerator}/${first.frameRate.denominator}`;
  const parts = medias.map((_, i) => [
    `[${i}:v:0]scale=${first.width}:${first.height}:force_original_aspect_ratio=decrease,pad=${first.width}:${first.height}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=${rate},format=yuv420p[v${i}]`,
    `[${i}:a:0]aresample=48000,aformat=channel_layouts=stereo[a${i}]`,
  ].join(";"));
  return `${parts.join(";")};${medias.map((_, i) => `[v${i}][a${i}]`).join("")}concat=n=${medias.length}:v=1:a=1[vout][aout]`;
}

/**
 * Join `paths` (with their probe results) into one file next to the first.
 * Same camera settings: the picture is copied, which is quick and lossless,
 * and the sound is stored as PCM (MOV) or FLAC (MKV) — see joinAudioGraph;
 * copying compressed sound would shift it by each part's encoder delay.
 * Otherwise the parts are re-encoded to H.264 at the first part's size.
 */
export async function joinVideos(paths, medias, {
  ffmpegCommand = "ffmpeg", signal, onProgress, runCommand = run, platform = process.platform,
} = {}) {
  if (paths.length < 2 || paths.length !== medias.length) throw new Error("Choose at least one video to add.");
  if (medias.some((media) => media.hasVideo === false)) throw new Error("Only videos can be added to a video project.");
  const [first] = medias;
  const blocker = medias.slice(1).map((media) => copyJoinBlocker(first, media)).find(Boolean) ?? null;
  const total = medias.reduce((sum, media) => sum + media.duration, 0);
  const directory = await mkdtemp(path.join(tmpdir(), "roughcut-join-"));
  try {
    if (!blocker) {
      const extension = MOV_VIDEO_CODECS.has(first.videoCodec) ? "mov" : "mkv";
      const outputPath = joinedPath(paths[0], paths.slice(1), extension);
      const listPath = path.join(directory, "parts.txt");
      await writeFile(listPath, `${paths.map(concatLine).join("\n")}\n`, "utf8");
      await writeAtomically(outputPath, extension, (partialPath) => runCommand(ffmpegCommand, [
        // -copyts: the picture keeps its own times. Without it FFmpeg shifts
        // the whole concat input by the sound's encoder delay (a priming packet
        // before zero), which this command does not even use.
        "-y", "-hide_banner", "-loglevel", "error", "-nostats", "-progress", "pipe:2", "-copyts",
        "-f", "concat", "-safe", "0", "-i", listPath, ...paths.flatMap((item) => ["-i", item]),
        "-filter_complex", joinAudioGraph(medias),
        "-map", "0:v:0", "-map", "[aout]", "-map_metadata", "1", "-c:v", "copy",
        ...(extension === "mov" ? ["-c:a", "pcm_s24le"] : ["-c:a", "flac"]),
        ...timecodeArguments(first, extension), partialPath,
      ], { signal, onStderrLine: progressLine(total, onProgress) }));
      return { outputPath, mode: "copy", reason: null };
    }
    const outputPath = joinedPath(paths[0], paths.slice(1), "mp4");
    const graphPath = path.join(directory, "graph.txt");
    await writeFile(graphPath, joinEncodeGraph(medias), "utf8");
    const fps = first.frameRate.numerator / first.frameRate.denominator;
    const encoders = platform === "darwin"
      ? [["-c:v", "h264_videotoolbox", "-b:v", `${Math.round(videoBitrate(first.width, first.height, fps) * 1.5)}M`, "-profile:v", "high"], ["-c:v", "libx264", "-preset", "medium", "-crf", "16"]]
      : [["-c:v", "libx264", "-preset", "medium", "-crf", "16"]];
    let lastError = null;
    for (const video of encoders) {
      try {
        await writeAtomically(outputPath, "mp4", (partialPath) => runCommand(ffmpegCommand, [
          "-y", "-hide_banner", "-loglevel", "error", "-nostats", "-progress", "pipe:2",
          ...paths.flatMap((item) => ["-i", item]), "-/filter_complex", graphPath,
          "-map", "[vout]", "-map", "[aout]", ...video, "-pix_fmt", "yuv420p",
          "-c:a", "aac", "-b:a", "256k", "-ar", "48000", ...timecodeArguments(first, "mp4"), partialPath,
        ], { signal, onStderrLine: progressLine(total, onProgress) }));
        return { outputPath, mode: "encode", reason: blocker };
      } catch (error) {
        lastError = error;
        if (signal?.aborted) throw error;
      }
    }
    throw lastError;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/**
 * The filter that turns recorder sound into a track for the video:
 * recorder time = video time × (1 + drift) + offset.
 */
export function syncedAudioGraph({ offset, drift = 0, duration, channels = 1 }) {
  const steps = [offset >= 0
    ? `atrim=start=${offset.toFixed(6)},asetpts=PTS-STARTPTS`
    : `adelay=delays=${Math.round(-offset * 1_000_000) / 1000}:all=1`];
  if (drift) {
    // asetrate takes whole hertz; at 192 kHz the rounding stays below 3 ppm.
    steps.push("aresample=192000", `asetrate=${Math.round(192000 * (1 + drift))}`);
  }
  steps.push("aresample=48000", `aformat=channel_layouts=${channels > 1 ? "stereo" : "mono"}`, "apad", `atrim=end=${duration.toFixed(6)}`);
  return `[1:a:0]${steps.join(",")}[synced]`;
}

/**
 * Put the recorder's sound under the video, lined up by `sync`. The picture is
 * copied as it is; the sound is stored losslessly (PCM in MOV, FLAC otherwise).
 */
export async function replaceAudio(videoPath, audioPath, {
  videoMedia, audioMedia, sync, ffmpegCommand = "ffmpeg", signal, onProgress, runCommand = run,
} = {}) {
  const extension = MOV_VIDEO_CODECS.has(videoMedia.videoCodec) ? "mov" : "mkv";
  const parsed = path.parse(videoPath);
  const outputPath = path.join(parsed.dir, `${parsed.name} + ${path.parse(audioPath).name}.${extension}`.slice(0, 240));
  const channels = Math.min(2, Math.max(1, Number(audioMedia.audioChannels) || 1));
  await writeAtomically(outputPath, extension, (partialPath) => runCommand(ffmpegCommand, [
    "-y", "-hide_banner", "-loglevel", "error", "-nostats", "-progress", "pipe:2",
    "-i", videoPath, "-i", audioPath,
    "-filter_complex", syncedAudioGraph({ offset: sync.offset, drift: sync.drift, duration: videoMedia.duration, channels }),
    "-map", "0:v:0", "-map", "[synced]", "-map_metadata", "0", "-c:v", "copy",
    ...(extension === "mov" ? ["-c:a", "pcm_s24le"] : ["-c:a", "flac"]),
    ...timecodeArguments(videoMedia, extension), partialPath,
  ], { signal, onStderrLine: progressLine(videoMedia.duration, onProgress) }));
  return { outputPath };
}
