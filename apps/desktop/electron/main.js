import { assertTrustedSender } from "../src/ipc-policy.js";
import { app, BrowserWindow, dialog, ipcMain, protocol, shell, systemPreferences } from "electron";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createAppLogger } from "../src/app-logger.js";
import { analyzeSource, assertAnalysisOptions, assertSettings, assertTranscriptionModelId, exportSource } from "../src/desktop-pipeline.js";
import { createMediaResponse } from "../src/media-stream.js";
import { previewKeyframeOptions } from "../src/playback.js";
import { reconcileProxyMetadata } from "../src/proxy-metadata.js";
import { inspectRuntimeDependencies, installMissingDependencies } from "../src/runtime-dependencies.js";
import { createRecorderStore } from "../src/recording.js";
import { createRendererErrorFilter, rendererErrorRecord } from "../src/renderer-errors.js";
import { computeWaveform, waveformResolution } from "../src/waveform.js";
import { LAST_TAKE_DUPLICATE_MODE, savedDuplicateMode } from "#core/duplicate-modes.js";
import { isNaturalOrder, normalizeArrangement } from "#core/arrangement.js";
import { findAudioOffset } from "#core/audio-sync.js";
import { joinVideos, replaceAudio } from "#core/combine-sources.js";
import { isAudioOnly, probeMedia } from "#core/media.js";
import { normalizeAudioProcessing } from "#core/render-audio.js";
import { run } from "#core/process.js";
import { PROJECT_RESOLUTIONS as PROJECT_RESOLUTION_OPTIONS, resolveProjectResolution } from "#core/resolution.js";
import { secondsToFrames } from "#core/segments.js";
import { analysisIsCurrent, SESSION_VERSION } from "#core/session.js";
import { exportFitsMedia, timelineExportFor } from "#core/timeline-export.js";
import { DEFAULT_TRANSCRIPTION_MODEL_ID } from "#core/transcription-models.js";
import { savedWordTiming, wordTimingBounds } from "#core/word-timing.js";

const devServerUrl = app.isPackaged ? null : process.env.VITE_DEV_SERVER_URL;
const mediaSources = new Map();
const mediaTokens = new Map();
const MAX_SESSION_BYTES = 50 * 1024 * 1024;
const PROJECT_RESOLUTIONS = new Set(Object.keys(PROJECT_RESOLUTION_OPTIONS));
const PROXY_ID = /^[a-f0-9]{24}$/;
const PARTIAL_PROXY = /\.partial\.mp4$/;
const PARTIAL_PROXY_MAX_AGE = 24 * 60 * 60 * 1_000;
const VIDEO_PROBE_TIMEOUT_MS = 60_000;
const VIDEO_EXTENSIONS = ["mov", "mp4", "m4v", "mkv", "webm"];
const AUDIO_EXTENSIONS = ["mp3", "wav", "m4a", "aac", "flac", "ogg", "opus", "aif", "aiff", "webm"];
let activeOperation = null;
let recorder = null;
const shouldLogRendererError = createRendererErrorFilter();

function logRendererError(report) {
  const record = rendererErrorRecord(report);
  if (shouldLogRendererError(record)) appLogger.error("renderer.error", record.message, record);
}
let runtimeStatus = null;
let selectedTranscriptionModelId = DEFAULT_TRANSCRIPTION_MODEL_ID;
let recoveryWrite = Promise.resolve();
let appLogger = {
  filePath: null,
  info: () => {},
  warn: () => {},
  error: () => {},
};
const flushApproved = new WeakSet();
const flushTimers = new WeakMap();

protocol.registerSchemesAsPrivileged([{ scheme: "roughcut-media", privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } }]);

// `stage` and `detail` let the renderer show localized, step-by-step progress;
// `message` stays as the English log line.
function sendProgress(sender, operation, phase, message, percent = null, { stage = null, detail = null } = {}) {
  if (!sender.isDestroyed()) sender.send("operation:progress", { operation, phase, message, percent, stage, detail });
}

async function runOperation(event, operation, task) {
  if (activeOperation) throw new Error(`${activeOperation.operation} is already running. Cancel it before starting another task.`);
  const controller = new AbortController();
  activeOperation = { operation, controller, senderId: event.sender.id };
  try {
    return await task(controller.signal);
  } catch (error) {
    appLogger.error("operation.failed", error, { operation });
    if (error.name === "AbortError") sendProgress(event.sender, operation, "cancelled", "Operation cancelled");
    throw error;
  } finally {
    if (activeOperation?.controller === controller) activeOperation = null;
  }
}

function cancelOperation(event) {
  if (!activeOperation || activeOperation.senderId !== event.sender.id) return { cancelled: false };
  const operation = activeOperation.operation;
  activeOperation.controller.abort();
  return { cancelled: true, operation };
}

function autosavePath() {
  return path.join(app.getPath("userData"), "recovery-session.json");
}

async function writeJsonAtomic(filePath, value) {
  await mkdir(path.dirname(filePath), { recursive: true });
  const temporaryPath = `${filePath}.${randomUUID()}.tmp`;
  const serialized = `${JSON.stringify(value, null, 2)}\n`;
  if (Buffer.byteLength(serialized, "utf8") > MAX_SESSION_BYTES) throw new Error("This session is too large to save safely.");
  await writeFile(temporaryPath, serialized, "utf8");
  try {
    await rename(temporaryPath, filePath);
  } catch (error) {
    if (!['EEXIST', 'EPERM'].includes(error.code)) {
      await unlink(temporaryPath).catch(() => {});
      throw error;
    }
    const backupPath = `${filePath}.${randomUUID()}.bak`;
    let backedUp = false;
    try {
      await rename(filePath, backupPath);
      backedUp = true;
    } catch (backupError) {
      if (backupError.code !== "ENOENT") {
        await unlink(temporaryPath).catch(() => {});
        throw backupError;
      }
    }
    try {
      await rename(temporaryPath, filePath);
      if (backedUp) await unlink(backupPath).catch(() => {});
    } catch (replaceError) {
      if (backedUp) await rename(backupPath, filePath).catch(() => {});
      await unlink(temporaryPath).catch(() => {});
      throw replaceError;
    }
  }
}

function writeRecovery(document) {
  recoveryWrite = recoveryWrite.catch(() => {}).then(() => writeJsonAtomic(autosavePath(), document));
  return recoveryWrite;
}

function clearRecovery() {
  recoveryWrite = recoveryWrite.catch(() => {}).then(async () => {
    try {
      await unlink(autosavePath());
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  });
  return recoveryWrite;
}

async function refreshRuntimeStatus(modelId = selectedTranscriptionModelId) {
  try {
    selectedTranscriptionModelId = assertTranscriptionModelId(modelId);
    runtimeStatus = await inspectRuntimeDependencies({
      resourcesPath: process.resourcesPath,
      userDataPath: app.getPath("userData"),
      developmentRoot: app.isPackaged ? null : path.resolve(import.meta.dirname, "..", "..", ".."),
      selectedModelId: selectedTranscriptionModelId,
    });
    appLogger.info("runtime.checked", {
      platform: runtimeStatus.platform,
      arch: runtimeStatus.arch,
      coreReady: runtimeStatus.coreReady,
      transcriptionReady: runtimeStatus.transcriptionReady,
      ffmpegSource: runtimeStatus.ffmpeg.source,
      ffprobeSource: runtimeStatus.ffprobe.source,
      ffprobeCommand: runtimeStatus.ffprobe.command,
      whisperSource: runtimeStatus.whisper.source,
    });
    return runtimeStatus;
  } catch (error) {
    appLogger.error("runtime.check.failed", error);
    throw error;
  }
}

async function currentRuntimeStatus() {
  return runtimeStatus ?? refreshRuntimeStatus();
}

async function probeSelectedVideo(sourcePath, ffprobeCommand) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), VIDEO_PROBE_TIMEOUT_MS);
  try {
    return await probeMedia(sourcePath, { signal: controller.signal, ffprobeCommand });
  } catch (error) {
    if (!controller.signal.aborted) throw error;
    throw new Error("Video inspection took more than one minute. Copy the file to a local folder and try again.", { cause: error });
  } finally {
    clearTimeout(timeout);
  }
}

function resultForSource(sourcePath, media, { sessionPath = null } = {}) {
  const sourceId = randomUUID();
  const mediaToken = randomUUID();
  mediaSources.set(sourceId, { sourcePath, media, mediaToken, sessionPath });
  mediaTokens.set(mediaToken, sourcePath);
  return { sourceId, sourceUrl: `roughcut-media://source/${mediaToken}`, name: path.basename(sourcePath), media };
}

function videoSourceForId(sourceId) {
  const source = sourceForId(sourceId);
  if (isAudioOnly(source.media)) throw new Error("This works in video projects only.");
  return source;
}

function audioSourceForId(sourceId) {
  const source = sourceForId(sourceId);
  if (!isAudioOnly(source.media)) throw new Error("Only audio projects can be continued.");
  return source;
}

// A continued recording takes over the open project: same project file, a new
// source id for the longer audio.
function replaceSource(previousId, sourcePath, media) {
  const previous = sourceForId(previousId);
  const result = resultForSource(sourcePath, media, { sessionPath: previous.sessionPath });
  mediaSources.delete(previousId);
  mediaTokens.delete(previous.mediaToken);
  return { ...result, sessionPath: previous.sessionPath, continued: true };
}

function registerMediaPath(filePath) {
  const token = randomUUID();
  mediaTokens.set(token, filePath);
  return `roughcut-media://source/${token}`;
}

function proxyCacheDirectory() {
  return path.join(app.getPath("cache"), "roughcut", "previews");
}

function proxyMetadata(source, signature) {
  const dimensions = isAudioOnly(source.media) ? { width: null, height: null } : proxyDimensions(source.media.width, source.media.height);
  return {
    version: 3,
    id: signature,
    sourceName: path.basename(source.sourcePath),
    width: dimensions.width,
    height: dimensions.height,
    duration: source.media.duration,
    createdAt: new Date().toISOString(),
  };
}

function proxyDimensions(width, height) {
  const scale = Math.min(1, 1280 / width, 720 / height);
  return {
    width: Math.max(2, Math.round(width * scale / 2) * 2),
    height: Math.max(2, Math.round(height * scale / 2) * 2),
  };
}

async function cleanupPartialProxies(cacheDirectory) {
  const entries = await readdir(cacheDirectory, { withFileTypes: true });
  const cutoff = Date.now() - PARTIAL_PROXY_MAX_AGE;
  await Promise.all(entries
    .filter((entry) => entry.isFile() && PARTIAL_PROXY.test(entry.name))
    .map(async (entry) => {
      const filePath = path.join(cacheDirectory, entry.name);
      const info = await stat(filePath).catch(() => null);
      if (info && info.mtimeMs < cutoff) await unlink(filePath).catch(() => {});
    }));
}

async function writeProxyMetadata(cacheDirectory, source, signature) {
  const metadataPath = path.join(cacheDirectory, `${signature}.json`);
  let existing = null;
  try {
    existing = JSON.parse(await readFile(metadataPath, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
  }
  const { metadata, needsWrite } = reconcileProxyMetadata(existing, proxyMetadata(source, signature));
  if (needsWrite) await writeFile(metadataPath, `${JSON.stringify(metadata, null, 2)}\n`, "utf8");
}

async function listProxyCache(activeSourceId) {
  const cacheDirectory = proxyCacheDirectory();
  await mkdir(cacheDirectory, { recursive: true });
  await cleanupPartialProxies(cacheDirectory);
  const activeSignature = mediaSources.get(activeSourceId)?.previewSignature ?? null;
  const entries = await readdir(cacheDirectory, { withFileTypes: true });
  const proxies = await Promise.all(entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".mp4") && PROXY_ID.test(path.basename(entry.name, ".mp4")))
    .map(async (entry) => {
      const id = path.basename(entry.name, ".mp4");
      const filePath = path.join(cacheDirectory, entry.name);
      const fileInfo = await stat(filePath);
      let metadata = null;
      try {
        const parsed = JSON.parse(await readFile(path.join(cacheDirectory, `${id}.json`), "utf8"));
        if ([1, 2, 3].includes(parsed?.version) && parsed.id === id) metadata = parsed;
      } catch {}
      return {
        id,
        sourceName: sanitizeText(metadata?.sourceName, 500) || "Unknown source (older proxy)",
        width: Number(metadata?.width) || null,
        height: Number(metadata?.height) || null,
        duration: Number(metadata?.duration) || null,
        size: fileInfo.size,
        modifiedAt: fileInfo.mtime.toISOString(),
        current: id === activeSignature,
      };
    }));
  proxies.sort((first, second) => Number(second.current) - Number(first.current) || second.modifiedAt.localeCompare(first.modifiedAt));
  return { cacheLocation: cacheDirectory, totalSize: proxies.reduce((sum, item) => sum + item.size, 0), proxies };
}

async function deleteProxyCacheEntries(ids) {
  if (!Array.isArray(ids) || ids.length > 10_000 || ids.some((id) => typeof id !== "string" || !PROXY_ID.test(id))) throw new Error("Invalid proxy selection.");
  const cacheDirectory = proxyCacheDirectory();
  const deletedIds = [];
  for (const id of new Set(ids)) {
    const proxyPath = path.join(cacheDirectory, `${id}.mp4`);
    try {
      await unlink(proxyPath);
      deletedIds.push(id);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    await unlink(path.join(cacheDirectory, `${id}.json`)).catch((error) => { if (error.code !== "ENOENT") throw error; });
    await unlink(path.join(cacheDirectory, `${id}.peaks`)).catch((error) => { if (error.code !== "ENOENT") throw error; });
    for (const [token, filePath] of mediaTokens) if (filePath === proxyPath) mediaTokens.delete(token);
    for (const source of mediaSources.values()) if (source.previewSignature === id) source.previewSignature = null;
  }
  return { deletedIds };
}

function sourceForId(sourceId) {
  if (typeof sourceId !== "string") throw new Error("Choose a source recording first.");
  const source = mediaSources.get(sourceId);
  if (!source) throw new Error("The source recording is no longer available. Choose or reopen it.");
  return source;
}

function assertProjectResolution(value) {
  const resolution = value ?? "source";
  if (!PROJECT_RESOLUTIONS.has(resolution)) throw new Error("Unsupported project resolution.");
  return resolution;
}

function assertExportFormat(value) {
  const format = value ?? "final-cut";
  timelineExportFor(format);
  return format;
}

function assertRanges(value, { actions = false } = {}) {
  if (!Array.isArray(value) || value.length > 100_000) throw new Error("The edit range list is invalid.");
  return value.map((range) => {
    if (!range || typeof range !== "object") throw new Error("An edit range is invalid.");
    const start = Number(actions ? range.start : range.startFrame);
    const end = Number(actions ? range.end : range.endFrame);
    if (!Number.isFinite(start) || !Number.isFinite(end)) throw new Error("An edit range has invalid timing.");
    if (actions) {
      if (!['keep', 'remove'].includes(range.action)) throw new Error("An edit range has an invalid action.");
      return {
        id: typeof range.id === "string" ? range.id.slice(0, 100) : randomUUID(),
        action: range.action,
        start,
        end,
        originKey: typeof range.originKey === "string" ? range.originKey.slice(0, 100) : null,
      };
    }
    return { startFrame: start, endFrame: end };
  });
}

function clampRange(start, end, maximum) {
  const a = Math.max(0, Math.min(maximum, start));
  const b = Math.max(0, Math.min(maximum, end));
  return a <= b ? [a, b] : [b, a];
}

function sanitizedFrameRanges(value, durationFrames) {
  return assertRanges(value).map((range) => {
    const [startFrame, endFrame] = clampRange(Math.round(range.startFrame), Math.round(range.endFrame), durationFrames);
    return { startFrame, endFrame };
  }).filter((range) => range.endFrame > range.startFrame);
}

function sanitizedManualOverrides(value, duration) {
  const ids = new Set();
  return assertRanges(value, { actions: true }).map((range) => {
    const [start, end] = clampRange(range.start, range.end, duration);
    let id = range.id;
    if (ids.has(id)) id = randomUUID();
    ids.add(id);
    return { ...range, id, start, end };
  }).filter((range) => range.end > range.start);
}

// The playing order; null when it is the recording's own order.
function sanitizedArrangement(value, duration) {
  if (!Array.isArray(value) || !value.length) return null;
  if (value.length > 10_000) throw new Error("The clip order is invalid.");
  const blocks = normalizeArrangement(value.map((block) => ({ start: Number(block?.start), end: Number(block?.end) })), duration);
  return isNaturalOrder(blocks, duration) ? null : blocks;
}

function sanitizeText(value, maximum = 2_000) {
  return typeof value === "string" ? value.slice(0, maximum) : "";
}

function sanitizedAnalysis(value, media) {
  const durationFrames = secondsToFrames(media.duration, media.frameRate);
  const automaticRemovals = sanitizedFrameRanges(value?.automaticRemovals ?? [], durationFrames);
  const silenceRemovals = sanitizedFrameRanges(value?.silenceRemovals ?? [], durationFrames);
  const textCandidates = Array.isArray(value?.textCandidates) ? value.textCandidates.slice(0, 5_000).map((item) => {
    const [start, end] = clampRange(Number(item?.start), Number(item?.end), media.duration);
    return {
      id: sanitizeText(item?.id, 100) || randomUUID(),
      reason: item?.reason === "false-start" ? "false-start" : item?.reason === "non-verbal" ? "non-verbal" : "repeated-take",
      start,
      end,
      confidence: Math.max(0, Math.min(1, Number(item?.confidence) || 0)),
      similarity: Math.max(0, Math.min(1, Number(item?.similarity) || 0)),
      removedText: sanitizeText(item?.removedText, 500),
      keptText: sanitizeText(item?.keptText, 500),
      applied: item?.applied === true,
      method: item?.method === LAST_TAKE_DUPLICATE_MODE ? item.method : "rules",
      canApply: item?.canApply !== false,
      autoEligible: item?.autoEligible === true,
      groupId: sanitizeText(item?.groupId, 100),
      attemptId: sanitizeText(item?.attemptId, 100),
      winnerId: sanitizeText(item?.winnerId, 100),
      keptRanges: Array.isArray(item?.keptRanges) ? item.keptRanges.slice(0, 200).map(r => { const [start, end] = clampRange(Number(r.start), Number(r.end), media.duration); return { start, end }; }).filter(r => r.end > r.start) : null,
      requiresFactConfirmation: item?.requiresFactConfirmation === true,
      requiresQualityConfirmation: item?.requiresQualityConfirmation === true,
      requiresContextConfirmation: item?.requiresContextConfirmation === true,
      reviewNote: sanitizeText(item?.reviewNote, 1_000),
    };
  }).filter((item) => item.end > item.start) : [];
  const transcriptSegments = Array.isArray(value?.transcript?.segments) ? value.transcript.segments.slice(0, 30_000).map((item) => {
    const [start, end] = clampRange(Number(item?.start), Number(item?.end), media.duration);
    const segment = { start, end, text: sanitizeText(item?.text, 1_000) };
    const words = savedWordTiming({ ...segment, words: item?.words, wordTimingBounds: item?.wordTimingBounds });
    return words.length ? { ...segment, words, wordTimingBounds: wordTimingBounds({ ...segment, wordTimingBounds: item?.wordTimingBounds }) } : segment;
  }).filter((item) => item.end > item.start && item.text) : [];
  return {
    automaticRemovals,
    silenceRemovals,
    textCandidates,
    textEditSummary: value?.textEditSummary ? { reviewPolicy: sanitizeText(value.textEditSummary.reviewPolicy, 50), wholeChainCount: Number(value.textEditSummary.wholeChainCount) || 0, selectedGroups: Number(value.textEditSummary.selectedGroups) || 0, conflictingGroups: Number(value.textEditSummary.conflictingGroups) || 0, windowCount: Number(value.textEditSummary.windowCount) || 0, model: sanitizeText(value.textEditSummary.model, 100), lexicalPairs: Number(value.textEditSummary.lexicalPairs) || 0, rewriteChainPairs: Number(value.textEditSummary.rewriteChainPairs) || 0, verifiedUnits: Number(value.textEditSummary.verifiedUnits) || 0, verificationFailures: Number(value.textEditSummary.verificationFailures) || 0, untimedSuggestions: Number(value.textEditSummary.untimedSuggestions) || 0 } : null,
    transcript: transcriptSegments.length ? { language: sanitizeText(value?.transcript?.language, 30) || "unknown", segments: transcriptSegments } : null,
  };
}

async function previewSignatureFor(source) {
  const info = await stat(source.sourcePath);
  return createHash("sha256").update(`roughcut-preview-v3\0${source.sourcePath}\0${info.size}\0${info.mtimeMs}`).digest("hex").slice(0, 24);
}

// Waveform peaks are cached next to the playback proxy and share its id, so the
// storage manager removes both together. One computation per source at a time.
const waveformJobs = new Map();
async function sourceWaveform(source, { ffmpegCommand = "ffmpeg" } = {}) {
  const signature = await previewSignatureFor(source);
  const cacheDirectory = proxyCacheDirectory();
  const peaksPath = path.join(cacheDirectory, `${signature}.peaks`);
  try {
    const cached = await readFile(peaksPath);
    // Peaks cached at a coarser rate than this version draws are read again.
    if (cached.length > 1 && cached[0] >= waveformResolution(source.media.duration)) return { peaksPerSecond: cached[0], peaks: new Uint8Array(cached.subarray(1)) };
  } catch (error) { if (error.code !== "ENOENT") throw error; }
  if (!waveformJobs.has(signature)) {
    const job = (async () => {
      const result = await computeWaveform(source.sourcePath, { durationSeconds: source.media.duration, ffmpegCommand });
      await mkdir(cacheDirectory, { recursive: true });
      const temporaryPath = `${peaksPath}.${randomUUID()}.tmp`;
      await writeFile(temporaryPath, Buffer.concat([Buffer.from([result.peaksPerSecond]), Buffer.from(result.peaks)]));
      await rename(temporaryPath, peaksPath);
      return result;
    })().finally(() => waveformJobs.delete(signature));
    waveformJobs.set(signature, job);
  }
  return waveformJobs.get(signature);
}

async function preparePreview(source, sender, { signal, ffmpegCommand = "ffmpeg" } = {}) {
  const signature = await previewSignatureFor(source);
  const cacheDirectory = proxyCacheDirectory();
  const outputPath = path.join(cacheDirectory, `${signature}.mp4`);
  const temporaryPath = path.join(cacheDirectory, `${signature}.${randomUUID()}.partial.mp4`);
  await mkdir(cacheDirectory, { recursive: true });
  await cleanupPartialProxies(cacheDirectory);
  try {
    const cached = await stat(outputPath);
    if (cached.size > 0) {
      source.previewSignature = signature;
      await writeProxyMetadata(cacheDirectory, source, signature);
      sendProgress(sender, "preview", "done", "Preview proxy ready", 100);
      return { previewUrl: registerMediaPath(outputPath), cached: true };
    }
  } catch {}

  const progressLine = (line) => {
    const match = line.match(/^out_time_(?:us|ms)=(\d+)$/);
    if (!match) return;
    const seconds = Number(match[1]) / 1_000_000;
    const percent = Math.max(0, Math.min(99, Math.round(seconds / source.media.duration * 100)));
    sendProgress(sender, "preview", "running", `Building playback proxy · ${percent}%`, percent);
  };
  const common = [
    "-y", "-hide_banner", "-loglevel", "error", "-i", source.sourcePath,
    "-map", "0:v:0", "-map", "0:a:0?", "-vf", "scale=1280:720:force_original_aspect_ratio=decrease:force_divisible_by=2",
    ...previewKeyframeOptions(source.media.frameRate),
    "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", "-progress", "pipe:2", "-nostats",
  ];
  sendProgress(sender, "preview", "running", "Building Chromium playback proxy…", 0);
  try {
    if (isAudioOnly(source.media)) {
      // An audio recording plays from an AAC copy: any source codec, accurate seeks.
      await run(ffmpegCommand, ["-y", "-hide_banner", "-loglevel", "error", "-i", source.sourcePath, "-map", "0:a:0", "-vn", "-c:a", "aac", "-b:a", "160k", "-movflags", "+faststart", "-progress", "pipe:2", "-nostats", temporaryPath], { onStderrLine: progressLine, signal });
      if ((await stat(temporaryPath)).size < 200) throw new Error("FFmpeg did not produce a valid audio preview.");
    } else try {
      if (process.platform !== "darwin") throw new Error("Hardware encoding is not available on this platform.");
      await run(ffmpegCommand, [...common, "-c:v", "h264_videotoolbox", "-b:v", "2500k", "-pix_fmt", "yuv420p", temporaryPath], { onStderrLine: progressLine, signal });
      if ((await stat(temporaryPath)).size < 1_000) throw new Error("The hardware encoder did not produce a valid proxy.");
    } catch (error) {
      await unlink(temporaryPath).catch(() => {});
      if (signal?.aborted) throw error;
      await run(ffmpegCommand, [...common, "-c:v", "libx264", "-preset", "veryfast", "-crf", "28", "-pix_fmt", "yuv420p", temporaryPath], { onStderrLine: progressLine, signal });
      if ((await stat(temporaryPath)).size < 1_000) throw new Error("FFmpeg did not produce a valid proxy.");
    }
    await rename(temporaryPath, outputPath);
    source.previewSignature = signature;
    await writeProxyMetadata(cacheDirectory, source, signature);
    sendProgress(sender, "preview", "done", "Preview proxy ready", 100);
    return { previewUrl: registerMediaPath(outputPath), cached: false };
  } catch (error) {
    await unlink(temporaryPath).catch(() => {});
    sendProgress(sender, "preview", "error", error.message);
    throw error;
  }
}

function manualFrames(overrides, frameRate) {
  return (overrides ?? []).map((item) => ({
    action: item.action,
    startFrame: secondsToFrames(item.start, frameRate),
    endFrame: secondsToFrames(item.end, frameRate),
  }));
}

function sessionDocument(session, source, sessionPath = null) {
  const settings = assertSettings(session.settings);
  const projectResolution = assertProjectResolution(session.projectResolution);
  const exportFormat = assertExportFormat(session.exportFormat);
  const audioProcessing = normalizeAudioProcessing(session.audioProcessing);
  const includeTranscript = session.includeTranscript === true;
  const removeNonVerbal = session.removeNonVerbal === true;
  const { textConfidence, transcriptionModelId, duplicateMode } = assertAnalysisOptions(session);
  const analysis = sanitizedAnalysis(session.analysis, source.media);
  const manualOverrides = sanitizedManualOverrides(session.manualOverrides ?? [], source.media.duration);
  const arrangement = sanitizedArrangement(session.arrangement, source.media.duration);
  const analysisSignature = analysisIsCurrent(session.analysisSignature, { settings, includeTranscript, removeNonVerbal, textConfidence, transcriptionModelId, duplicateMode })
    ? session.analysisSignature
    : null;
  return {
    version: SESSION_VERSION,
    sourcePath: source.sourcePath,
    sessionPath,
    savedAt: new Date().toISOString(),
    settings,
    projectResolution,
    exportFormat,
    audioProcessing,
    includeTranscript,
    removeNonVerbal,
    textConfidence,
    duplicateMode,
    transcriptionModelId,
    analysisSignature,
    analysis,
    manualOverrides,
    arrangement,
  };
}

async function loadSessionFile(filePath, { recovery = false } = {}) {
  const fileInfo = await stat(filePath);
  if (fileInfo.size > MAX_SESSION_BYTES) throw new Error("This session file is too large.");
  const session = JSON.parse(await readFile(filePath, "utf8"));
  if (![1, SESSION_VERSION].includes(session.version) || !session.sourcePath || !session.settings) {
    throw new Error("This is not a supported OpenRoughCut session.");
  }
  try {
    await stat(session.sourcePath);
  } catch (error) {
    if (error.code === "ENOENT") throw new Error(`Source media is missing: ${session.sourcePath}. Restore it to this location before reopening the project.`);
    throw error;
  }
  const runtime = await currentRuntimeStatus();
  if (!runtime.ffprobe.ready) throw new Error("FFprobe is required before a session can be opened.");
  const media = await probeMedia(session.sourcePath, { ffprobeCommand: runtime.ffprobe.command });
  const settings = assertSettings(session.settings);
  const projectResolution = assertProjectResolution(session.projectResolution);
  const savedFormat = assertExportFormat(session.exportFormat);
  const exportFormat = exportFitsMedia(savedFormat, media) ? savedFormat : "mp3";
  const audioProcessing = normalizeAudioProcessing(session.audioProcessing);
  const analysis = sanitizedAnalysis(session.analysis, media);
  const manualOverrides = sanitizedManualOverrides(session.manualOverrides ?? [], media.duration);
  const arrangement = sanitizedArrangement(session.arrangement, media.duration);
  const includeTranscript = session.version === 1 ? Boolean(analysis.transcript) : session.includeTranscript === true;
  const removeNonVerbal = session.removeNonVerbal === true;
  const { textConfidence, transcriptionModelId, duplicateMode } = assertAnalysisOptions({
    duplicateMode: savedDuplicateMode(session.duplicateMode),
    textConfidence: session.textConfidence ?? 0.9,
    transcriptionModelId: session.transcriptionModelId ?? DEFAULT_TRANSCRIPTION_MODEL_ID,
  });
  const analysisSignature = session.version === 1
    ? null
    : typeof session.analysisSignature === "string" ? session.analysisSignature : null;
  const storedSessionPath = recovery ? sanitizeText(session.sessionPath, 5_000) || null : filePath;
  return {
    version: SESSION_VERSION,
    settings,
    projectResolution,
    exportFormat,
    audioProcessing,
    includeTranscript,
    removeNonVerbal,
    textConfidence,
    duplicateMode,
    transcriptionModelId,
    analysisSignature,
    analysis,
    manualOverrides,
    arrangement,
    ...resultForSource(session.sourcePath, media, { sessionPath: storedSessionPath }),
    sessionPath: storedSessionPath,
    recovered: recovery,
    savedAt: sanitizeText(session.savedAt, 100) || null,
  };
}

function rendererEntryUrl() {
  return devServerUrl ? new URL(devServerUrl).href : pathToFileURL(path.join(import.meta.dirname, "../dist/index.html")).href;
}

function registerIpc() {
  const handle = (channel, handler) => ipcMain.handle(channel, (event, ...args) => {
    assertTrustedSender(event, rendererEntryUrl());
    return handler(event, ...args);
  });
  ipcMain.on("session:flush-complete", (event) => {
    try { assertTrustedSender(event, rendererEntryUrl()); } catch { return; }
    const window = BrowserWindow.fromWebContents(event.sender);
    if (!window || flushApproved.has(window)) return;
    flushApproved.add(window);
    clearTimeout(flushTimers.get(window));
    if (activeOperation?.senderId === event.sender.id) activeOperation.controller.abort();
    window.close();
  });

  handle("runtime:status", async (_event, request) => refreshRuntimeStatus(request?.transcriptionModelId ?? selectedTranscriptionModelId));

  handle("runtime:install", async (event, request) => runOperation(event, "setup", async (signal) => {
    const modelId = assertTranscriptionModelId(request?.transcriptionModelId ?? selectedTranscriptionModelId);
    const before = await refreshRuntimeStatus(modelId);
    sendProgress(event.sender, "setup", "running", "Preparing OpenRoughCut…", 0);
    await installMissingDependencies(before, {
      signal,
      onProgress: ({ stage, label, received, total }) => {
        const percent = total ? Math.max(0, Math.min(99, Math.round(received / total * 100))) : null;
        const message = stage === "install" ? `Installing ${label}…` : `Downloading ${label}${percent === null ? "" : ` · ${percent}%`}`;
        sendProgress(event.sender, "setup", "running", message, percent);
      },
    });
    const after = await refreshRuntimeStatus();
    if (!after.coreReady) throw new Error("The editing engine was installed but could not be started. Try setup again or reinstall OpenRoughCut.");
    const message = after.transcriptionReady ? "OpenRoughCut is ready" : "Video editing is ready";
    sendProgress(event.sender, "setup", "done", message, 100);
    return after;
  }));

  handle("operation:cancel", (event) => cancelOperation(event));

  handle("diagnostics:renderer-error", async (_event, report) => {
    logRendererError(report);
    return { logged: true };
  });

  handle("diagnostics:show-logs", async () => {
    if (!appLogger.filePath) throw new Error("The diagnostic log is not available yet.");
    appLogger.info("diagnostics.log.revealed");
    shell.showItemInFolder(appLogger.filePath);
    return { path: appLogger.filePath };
  });

  handle("video:choose", async (_event, request) => {
    let sourcePath = null;
    const audio = request?.kind === "audio";
    try {
      const selected = await dialog.showOpenDialog({
        title: audio ? "Choose audio for new project" : "Choose video for new project",
        properties: ["openFile"],
        filters: [audio ? { name: "Audio", extensions: AUDIO_EXTENSIONS } : { name: "Video", extensions: VIDEO_EXTENSIONS }],
      });
      if (selected.canceled || !selected.filePaths[0]) {
        appLogger.info("video.open.cancelled");
        return null;
      }
      sourcePath = selected.filePaths[0];
      appLogger.info("video.open.selected", { sourcePath });
      const runtime = await currentRuntimeStatus();
      if (!runtime.ffprobe.ready) throw new Error("FFprobe is not available. Complete setup before opening a video.");
      const media = await probeSelectedVideo(sourcePath, runtime.ffprobe.command);
      appLogger.info("video.open.succeeded", {
        sourcePath,
        duration: media.duration,
        width: media.width,
        height: media.height,
        videoCodec: media.videoCodec,
        audioCodec: media.audioCodec,
        frameRate: media.frameRate,
        hasVideo: media.hasVideo,
      });
      if (!audio && isAudioOnly(media)) throw new Error("This file has no video. Switch to Audio mode to open it.");
      return resultForSource(sourcePath, media);
    } catch (error) {
      appLogger.error("video.open.failed", error, { sourcePath });
      throw error;
    }
  });

  handle("video:prepare-preview", async (event, request) => {
    const source = sourceForId(request?.sourceId);
    const runtime = await currentRuntimeStatus();
    if (!runtime.ffmpeg.ready) throw new Error("FFmpeg is not available. Complete setup before building a preview.");
    return runOperation(event, "preview", (signal) => preparePreview(source, event.sender, { signal, ffmpegCommand: runtime.ffmpeg.command }));
  });

  handle("video:waveform", async (_event, request) => {
    const source = sourceForId(request?.sourceId);
    const runtime = await currentRuntimeStatus();
    if (!runtime.ffmpeg.ready) throw new Error("FFmpeg is not available. Complete setup before reading audio.");
    return sourceWaveform(source, { ffmpegCommand: runtime.ffmpeg.command });
  });

  handle("storage:list-proxies", async (_event, request) => listProxyCache(request?.sourceId));

  handle("storage:delete-proxies", async (_event, request) => deleteProxyCacheEntries(request?.ids));

  handle("video:analyze", async (event, request) => runOperation(event, "analysis", async (signal) => {
    const settings = assertSettings(request.settings);
    const options = assertAnalysisOptions(request);
    const source = sourceForId(request.sourceId);
    const speechAnalysisEnabled = options.includeTranscript || options.removeNonVerbal;
    const runtime = speechAnalysisEnabled
      ? await refreshRuntimeStatus(options.transcriptionModelId)
      : await currentRuntimeStatus();
    if (!runtime.ffmpeg.ready) throw new Error("FFmpeg is not available. Complete setup before analysing audio.");
    if (speechAnalysisEnabled && !runtime.transcriptionReady) throw new Error("Speech analysis setup is incomplete. Install the missing components first.");
    await stat(source.sourcePath);
    try {
      const result = await analyzeSource({
        sourcePath: source.sourcePath,
        media: source.media,
        request,
        runtime,
        signal,
        onProgress: ({ stage, message, percent, detail }) => sendProgress(event.sender, "analysis", "running", message, percent, { stage, detail }),
      });
      sendProgress(event.sender, "analysis", "done", `Found ${result.automaticRemovals.length} applied cuts`, 100, { stage: "done" });
      return result;
    } catch (error) {
      sendProgress(event.sender, "analysis", "error", error.message);
      throw error;
    }
  }));

  handle("session:save", async (_event, session) => {
    const source = sourceForId(session.sourceId);
    let filePath = source.sessionPath;
    if (!filePath) {
      const defaultPath = path.join(path.dirname(source.sourcePath), `${path.parse(source.sourcePath).name}.roughcut`);
      const selected = await dialog.showSaveDialog({ title: "Save OpenRoughCut project", defaultPath, filters: [{ name: "OpenRoughCut Project", extensions: ["roughcut"] }] });
      if (selected.canceled || !selected.filePath) return null;
      filePath = selected.filePath;
    }
    const document = sessionDocument(session, source, filePath);
    await writeJsonAtomic(filePath, document);
    source.sessionPath = filePath;
    await writeRecovery(document);
    return { path: filePath, savedAt: document.savedAt };
  });

  handle("session:autosave", async (_event, session) => {
    const source = sourceForId(session.sourceId);
    const document = sessionDocument(session, source, source.sessionPath);
    await writeRecovery(document);
    return { path: autosavePath(), savedAt: document.savedAt };
  });

  handle("session:close", async (_event, request) => {
    const source = sourceForId(request?.sourceId);
    mediaSources.delete(request.sourceId);
    mediaTokens.delete(source.mediaToken);
    await clearRecovery();
    return { closed: true };
  });

  handle("session:recover", async () => {
    try {
      return await loadSessionFile(autosavePath(), { recovery: true });
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
  });

  handle("session:load", async () => {
    const selected = await dialog.showOpenDialog({ title: "Open OpenRoughCut project", properties: ["openFile"], filters: [{ name: "OpenRoughCut Project", extensions: ["roughcut", "json"] }] });
    if (selected.canceled || !selected.filePaths[0]) return null;
    return loadSessionFile(selected.filePaths[0]);
  });

  handle("project:export", async (event, request) => {
    const source = sourceForId(request.sourceId);
    const parsed = path.parse(source.sourcePath);
    const exportFormat = assertExportFormat(request.exportFormat);
    const target = timelineExportFor(exportFormat);
    if (!exportFitsMedia(exportFormat, source.media)) throw new Error(`${target.label} needs a video source. Export this recording as MP3, M4A or WAV.`);
    const audioProcessing = normalizeAudioProcessing(request.audioProcessing);
    const settings = assertSettings(request.settings);
    const options = assertAnalysisOptions(request);
    if (!analysisIsCurrent(request.analysisSignature, { settings, ...options })) throw new Error("Analysis settings changed. Re-analyse the source before exporting.");
    if (!Array.isArray(request.automaticRemovals)) throw new Error("Analyse the source before exporting.");
    const runtime = target.renders ? await currentRuntimeStatus() : null;
    if (target.renders && !runtime.ffmpeg.ready) throw new Error("FFmpeg is not available. Complete setup before rendering.");
    const selected = await dialog.showSaveDialog({
      title: target.audio ? "Export audio" : target.renders ? "Export rendered video" : `Export ${target.label} timeline`,
      defaultPath: path.join(parsed.dir, `${parsed.name}.roughcut.${target.extension}`),
      filters: [{ name: target.filterName, extensions: [target.extension] }],
    });
    if (selected.canceled || !selected.filePath) return null;
    return runOperation(event, "export", async (signal) => {
      sendProgress(event.sender, "export", "running", "Building source-time edit plan…");
      try {
      const media = source.media;
      const automaticRemovals = assertRanges(request.automaticRemovals);
      const manualOverrides = assertRanges(request.manualOverrides ?? [], { actions: true });
      const analysis = { ...sanitizedAnalysis({ ...request.analysis, automaticRemovals }, media), automaticRemovals };
      const projectResolution = isAudioOnly(media) ? { width: 0, height: 0, choice: "source" } : resolveProjectResolution(media, assertProjectResolution(request.projectResolution));
      if (target.renders) sendProgress(event.sender, "export", "running", "Rendering · 0%", 0, { stage: "render" });
      const { plan, result } = await exportSource({
        sourcePath: source.sourcePath,
        media,
        analysis,
        manualOverrides,
        arrangement: sanitizedArrangement(request.arrangement, media.duration),
        keepPause: settings.keepPause,
        exportFormat,
        projectResolution,
        audioProcessing,
        outputPath: selected.filePath,
        runtime,
        signal,
        onProgress: ({ percent }) => sendProgress(event.sender, "export", "running", `Rendering · ${percent}%`, percent, { stage: "render" }),
      });
      if (target.renders) {
        sendProgress(event.sender, "export", "done", `Rendered ${path.basename(selected.filePath)}`, 100, { stage: "render" });
        return { path: selected.filePath, format: exportFormat, label: target.shortLabel, keptRanges: plan.keeps.length, removedRanges: plan.removals.length, durationSeconds: result.durationSeconds, rendered: true };
      }
      sendProgress(event.sender, "export", "done", `Exported ${target.shortLabel} · ${plan.keeps.length} retained ranges${result.importNote ? ` · ${result.importNote}` : ""}`);
      return { path: selected.filePath, format: exportFormat, label: target.shortLabel, keptRanges: plan.keeps.length, removedRanges: plan.removals.length, importNote: result.importNote };
      } catch (error) {
        sendProgress(event.sender, "export", "error", error.message);
        throw error;
      }
    });
  });

  // Microphone recording. Takes live in the user's Music folder so they
  // survive a crash and can be found outside the app.
  handle("recording:permission", async () => {
    if (process.platform !== "darwin") return { granted: true, status: "granted" };
    const status = systemPreferences.getMediaAccessStatus("microphone");
    if (status === "granted") return { granted: true, status };
    if (status === "denied" || status === "restricted") return { granted: false, status };
    const granted = await systemPreferences.askForMediaAccess("microphone");
    return { granted, status: granted ? "granted" : "denied" };
  });

  handle("recording:open-settings", async () => {
    if (process.platform === "darwin") await shell.openExternal("x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone");
    else if (process.platform === "win32") await shell.openExternal("ms-settings:privacy-microphone");
    return { opened: true };
  });

  handle("recording:start", async () => {
    const result = await recorder.start();
    appLogger.info("recording.started", { directory: result.directory });
    return result;
  });

  handle("recording:start-take", async (_event, request) => recorder.startTake({ recordingId: request?.recordingId, mimeType: request?.mimeType }));

  handle("recording:append", async (_event, request) => recorder.append({ takeId: request?.takeId, chunk: request?.chunk }));

  handle("recording:stop-take", async (_event, request) => {
    const result = await recorder.stopTake({ takeId: request?.takeId });
    return { takeId: result.takeId, bytes: result.bytes, url: registerMediaPath(result.filePath) };
  });

  handle("recording:discard-take", async (_event, request) => recorder.discardTake({ takeId: request?.takeId }));

  handle("recording:close", async (_event, request) => recorder.close({ recordingId: request?.recordingId }));

  // With `continueSourceId`, the takes are added after an open audio project:
  // the joined file replaces its source and keeps its project file, so edits
  // made so far stay at the same times.
  handle("recording:finish", async (event, request) => runOperation(event, "recording", async (signal) => {
    const runtime = await currentRuntimeStatus();
    if (!runtime.ffmpeg.ready || !runtime.ffprobe.ready) throw new Error("FFmpeg is not available. Complete setup before recording.");
    const continued = request?.continueSourceId ? audioSourceForId(request.continueSourceId) : null;
    sendProgress(event.sender, "recording", "running", "Joining takes…", null);
    const { outputPath, takes } = await recorder.finish({
      recordingId: request?.recordingId,
      takeIds: request?.takeIds,
      continueFrom: continued?.sourcePath ?? null,
      channels: continued?.media.audioChannels ?? 1,
    }, { ffmpegCommand: runtime.ffmpeg.command, signal });
    const media = await probeSelectedVideo(outputPath, runtime.ffprobe.command);
    appLogger.info("recording.finished", { outputPath, takes, duration: media.duration, continued: Boolean(continued) });
    recorder.close({ recordingId: request.recordingId });
    sendProgress(event.sender, "recording", "done", "Recording ready", 100);
    return continued ? replaceSource(request.continueSourceId, outputPath, media) : resultForSource(outputPath, media);
  }));

  // Another recording at the end of a video project, joined into one file.
  handle("source:append-video", async (event, request) => {
    const current = videoSourceForId(request?.sourceId);
    const selected = await dialog.showOpenDialog({ title: "Add video to the end", properties: ["openFile", "multiSelections"], filters: [{ name: "Video", extensions: VIDEO_EXTENSIONS }] });
    if (selected.canceled || !selected.filePaths.length) return null;
    return runOperation(event, "join", async (signal) => {
      const runtime = await currentRuntimeStatus();
      if (!runtime.ffmpeg.ready || !runtime.ffprobe.ready) throw new Error("FFmpeg is not available. Complete setup before adding video.");
      const medias = [];
      for (const filePath of selected.filePaths) {
        const media = await probeSelectedVideo(filePath, runtime.ffprobe.command);
        if (isAudioOnly(media)) throw new Error(`${path.basename(filePath)} has no video.`);
        medias.push(media);
      }
      sendProgress(event.sender, "join", "running", "Joining videos · 0%", 0);
      const joined = await joinVideos([current.sourcePath, ...selected.filePaths], [current.media, ...medias], {
        ffmpegCommand: runtime.ffmpeg.command, signal,
        onProgress: ({ percent }) => sendProgress(event.sender, "join", "running", `Joining videos · ${percent}%`, percent),
      });
      const media = await probeSelectedVideo(joined.outputPath, runtime.ffprobe.command);
      appLogger.info("source.video-appended", { outputPath: joined.outputPath, mode: joined.mode, reason: joined.reason, duration: media.duration });
      sendProgress(event.sender, "join", "done", "Video added", 100);
      return { ...replaceSource(request.sourceId, joined.outputPath, media), join: { mode: joined.mode, reason: joined.reason } };
    });
  });

  // Sound from a separate recorder, lined up with the camera's sound and
  // placed under the picture.
  handle("source:sync-audio", async (event, request) => {
    const current = videoSourceForId(request?.sourceId);
    const selected = await dialog.showOpenDialog({ title: "Choose the recorder's audio", properties: ["openFile"], filters: [{ name: "Audio", extensions: AUDIO_EXTENSIONS }] });
    if (selected.canceled || !selected.filePaths[0]) return null;
    const audioPath = selected.filePaths[0];
    return runOperation(event, "sync", async (signal) => {
      const runtime = await currentRuntimeStatus();
      if (!runtime.ffmpeg.ready || !runtime.ffprobe.ready) throw new Error("FFmpeg is not available. Complete setup before syncing sound.");
      const audioMedia = await probeSelectedVideo(audioPath, runtime.ffprobe.command);
      sendProgress(event.sender, "sync", "running", "Matching the recorder to the camera · 0%", 0);
      const sync = await findAudioOffset(current.sourcePath, audioPath, {
        videoDuration: current.media.duration, audioDuration: audioMedia.duration, ffmpegCommand: runtime.ffmpeg.command, signal,
        onProgress: ({ percent }) => sendProgress(event.sender, "sync", "running", `Matching the recorder to the camera · ${Math.round(percent * 0.7)}%`, Math.round(percent * 0.7)),
      });
      appLogger.info("source.audio-synced", { audioPath, offset: sync.offset, drift: sync.drift, confidence: sync.confidence, score: sync.score });
      const { outputPath } = await replaceAudio(current.sourcePath, audioPath, {
        videoMedia: current.media, audioMedia, sync, ffmpegCommand: runtime.ffmpeg.command, signal,
        onProgress: ({ percent }) => sendProgress(event.sender, "sync", "running", `Placing the recorder's sound · ${70 + Math.round(percent * 0.3)}%`, 70 + Math.round(percent * 0.3)),
      });
      const media = await probeSelectedVideo(outputPath, runtime.ffprobe.command);
      sendProgress(event.sender, "sync", "done", "Sound synced", 100);
      return { ...replaceSource(request.sourceId, outputPath, media), sync: { offset: sync.offset, drift: sync.drift, confidence: sync.confidence, audioName: path.basename(audioPath) } };
    });
  });

  handle("source:append-file", async (event, request) => {
    const continued = audioSourceForId(request?.sourceId);
    const selected = await dialog.showOpenDialog({ title: "Add audio to the end", properties: ["openFile", "multiSelections"], filters: [{ name: "Audio", extensions: AUDIO_EXTENSIONS }] });
    if (selected.canceled || !selected.filePaths.length) return null;
    return runOperation(event, "recording", async (signal) => {
      const runtime = await currentRuntimeStatus();
      if (!runtime.ffmpeg.ready || !runtime.ffprobe.ready) throw new Error("FFmpeg is not available. Complete setup before adding audio.");
      for (const filePath of selected.filePaths) {
        const media = await probeSelectedVideo(filePath, runtime.ffprobe.command);
        if (!media.audioChannels) throw new Error(`${path.basename(filePath)} has no audio.`);
      }
      sendProgress(event.sender, "recording", "running", "Adding audio…", null);
      const { outputPath } = await recorder.appendFiles({ continueFrom: continued.sourcePath, filePaths: selected.filePaths, channels: continued.media.audioChannels }, { ffmpegCommand: runtime.ffmpeg.command, signal });
      const media = await probeSelectedVideo(outputPath, runtime.ffprobe.command);
      appLogger.info("source.appended", { outputPath, files: selected.filePaths.length, duration: media.duration });
      sendProgress(event.sender, "recording", "done", "Audio added", 100);
      return replaceSource(request.sourceId, outputPath, media);
    });
  });
}

async function createWindow() {
  const entryUrl = rendererEntryUrl();
  const window = new BrowserWindow({
    width: 1440,
    height: 940,
    minWidth: 1050,
    minHeight: 720,
    backgroundColor: "#0d0f0f",
    titleBarStyle: "hiddenInset",
    trafficLightPosition: { x: 18, y: 18 },
    webPreferences: {
      preload: path.join(import.meta.dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // Edited preview skips cuts on a timer; keep it on time while the
      // window is behind others and someone is only listening.
      backgroundThrottling: false,
    },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("preload-error", (_event, preloadPath, error) => appLogger.error("renderer.preload.failed", error, { preloadPath }));
  // Errors printed to the renderer console, including uncaught ones from
  // timers and effects. Only the event object is read: touching Electron's
  // old positional arguments prints a deprecation warning.
  window.webContents.on("console-message", (event) => {
    if (event.level !== "error") return;
    logRendererError({ kind: "console", message: event.message, line: event.lineNumber, source: event.sourceUrl });
  });
  window.webContents.on("render-process-gone", (_event, details) => appLogger.error("renderer.process.gone", new Error(details.reason), details));
  window.webContents.on("will-navigate", (event, url) => {
    if (url !== entryUrl) event.preventDefault();
  });
  window.on("close", (event) => {
    if (flushApproved.has(window) || window.webContents.isDestroyed()) return;
    event.preventDefault();
    window.webContents.send("session:flush-request");
    clearTimeout(flushTimers.get(window));
    flushTimers.set(window, setTimeout(() => {
      flushApproved.add(window);
      if (activeOperation?.senderId === window.webContents.id) activeOperation.controller.abort();
      window.close();
    }, 4_000));
  });
  await window.loadURL(entryUrl);
}

app.whenReady().then(async () => {
  appLogger = createAppLogger({ directory: path.join(app.getPath("userData"), "logs") });
  appLogger.info("app.started", { version: app.getVersion(), platform: process.platform, arch: process.arch, packaged: app.isPackaged });
  recorder = createRecorderStore({ rootDirectory: path.join(app.getPath("music"), "OpenRoughCut") });
  protocol.handle("roughcut-media", (request) => {
    const token = new URL(request.url).pathname.slice(1);
    const sourcePath = mediaTokens.get(token);
    if (!sourcePath) return new Response("Unknown media source", { status: 404 });
    return createMediaResponse(request, sourcePath);
  });
  await refreshRuntimeStatus();
  registerIpc();
  createWindow();
  app.on("activate", () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on("before-quit", () => { activeOperation?.controller.abort(); });
app.on("window-all-closed", () => { if (process.platform !== "darwin") app.quit(); });

process.on("uncaughtExceptionMonitor", (error, origin) => appLogger.error("process.uncaught-exception", error, { origin }));
process.on("unhandledRejection", (reason) => appLogger.error("process.unhandled-rejection", reason));
