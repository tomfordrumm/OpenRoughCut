import { createFcpxml } from "./fcpxml.js";
import { createOtio } from "./otio.js";
import { createPremiereXml } from "./premiere-xml.js";

export const TIMELINE_EXPORTS = {
  "final-cut": {
    label: "Final Cut Pro",
    shortLabel: "FCPXML",
    extension: "fcpxml",
    filterName: "Final Cut Pro XML",
    createDocument: createFcpxml,
  },
  premiere: {
    label: "Premiere Pro",
    shortLabel: "Premiere XML",
    extension: "xml",
    filterName: "Premiere Pro XML",
    createDocument: createPremiereXml,
  },
  resolve: {
    label: "DaVinci Resolve",
    shortLabel: "Resolve OTIO",
    extension: "otio",
    filterName: "OpenTimelineIO",
    createDocument: createOtio,
  },
  // Not a timeline: the cut is rendered straight to a video file.
  mp4: {
    label: "Video (MP4)",
    shortLabel: "MP4",
    extension: "mp4",
    filterName: "MPEG-4 video",
    renders: true,
  },
  // Audio files: the cut is joined, processed for voice and encoded.
  mp3: {
    label: "Audio (MP3)",
    shortLabel: "MP3",
    extension: "mp3",
    filterName: "MP3 audio",
    renders: true,
    audio: true,
  },
  m4a: {
    label: "Audio (M4A)",
    shortLabel: "M4A",
    extension: "m4a",
    filterName: "MPEG-4 audio",
    renders: true,
    audio: true,
  },
  wav: {
    label: "Audio (WAV)",
    shortLabel: "WAV",
    extension: "wav",
    filterName: "WAV audio",
    renders: true,
    audio: true,
  },
};

/** Whether `format` can be made from this source: audio files from any recording, the rest need a picture. */
export function exportFitsMedia(format, media) {
  const target = timelineExportFor(format);
  return target.audio === true || media?.hasVideo !== false;
}

export function timelineExportFor(format = "final-cut") {
  const target = TIMELINE_EXPORTS[format];
  if (!target) throw new Error("Unsupported timeline export format.");
  return target;
}

export function createTimelineDocument(format, options) {
  const target = timelineExportFor(format);
  if (target.renders) throw new Error(`${target.label} is rendered, not written as a timeline document.`);
  return target.createDocument(options);
}
