import test from "node:test";
import assert from "node:assert/strict";
import { previewKeyframeOptions } from "../src/playback.js";

const ntsc = { numerator: 30_000, denominator: 1_001 };

test("preview encoding limits keyframe distance to about one second", () => {
  assert.deepEqual(previewKeyframeOptions(ntsc), [
    "-g", "30",
    "-force_key_frames", "expr:gte(t,n_forced*1)",
  ]);
});
