// Render every kept range as its own video file, with a few frames of the
// recording beyond each edge (handles), like the media an editor keeps behind
// a trimmed clip. A compositor lays the pieces end to end itself and can draw a
// transition across a join from real frames on both sides. The pieces carry no
// sound: the joined sound comes from renderVideo or renderAudio, so the voice
// stays one track and sync does not depend on how the pieces are placed.
//
// manifest.json describes the pieces in frames of the source frame rate and in
// seconds; a piece shows its kept range from `handleBefore` on.
import { mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { run } from "./process.js";
import { videoBitrate } from "./render-video.js";

export const DEFAULT_HANDLE_SECONDS = 0.5;
export const PIECES_MANIFEST = "openroughcut-pieces-v1";

/** Seconds of input seeking before a piece: the trim filter finds the exact frame after it. */
const SEEK_LEAD_SECONDS = 2;

const num = (value) => Number(value.toFixed(6)).toString();
const round = (value) => Math.round(value * 1e6) / 1e6;

/**
 * Where each piece starts and ends in the source and in the program, with
 * handles clipped to the recording. `keeps` are frames: [{ startFrame, endFrame }].
 */
export function piecePlan(keeps, { frameRate, durationFrames, handleSeconds = DEFAULT_HANDLE_SECONDS }) {
  if (!keeps.length) throw new Error("The edit plan removes the entire recording.");
  const handle = Math.max(0, Math.round(handleSeconds * frameRate.numerator / frameRate.denominator));
  let cursor = 0;
  return keeps.filter((keep) => keep.endFrame > keep.startFrame).map((keep, index) => {
    const handleBefore = Math.min(handle, keep.startFrame);
    const handleAfter = Math.max(0, Math.min(handle, durationFrames - keep.endFrame));
    const length = keep.endFrame - keep.startFrame;
    const piece = {
      index,
      sourceStartFrame: keep.startFrame,
      sourceEndFrame: keep.endFrame,
      handleBeforeFrames: handleBefore,
      handleAfterFrames: handleAfter,
      programStartFrame: cursor,
      programEndFrame: cursor + length,
    };
    cursor += length;
    return piece;
  });
}

/** FFmpeg arguments for one piece: video only, constant frame rate, short GOP for seeking. */
export function pieceArguments({ inputPath, outputPath, startSeconds, endSeconds, frameRate, width, height, sourceWidth, sourceHeight, encoder }) {
  const fps = frameRate.numerator / frameRate.denominator;
  const seek = Math.max(0, startSeconds - SEEK_LEAD_SECONDS);
  const resize = width && height && (width !== sourceWidth || height !== sourceHeight)
    ? `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,`
    : "";
  const filter = `trim=start=${num(startSeconds - seek)}:end=${num(endSeconds - seek)},setpts=PTS-STARTPTS,${resize}setsar=1,format=yuv420p`;
  const video = encoder === "videotoolbox"
    ? ["-c:v", "h264_videotoolbox", "-b:v", `${videoBitrate(width, height, fps)}M`, "-profile:v", "high"]
    : ["-c:v", "libx264", "-preset", "medium", "-crf", "18"];
  return [
    "-y", "-hide_banner", "-loglevel", "error", "-nostats",
    ...(seek > 0 ? ["-ss", num(seek)] : []),
    "-i", inputPath,
    "-map", "0:v:0", "-vf", filter, "-an", "-sn", "-dn",
    ...video,
    "-g", String(Math.max(1, Math.round(fps))),
    "-fps_mode", "cfr", "-r", `${frameRate.numerator}/${frameRate.denominator}`,
    "-movflags", "+faststart",
    outputPath,
  ];
}

/** Frames FFmpeg actually wrote: the manifest states them, not the plan's arithmetic. */
async function countFrames(file, { ffprobeCommand, runCommand, signal }) {
  const { stdout } = await runCommand(ffprobeCommand, ["-v", "error", "-select_streams", "v:0", "-count_packets", "-show_entries", "stream=nb_read_packets", "-of", "csv=p=0", file], { signal });
  const frames = Number.parseInt(String(stdout).trim(), 10);
  if (!Number.isFinite(frames)) throw new Error(`Could not count the frames of ${path.basename(file)}.`);
  return frames;
}

async function pool(items, limit, worker) {
  let next = 0;
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next++];
      await worker(item);
    }
  });
  await Promise.all(lanes);
}

/**
 * Render each kept range of `inputPath` (frames, as in an edit plan) with
 * handles into `outputDir`: piece-000.mp4… and manifest.json. The folder is
 * replaced as a whole, so a failed or cancelled render leaves the old one.
 */
export async function renderPieces(inputPath, outputDir, {
  keeps, media, projectResolution, handleSeconds = DEFAULT_HANDLE_SECONDS, concurrency = 2,
  ffmpegCommand = "ffmpeg", ffprobeCommand = "ffprobe", signal, onProgress,
  runCommand = run, platform = process.platform,
} = {}) {
  const { frameRate } = media;
  const frameSeconds = frameRate.denominator / frameRate.numerator;
  const width = projectResolution?.width ?? media.width;
  const height = projectResolution?.height ?? media.height;
  const durationFrames = Math.floor(media.duration / frameSeconds + 1e-6);
  const plan = piecePlan(keeps, { frameRate, durationFrames, handleSeconds });
  const total = plan.reduce((sum, p) => sum + p.sourceEndFrame - p.sourceStartFrame + p.handleBeforeFrames + p.handleAfterFrames, 0);
  const partialDir = path.join(path.dirname(outputDir), `.${path.basename(outputDir)}.${randomUUID()}.partial`);
  await mkdir(partialDir, { recursive: true });
  const encoders = platform === "darwin" ? ["videotoolbox", "x264"] : ["x264"];
  let done = 0;
  const pieces = [];
  try {
    onProgress?.({ percent: 0 });
    await pool(plan, Math.max(1, concurrency), async (piece) => {
      const file = `piece-${String(piece.index).padStart(3, "0")}.mp4`;
      const output = path.join(partialDir, file);
      const startFrame = piece.sourceStartFrame - piece.handleBeforeFrames;
      const endFrame = piece.sourceEndFrame + piece.handleAfterFrames;
      let lastError = null;
      for (const encoder of encoders) {
        try {
          await runCommand(ffmpegCommand, pieceArguments({
            inputPath, outputPath: output, startSeconds: startFrame * frameSeconds, endSeconds: endFrame * frameSeconds,
            frameRate, width, height, sourceWidth: media.width, sourceHeight: media.height, encoder,
          }), { signal });
          if ((await stat(output)).size < 1_000) throw new Error("FFmpeg did not produce a valid video.");
          lastError = null;
          break;
        } catch (error) {
          lastError = error;
          await rm(output, { force: true });
          if (signal?.aborted) throw error;
        }
      }
      if (lastError) throw lastError;
      const frames = await countFrames(output, { ffprobeCommand, runCommand, signal });
      pieces[piece.index] = {
        file,
        ...piece,
        frames,
        expectedFrames: endFrame - startFrame,
        sourceStart: round(piece.sourceStartFrame * frameSeconds),
        sourceEnd: round(piece.sourceEndFrame * frameSeconds),
        programStart: round(piece.programStartFrame * frameSeconds),
        programEnd: round(piece.programEndFrame * frameSeconds),
        handleBefore: round(piece.handleBeforeFrames * frameSeconds),
        handleAfter: round(piece.handleAfterFrames * frameSeconds),
      };
      done += endFrame - startFrame;
      onProgress?.({ percent: Math.min(99, Math.round(done / total * 100)) });
    });
    const manifest = {
      format: PIECES_MANIFEST,
      frameRate,
      width,
      height,
      durationFrames: plan.at(-1).programEndFrame,
      duration: round(plan.at(-1).programEndFrame * frameSeconds),
      handleSeconds,
      pieces,
    };
    await writeFile(path.join(partialDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    await rm(outputDir, { recursive: true, force: true });
    await rename(partialDir, outputDir);
    onProgress?.({ percent: 100 });
    return manifest;
  } finally {
    await rm(partialDir, { recursive: true, force: true });
  }
}
