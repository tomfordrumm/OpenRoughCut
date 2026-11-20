// The order of the edited recording. An arrangement is a list of source
// ranges in seconds, in the order they play; together they cover the whole
// source once. The default is one range: the recording as it was recorded.
//
// Cuts (removals) still live in source time, so the analysis and manual edits
// work as before; the arrangement only decides in which order the kept parts
// are laid end to end. Moving a clip splits the arrangement in the middle of
// the removed pauses around it, so re-analysis, which moves cut edges a
// little, does not tear a moved clip apart.
//
// Browser-safe: the renderer plays and draws with these same functions.
import { secondsToFrames } from "./segments.js";

const EPSILON = 1e-6;

/** Merge neighbours that continue each other in source time. */
function mergeContiguous(blocks) {
  const merged = [];
  for (const block of blocks) {
    const previous = merged.at(-1);
    if (previous && Math.abs(previous.end - block.start) < EPSILON) previous.end = block.end;
    else merged.push({ start: block.start, end: block.end });
  }
  return merged;
}

/** Subtract `covered` (sorted, disjoint) from [start, end]. */
function uncoveredParts(start, end, covered) {
  const parts = [];
  let cursor = start;
  for (const range of covered) {
    if (range.end <= cursor) continue;
    if (range.start >= end) break;
    if (range.start > cursor) parts.push({ start: cursor, end: Math.min(range.start, end) });
    cursor = Math.max(cursor, range.end);
    if (cursor >= end) break;
  }
  if (cursor < end) parts.push({ start: cursor, end });
  return parts.filter((part) => part.end - part.start > EPSILON);
}

function insertCovered(covered, part) {
  covered.push(part);
  covered.sort((a, b) => a.start - b.start);
}

/**
 * A valid arrangement for a source of `duration` seconds: ranges clamped to the
 * source, overlaps resolved in favour of the earlier range, and any part not
 * listed (a recording that grew, say) appended at the end in source order.
 */
export function normalizeArrangement(blocks, duration) {
  const total = Math.max(0, Number(duration) || 0);
  const covered = [];
  const result = [];
  for (const block of Array.isArray(blocks) ? blocks : []) {
    const start = Math.max(0, Math.min(total, Number(block?.start)));
    const end = Math.max(0, Math.min(total, Number(block?.end)));
    if (!Number.isFinite(start) || !Number.isFinite(end) || end - start <= EPSILON) continue;
    for (const part of uncoveredParts(start, end, covered)) { result.push(part); insertCovered(covered, part); }
  }
  for (const part of uncoveredParts(0, total, covered)) result.push(part);
  return mergeContiguous(result.length ? result : [{ start: 0, end: total }]);
}

/** True when the arrangement plays the recording in its own order. */
export function isNaturalOrder(blocks, duration) {
  return normalizeArrangement(blocks, duration).length <= 1;
}

/**
 * Kept ranges (frames, source order) laid out in arrangement order. A keep
 * crossing an arrangement boundary is split there; clips that continue each
 * other in both source and playback order are joined back.
 */
export function arrangeKeeps(keeps, blocks, frameRate) {
  const arranged = [];
  for (const block of blocks) {
    const blockStart = secondsToFrames(block.start, frameRate);
    const blockEnd = secondsToFrames(block.end, frameRate);
    for (const keep of keeps) {
      if (keep.endFrame <= blockStart) continue;
      if (keep.startFrame >= blockEnd) break;
      const startFrame = Math.max(keep.startFrame, blockStart);
      const endFrame = Math.min(keep.endFrame, blockEnd);
      if (endFrame <= startFrame) continue;
      const previous = arranged.at(-1);
      if (previous && previous.endFrame === startFrame) previous.endFrame = endFrame;
      else arranged.push({ startFrame, endFrame });
    }
  }
  return arranged;
}

function splitAt(blocks, point) {
  return blocks.flatMap((block) => (point - block.start > EPSILON && block.end - point > EPSILON
    ? [{ start: block.start, end: point }, { start: point, end: block.end }]
    : [block]));
}

const containing = (blocks, time) => blocks.findIndex((block) => time >= block.start - EPSILON && time < block.end - EPSILON);

/**
 * Move `clip` (a played range in source seconds) so it plays right before
 * `beforeClip`, or last when `beforeClip` is null. `clips` are all played
 * ranges; the arrangement is split halfway through the pauses around a clip.
 */
export function moveClip(blocks, clips, clip, beforeClip, duration) {
  const bySource = [...clips].sort((a, b) => a.start - b.start);
  const cutBefore = (target) => {
    const previous = bySource.filter((item) => item.end <= target.start + EPSILON && item !== target).at(-1);
    return previous ? (previous.end + target.start) / 2 : 0;
  };
  const cutAfter = (target) => {
    const next = bySource.find((item) => item.start >= target.end - EPSILON && item !== target);
    return next ? (target.end + next.start) / 2 : duration;
  };
  let next = normalizeArrangement(blocks, duration);
  next = splitAt(next, cutBefore(clip));
  next = splitAt(next, cutAfter(clip));
  if (beforeClip) next = splitAt(next, cutBefore(beforeClip));
  const middle = (item) => (item.start + item.end) / 2;
  const movingIndex = containing(next, middle(clip));
  if (movingIndex < 0) return normalizeArrangement(blocks, duration);
  const [moving] = next.splice(movingIndex, 1);
  const targetIndex = beforeClip ? containing(next, middle(beforeClip)) : next.length;
  next.splice(targetIndex < 0 ? next.length : targetIndex, 0, moving);
  return normalizeArrangement(next, duration);
}

/**
 * Where edited playback goes next from source `time`, over `clips` (seconds,
 * played order): reaching `start`, continue at `end`. Inside a clip that is
 * its end and the next clip's start; inside removed material it is now and the
 * next clip in source order. The last clip continues at `duration` (the end).
 */
export function jumpAt(clips, time, duration, { landing = 0 } = {}) {
  const index = clips.findIndex((clip) => time >= clip.start - 1e-3 && time < clip.end - 1e-4);
  if (index >= 0) {
    const next = clips[index + 1];
    return { start: clips[index].end, end: next ? next.start + landing : duration };
  }
  let after = null;
  for (const clip of clips) if (clip.start > time && (!after || clip.start < after.start)) after = clip;
  return { start: time, end: after ? after.start + landing : duration };
}
