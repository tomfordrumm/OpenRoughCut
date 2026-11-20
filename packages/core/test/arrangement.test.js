import test from "node:test";
import assert from "node:assert/strict";
import { arrangeKeeps, isNaturalOrder, jumpAt, moveClip, normalizeArrangement } from "../src/arrangement.js";
import { buildPlan } from "../src/plan.js";

const rate = { numerator: 100, denominator: 1 };
// Played clips in source seconds: three phrases with pauses between them.
const clips = [{ start: 0, end: 2 }, { start: 3, end: 5 }, { start: 6, end: 9 }];
const keepFrames = clips.map((clip) => ({ startFrame: clip.start * 100, endFrame: clip.end * 100 }));
const seconds = (keeps) => keeps.map((keep) => [keep.startFrame / 100, keep.endFrame / 100]);

test("an arrangement always covers the source once, in order of appearance", () => {
  assert.deepEqual(normalizeArrangement(null, 10), [{ start: 0, end: 10 }]);
  assert.deepEqual(normalizeArrangement([{ start: 5, end: 10 }, { start: 0, end: 5 }], 10), [{ start: 5, end: 10 }, { start: 0, end: 5 }]);
  assert.deepEqual(normalizeArrangement([{ start: 5, end: 8 }, { start: 4, end: 6 }], 10), [{ start: 5, end: 8 }, { start: 4, end: 5 }, { start: 0, end: 4 }, { start: 8, end: 10 }], "overlaps go to the earlier range; the rest is appended");
  assert.deepEqual(normalizeArrangement([{ start: 0, end: 4 }, { start: 4, end: 10 }], 10), [{ start: 0, end: 10 }], "contiguous ranges merge");
  assert.deepEqual(normalizeArrangement([{ start: 2.5, end: 5.5 }, { start: 0, end: 2.5 }], 12), [{ start: 2.5, end: 5.5 }, { start: 0, end: 2.5 }, { start: 5.5, end: 12 }], "a longer recording is appended");
  assert.equal(isNaturalOrder([{ start: 0, end: 4 }, { start: 4, end: 10 }], 10), true);
});

test("moving a clip splits the arrangement in the pauses around it", () => {
  const moved = moveClip(null, clips, clips[2], clips[0], 10);
  assert.deepEqual(moved, [{ start: 5.5, end: 10 }, { start: 0, end: 5.5 }]);
  assert.deepEqual(seconds(arrangeKeeps(keepFrames, moved, rate)), [[6, 9], [0, 2], [3, 5]]);
  const middleLast = moveClip(null, clips, clips[1], null, 10);
  assert.deepEqual(seconds(arrangeKeeps(keepFrames, middleLast, rate)), [[0, 2], [6, 9], [3, 5]]);
  const back = moveClip(middleLast, [clips[0], clips[2], clips[1]], clips[1], clips[2], 10);
  assert.equal(isNaturalOrder(back, 10), true, "moving it back restores one range");
  assert.deepEqual(moveClip(null, clips, clips[1], clips[2], 10), [{ start: 0, end: 10 }], "dropping a clip where it already is changes nothing");
});

test("cuts that move a little after re-analysis keep moved clips whole", () => {
  const arrangement = moveClip(null, clips, clips[2], clips[0], 10);
  const reanalysed = [{ startFrame: 0, endFrame: 210 }, { startFrame: 290, endFrame: 520 }, { startFrame: 580, endFrame: 900 }];
  assert.deepEqual(seconds(arrangeKeeps(reanalysed, arrangement, rate)), [[5.8, 9], [0, 2.1], [2.9, 5.2]]);
});

test("buildPlan lays the kept parts out in arrangement order", () => {
  const media = { duration: 10, frameRate: rate };
  const removals = [{ startFrame: 200, endFrame: 300 }, { startFrame: 500, endFrame: 600 }, { startFrame: 900, endFrame: 1000 }];
  const natural = buildPlan({ media, automaticRemovals: removals, settings: { keepPause: 0 } });
  assert.deepEqual(seconds(natural.keeps), [[0, 2], [3, 5], [6, 9]]);
  const arranged = buildPlan({ media, automaticRemovals: removals, settings: { keepPause: 0 } }, [], { arrangement: [{ start: 5.5, end: 10 }, { start: 0, end: 5.5 }] });
  assert.deepEqual(seconds(arranged.keeps), [[6, 9], [0, 2], [3, 5]]);
  assert.deepEqual(arranged.removals, natural.removals, "cuts stay in source time");
});

test("edited playback follows the arrangement, backwards too", () => {
  const order = [clips[2], clips[0], clips[1]];
  assert.deepEqual(jumpAt(order, 7, 10), { start: 9, end: 0 }, "from the moved clip back to the start");
  assert.deepEqual(jumpAt(order, 1, 10), { start: 2, end: 3 });
  assert.deepEqual(jumpAt(order, 4, 10), { start: 5, end: 10 }, "the last clip ends playback");
  assert.deepEqual(jumpAt(order, 5.4, 10), { start: 5.4, end: 6 }, "inside a pause: the next clip in the recording");
  assert.deepEqual(jumpAt(clips, 1, 10, { landing: 0.01 }), { start: 2, end: 3.01 });
  // At 30 fps a 5% landing puts the seek inside the first kept frame, not past it.
  const frame = 1 / 30;
  const landed = jumpAt([{ start: 0, end: 1 }, { start: 10, end: 12 }], 0.5, 20, { landing: frame * 0.05 }).end;
  assert.ok(landed > 10 && landed < 10 + frame);
});
