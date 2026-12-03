// Public entry of @openroughcut/core. Individual modules stay importable as
// "@openroughcut/core/<module>.js" (the desktop renderer imports only the
// browser-safe ones: plan, edit-plan, edit-cleanup, segments, session, …).
export {
  analyze,
  applyDecisions,
  buildPlan,
  createReport,
  DEFAULT_ANALYSIS_SETTINGS,
  exportPlan,
  normalizeAnalysisSettings,
} from "./pipeline.js";
export { assertReviewPacket, assertSameSource, buildReviewPacket, DECISIONS_FORMAT, REVIEW_FORMAT, sourceFingerprint } from "./agent-review.js";
export { DEFAULT_DUPLICATE_MODE, DUPLICATE_MODES, LAST_TAKE_DUPLICATE_MODE } from "./duplicate-modes.js";
export { findAudioOffset } from "./audio-sync.js";
export { copyJoinBlocker, joinVideos, replaceAudio } from "./combine-sources.js";
export { AUDIO_FRAME_RATE, detectSilences, isAudioOnly, probeMedia } from "./media.js";
export { AUDIO_FORMATS, DEFAULT_AUDIO_PROCESSING, normalizeAudioProcessing, renderAudio, VOICE_PRESETS } from "./render-audio.js";
export { DEFAULT_HANDLE_SECONDS, PIECES_MANIFEST, piecePlan, renderPieces } from "./render-pieces.js";
export { isStandardResolution, PROJECT_RESOLUTIONS, resolveProjectResolution } from "./resolution.js";
export { analysisFingerprint, analysisIsCurrent, ANALYSIS_VERSION } from "./session.js";
export { exportFitsMedia, TIMELINE_EXPORTS, timelineExportFor } from "./timeline-export.js";
export { DEFAULT_TRANSCRIPTION_MODEL_ID, TRANSCRIPTION_MODEL_OPTIONS } from "./transcription-models.js";
