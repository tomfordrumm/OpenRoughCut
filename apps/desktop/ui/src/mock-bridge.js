import { analysisFingerprint } from "@openroughcut/core/session.js";
import { TRANSCRIPTION_MODEL_OPTIONS } from "@openroughcut/core/transcription-models.js";

const settings = { thresholdDb: -35, minimumSilence: 0.7, keepPause: 0.18 };
const media = {
  width: 3840,
  height: 2160,
  duration: 842.4,
  frameRate: { numerator: 30000, denominator: 1001 },
  audioChannels: 2,
};
const audioMedia = {
  hasVideo: false,
  width: 0,
  height: 0,
  duration: 842.4,
  frameRate: { numerator: 100, denominator: 1 },
  audioChannels: 1,
  audioRate: 48000,
};
const automaticRemovals = [
  { startFrame: 2200, endFrame: 2950 },
  { startFrame: 8760, endFrame: 10200 },
  { startFrame: 18300, endFrame: 19900 },
];

const readyRuntime = {
  coreReady: true,
  transcriptionReady: true,
  canInstall: false,
  installBytes: 0,
  ffmpeg: { ready: true, source: "bundled" },
  ffprobe: { ready: true, source: "bundled" },
  whisper: { ready: true, source: "bundled" },
  selectedModelId: "base",
  models: TRANSCRIPTION_MODEL_OPTIONS.map((model) => ({ ...model, ready: model.id === "base", source: model.id === "base" ? "downloaded" : null })),
  model: { ...TRANSCRIPTION_MODEL_OPTIONS[0], ready: true, source: "downloaded" },
  vadModel: { ready: true, source: "downloaded" },
};

// The same removals in hundredths of a second, for the audio project.
const audioRemovals = automaticRemovals.map((range) => ({ startFrame: Math.round(range.startFrame * 100 / 29.97), endFrame: Math.round(range.endFrame * 100 / 29.97) }));

export function createMockBridge(mode) {
  const setupRuntime = {
    ...readyRuntime,
    coreReady: false,
    transcriptionReady: false,
    canInstall: true,
    installBytes: 204_000_000,
    ffmpeg: { ready: false, source: null },
    ffprobe: { ready: false, source: null },
    whisper: { ready: true, source: "bundled" },
    models: TRANSCRIPTION_MODEL_OPTIONS.map((model) => ({ ...model, ready: false, source: null })),
    model: { ...TRANSCRIPTION_MODEL_OPTIONS[0], ready: false, source: null },
    vadModel: { ready: false, source: null },
  };
  const recovered = mode === "workspace" ? {
    sourceId: "mock-source",
    name: "interview_master_4k.mov",
    media,
    settings,
    projectResolution: "source",
    exportFormat: "final-cut",
    includeTranscript: false,
    removeNonVerbal: true,
    textConfidence: 0.9,
    analysisSignature: analysisFingerprint({ settings, includeTranscript: false, removeNonVerbal: true, textConfidence: 0.9 }),
    analysis: { silences: [], silenceRemovals: automaticRemovals, automaticRemovals, textCandidates: [], transcript: null },
    manualOverrides: [{ id: "mock-keep", action: "keep", start: 98, end: 101, originKey: null }],
    sessionPath: "/Users/demo/interview.roughcut",
  } : null;
  const audioSource = { sourceId: "mock-audio", name: "Recording 2026-11-20 14-05-33.flac", media: audioMedia };
  let activeMedia = recovered?.media ?? media;
  const noOperation = () => Promise.resolve({ cancelled: false });
  const listeners = new Set();
  const emit = (update) => listeners.forEach((listener) => listener(update));
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  // A synthetic voice-like waveform: phrases separated by pauses.
  const syntheticWaveform = () => {
    const peaksPerSecond = 20;
    const peaks = new Uint8Array(Math.ceil(media.duration * peaksPerSecond));
    for (let i = 0; i < peaks.length; i++) {
      const t = i / peaksPerSecond;
      const phrase = Math.sin(t / 3.1) + Math.sin(t / 1.7) > -0.4;
      peaks[i] = phrase ? 120 + Math.round(90 * Math.abs(Math.sin(t * 7.3) * Math.cos(t * 2.1))) : 15 + (i % 7);
    }
    return { peaksPerSecond, peaks };
  };
  return {
    runtimeStatus: async () => mode === "setup" ? setupRuntime : readyRuntime,
    installDependencies: async () => readyRuntime,
    cancelOperation: noOperation,
    showLogs: async () => ({ path: "/tmp/OpenRoughCut/logs/openroughcut.log" }),
    appendVideoFile: async () => { for (const percent of [0, 40, 80]) { emit({ operation: "join", phase: "running", percent, message: "Joining" }); await wait(300); } activeMedia = { ...media, duration: activeMedia.duration + 300 }; return { ...recovered, sourceId: `mock-video-${Date.now()}`, name: "interview_master_4k + part 2.mov", media: activeMedia, continued: true, join: { mode: "copy", reason: null } }; },
    syncRecorderAudio: async () => { for (const percent of [0, 35, 70, 90]) { emit({ operation: "sync", phase: "running", percent, message: "Syncing" }); await wait(300); } return { ...recovered, sourceId: `mock-video-${Date.now()}`, name: "interview_master_4k + ZOOM0001.mov", media: activeMedia, continued: true, sync: { offset: -1.345, drift: -0.0002, confidence: "high", audioName: "ZOOM0001.WAV" } }; },
    appendAudioFile: async () => { await wait(400); activeMedia = { ...audioMedia, duration: activeMedia.duration + 60 }; return { ...audioSource, sourceId: `mock-audio-${Date.now()}`, name: "Recording + file.flac", media: activeMedia, sessionPath: null, continued: true }; },
    chooseVideo: async (request) => { const next = request?.kind === "audio" ? audioSource : recovered; activeMedia = next?.media ?? media; return next; },
    recording: {
      permission: async () => ({ granted: true, status: "granted" }),
      openSettings: async () => ({ opened: true }),
      start: async () => ({ recordingId: "mock-recording", directory: "/Users/demo/Music/OpenRoughCut/2026-11-20 14-05-33" }),
      startTake: (() => { let n = 0; return async () => ({ takeId: `mock-take-${++n}`, index: n }); })(),
      append: async ({ chunk }) => ({ bytes: chunk?.byteLength ?? 0 }),
      stopTake: async ({ takeId }) => ({ takeId, bytes: 4096, url: null }),
      discardTake: async () => ({ discarded: true }),
      close: async () => ({ closed: true }),
      finish: async (request) => {
        emit({ operation: "recording", phase: "running", message: "Joining takes…" }); await wait(600);
        if (request?.continueSourceId) { activeMedia = { ...audioMedia, duration: activeMedia.duration + 120 }; return { ...audioSource, sourceId: `mock-audio-${Date.now()}`, name: "Recording 2026-11-20 14-05-33 + 2026-11-20 15-10-02.flac", media: activeMedia, sessionPath: null, continued: true }; }
        activeMedia = audioMedia; return audioSource;
      },
    },
    preparePreview: async () => ({ previewUrl: null, cached: true }),
    listProxies: async () => ({ cacheLocation: "/Users/demo/Library/Caches/OpenRoughCut", totalSize: 0, proxies: [] }),
    deleteProxies: async () => ({ deletedIds: [] }),
    waveform: async () => syntheticWaveform(),
    analyze: async (request) => {
      const stages = ["silence", ...(request?.includeTranscript || request?.removeNonVerbal ? ["transcribe"] : []), ...(request?.includeTranscript ? ["takes"] : []), ...(request?.removeNonVerbal ? ["sounds"] : [])];
      for (const stage of stages) {
        if (stage === "transcribe") for (const percent of [0, 35, 70, 99]) { emit({ operation: "analysis", phase: "running", stage, percent, message: `Transcribing · ${percent}%` }); await wait(350); }
        else { emit({ operation: "analysis", phase: "running", stage, percent: null, message: stage }); await wait(450); }
      }
      emit({ operation: "analysis", phase: "done", stage: "done", percent: 100, message: "Found 3 applied cuts" });
      const removals = activeMedia.hasVideo === false ? audioRemovals : automaticRemovals;
      return { media: activeMedia, silences: [], silenceRemovals: removals, automaticRemovals: removals, textCandidates: [], transcript: null };
    },
    saveSession: async () => ({ path: "/Users/demo/interview.roughcut", savedAt: new Date().toISOString() }),
    autosaveSession: async () => ({ path: "/Users/demo/recovery-session.json", savedAt: new Date().toISOString() }),
    closeSession: async () => ({ closed: true }),
    recoverSession: async () => recovered,
    loadSession: async () => recovered,
    finishSessionFlush: () => {},
    onSessionFlushRequest: () => () => {},
    exportProject: async (request) => (["mp3", "m4a", "wav"].includes(request?.exportFormat)
      ? { label: request.exportFormat.toUpperCase(), keptRanges: 4, rendered: true, path: `/Users/demo/Recording.roughcut.${request.exportFormat}`, durationSeconds: 760 }
      : { label: "FCPXML", keptRanges: 4 }),
    onProgress: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
  };
}
