// Microphone recordings made inside the app. The renderer captures takes with
// MediaRecorder and streams chunks here; each take is appended to its own file
// as it arrives, so a crash loses at most the last second. Finishing joins the
// takes, in order, into one lossless FLAC that opens as an audio project.
// Kept free of Electron so tests can drive it with a temporary folder.
import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, rename, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { run } from "#core/process.js";

export const MAX_CHUNK_BYTES = 16 * 1024 * 1024;
export const MAX_TAKES = 500;
const MIME_EXTENSIONS = { "audio/webm": "webm", "audio/ogg": "ogg", "audio/mp4": "m4a" };
// A short fade-in at each take's start so a join never clicks. A take ends on
// the room tone before Stop, and MediaRecorder files carry no duration to place
// a fade-out without decoding the whole take twice.
const TAKE_FADE_SECONDS = 0.01;

const pad = (value) => String(value).padStart(2, "0");

/** "2026-11-20 14-05-33": sorts by time and is valid on every file system. */
export function recordingStamp(date = new Date()) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}-${pad(date.getMinutes())}-${pad(date.getSeconds())}`;
}

export function extensionForMimeType(mimeType) {
  const base = typeof mimeType === "string" ? mimeType.split(";")[0].trim().toLowerCase() : "";
  return MIME_EXTENSIONS[base] ?? "webm";
}

/**
 * FFmpeg arguments that join files into one 48 kHz FLAC. The first
 * `untouched` inputs are an existing recording being continued: they keep
 * their timing exactly (so saved edits still line up) and get no fade.
 */
export function joinTakesArguments(takePaths, outputPath, { channels = 1, untouched = 0 } = {}) {
  if (!takePaths.length) throw new Error("Record at least one take first.");
  const layout = channels > 1 ? "stereo" : "mono";
  const inputs = takePaths.flatMap((takePath) => ["-i", takePath]);
  const pieces = takePaths.map((_, i) => `[${i}:a:0]aresample=48000,aformat=sample_fmts=s32:channel_layouts=${layout}${i < untouched ? "" : `,afade=t=in:d=${TAKE_FADE_SECONDS}`}[t${i}]`);
  const graph = takePaths.length === 1
    ? pieces[0].replace(/\[t0\]$/, "[out]")
    : `${pieces.join(";")};${takePaths.map((_, i) => `[t${i}]`).join("")}concat=n=${takePaths.length}:v=0:a=1[out]`;
  return ["-y", "-hide_banner", "-loglevel", "error", "-nostats", ...inputs, "-filter_complex", graph, "-map", "[out]", "-c:a", "flac", "-sample_fmt", "s32", "-bits_per_raw_sample", "24", outputPath];
}

/** "Episode + 2026-11-20 14-05-33.flac": the source name without earlier continuation stamps. */
export function continuationName(sourcePath, stamp) {
  const base = path.parse(sourcePath).name.replace(/( \+ \d{4}-\d{2}-\d{2} \d{2}-\d{2}-\d{2})+$/, "");
  return `${base} + ${stamp}.flac`;
}

export function createRecorderStore({ rootDirectory, now = () => new Date(), runCommand = run } = {}) {
  const recordings = new Map();
  const joinInto = async (inputs, outputPath, { channels, untouched, ffmpegCommand, signal }) => {
    const partialPath = `${outputPath}.${randomUUID()}.partial.flac`;
    try {
      await runCommand(ffmpegCommand, joinTakesArguments(inputs, partialPath, { channels, untouched }), { signal });
      await rename(partialPath, outputPath);
    } finally {
      await unlink(partialPath).catch(() => {});
    }
  };
  const takes = new Map();

  const recordingFor = (recordingId) => {
    const recording = typeof recordingId === "string" ? recordings.get(recordingId) : null;
    if (!recording) throw new Error("This recording is no longer open. Start a new recording.");
    return recording;
  };
  const takeFor = (takeId) => {
    const take = typeof takeId === "string" ? takes.get(takeId) : null;
    if (!take) throw new Error("This take is no longer being recorded.");
    return take;
  };
  const closeStream = (take) => new Promise((resolve, reject) => {
    if (!take.stream) { resolve(); return; }
    const stream = take.stream;
    take.stream = null;
    stream.end((error) => (error ? reject(error) : resolve()));
  });

  return {
    async start() {
      const stamp = recordingStamp(now());
      const directory = path.join(rootDirectory, stamp);
      await mkdir(directory, { recursive: true });
      const recording = { id: randomUUID(), stamp, directory, takeIds: [], counter: 0 };
      recordings.set(recording.id, recording);
      return { recordingId: recording.id, directory };
    },

    async startTake({ recordingId, mimeType }) {
      const recording = recordingFor(recordingId);
      if (recording.takeIds.length >= MAX_TAKES) throw new Error(`A recording can hold at most ${MAX_TAKES} takes.`);
      if ([...takes.values()].some((take) => take.recordingId === recordingId && take.stream)) throw new Error("A take is already being recorded.");
      recording.counter += 1;
      const filePath = path.join(recording.directory, `take-${String(recording.counter).padStart(2, "0")}.${extensionForMimeType(mimeType)}`);
      const take = { id: randomUUID(), recordingId, filePath, bytes: 0, stream: createWriteStream(filePath, { flags: "wx" }), error: null };
      take.stream.on("error", (error) => { take.error = error; });
      takes.set(take.id, take);
      recording.takeIds.push(take.id);
      return { takeId: take.id, index: recording.counter };
    },

    async append({ takeId, chunk }) {
      if (!(chunk instanceof Uint8Array) || chunk.byteLength > MAX_CHUNK_BYTES) throw new Error("The recorded audio chunk is invalid.");
      const take = takeFor(takeId);
      if (take.error) throw take.error;
      if (!take.stream) throw new Error("This take has already stopped.");
      if (chunk.byteLength === 0) return { bytes: take.bytes };
      await new Promise((resolve, reject) => take.stream.write(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength), (error) => (error ? reject(error) : resolve())));
      take.bytes += chunk.byteLength;
      return { bytes: take.bytes };
    },

    async stopTake({ takeId }) {
      const take = takeFor(takeId);
      await closeStream(take);
      if (take.error) throw take.error;
      return { takeId, filePath: take.filePath, bytes: take.bytes };
    },

    async discardTake({ takeId }) {
      const take = takeFor(takeId);
      await closeStream(take).catch(() => {});
      takes.delete(takeId);
      const recording = recordings.get(take.recordingId);
      if (recording) recording.takeIds = recording.takeIds.filter((id) => id !== takeId);
      await unlink(take.filePath).catch((error) => { if (error.code !== "ENOENT") throw error; });
      return { discarded: true };
    },

    /**
     * Join the recording's takes in `takeIds` order into one FLAC. With
     * `continueFrom` (a source path) the takes are added after that recording.
     */
    async finish({ recordingId, takeIds, continueFrom = null, channels = 1 }, { ffmpegCommand = "ffmpeg", signal } = {}) {
      const recording = recordingFor(recordingId);
      const order = Array.isArray(takeIds) ? takeIds : recording.takeIds;
      if (!order.length) throw new Error("Record at least one take first.");
      const chosen = order.map((takeId) => {
        if (!recording.takeIds.includes(takeId)) throw new Error("A take does not belong to this recording.");
        return takeFor(takeId);
      });
      for (const take of chosen) {
        if (take.stream) throw new Error("Stop the current take before finishing.");
        const info = await stat(take.filePath);
        if (info.size === 0) throw new Error("A take is empty. Delete it and try again.");
      }
      const outputPath = path.join(recording.directory, continueFrom ? continuationName(continueFrom, recording.stamp) : `Recording ${recording.stamp}.flac`);
      const inputs = [...(continueFrom ? [continueFrom] : []), ...chosen.map((take) => take.filePath)];
      await joinInto(inputs, outputPath, { channels, untouched: continueFrom ? 1 : 0, ffmpegCommand, signal });
      return { outputPath, takes: chosen.length };
    },

    /** Add whole files after `continueFrom` in a new recording folder. */
    async appendFiles({ continueFrom, filePaths, channels = 1 }, { ffmpegCommand = "ffmpeg", signal } = {}) {
      if (!filePaths?.length) throw new Error("Choose a file to add.");
      const stamp = recordingStamp(now());
      const directory = path.join(rootDirectory, stamp);
      await mkdir(directory, { recursive: true });
      const outputPath = path.join(directory, continuationName(continueFrom, stamp));
      await joinInto([continueFrom, ...filePaths], outputPath, { channels, untouched: 1, ffmpegCommand, signal });
      return { outputPath };
    },

    /** Forget a recording's state; files stay on disk. */
    close({ recordingId }) {
      const recording = recordings.get(recordingId);
      if (!recording) return { closed: false };
      for (const takeId of recording.takeIds) {
        const take = takes.get(takeId);
        if (take?.stream) take.stream.destroy();
        takes.delete(takeId);
      }
      recordings.delete(recordingId);
      return { closed: true };
    },

    takePath(takeId) {
      return takeFor(takeId).filePath;
    },
  };
}
