import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { piecePlan, pieceArguments, renderPieces } from "../src/render-pieces.js";

const frameRate = { numerator: 30, denominator: 1 };

test("pieces lie end to end in the program, with handles clipped to the recording", () => {
  const plan = piecePlan([{ startFrame: 5, endFrame: 60 }, { startFrame: 90, endFrame: 120 }, { startFrame: 200, endFrame: 295 }], { frameRate, durationFrames: 300, handleSeconds: 0.5 });
  assert.deepEqual(plan.map((p) => [p.handleBeforeFrames, p.handleAfterFrames]), [[5, 15], [15, 15], [15, 5]]);
  assert.deepEqual(plan.map((p) => [p.programStartFrame, p.programEndFrame]), [[0, 55], [55, 85], [85, 180]]);
  assert.throws(() => piecePlan([], { frameRate, durationFrames: 10 }), /entire recording/);
});

test("a piece seeks near its start, trims the exact range and keeps no sound", () => {
  const args = pieceArguments({ inputPath: "in.mov", outputPath: "p.mp4", startSeconds: 10, endSeconds: 12.5, frameRate, width: 1080, height: 1920, sourceWidth: 2160, sourceHeight: 3840, encoder: "x264" });
  assert.deepEqual(args.slice(args.indexOf("-ss"), args.indexOf("-ss") + 2), ["-ss", "8"]);
  assert.match(args[args.indexOf("-vf") + 1], /^trim=start=2:end=4\.5,setpts=PTS-STARTPTS,scale=1080:1920/);
  assert.ok(args.includes("-an"));
  assert.ok(!pieceArguments({ inputPath: "a", outputPath: "b", startSeconds: 1, endSeconds: 2, frameRate, width: 64, height: 64, sourceWidth: 64, sourceHeight: 64, encoder: "x264" }).includes("-ss"), "no seek right at the start");
});

test("a failed piece leaves the previous pieces folder in place", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "orc-pieces-fail-"));
  const out = path.join(root, "pieces");
  try {
    await writeFile(path.join(root, "marker"), "");
    const media = { duration: 10, width: 64, height: 64, frameRate, audioChannels: 0 };
    await assert.rejects(renderPieces("in.mov", out, { keeps: [{ startFrame: 0, endFrame: 30 }], media, runCommand: async () => { throw new Error("boom"); }, platform: "linux" }), /boom/);
    assert.deepEqual((await readdir(root)).sort(), ["marker"], "no partial folder and no pieces folder");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

const hasFfmpeg = spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).status === 0;

/** Mean luma of every frame of a video. */
function lumas(file) {
  const result = spawnSync("ffprobe", ["-v", "error", "-f", "lavfi", "-i", `movie=${file},signalstats`, "-show_entries", "frame_tags=lavfi.signalstats.YAVG", "-of", "csv=p=0"], { encoding: "utf8" });
  return result.stdout.trim().split("\n").map((line) => Number.parseFloat(line));
}

test("each piece holds exactly its frames: handle, kept range, handle", { skip: !hasFfmpeg && "ffmpeg not installed" }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "orc-pieces-"));
  try {
    // Frame n is a flat grey of level 16 + 1.5n: its brightness names it.
    const source = path.join(root, "source.mp4");
    const made = spawnSync("ffmpeg", ["-y", "-v", "error", "-f", "lavfi", "-i", "nullsrc=s=64x64:r=30:d=4,geq=lum='16+1.5*N':cb=128:cr=128", "-c:v", "libx264", "-crf", "0", "-pix_fmt", "yuv420p", "-g", "48", source]);
    assert.equal(made.status, 0, String(made.stderr));
    const media = { duration: 4, width: 64, height: 64, frameRate, audioChannels: 0 };
    const keeps = [{ startFrame: 3, endFrame: 20 }, { startFrame: 61, endFrame: 80 }, { startFrame: 100, endFrame: 118 }];
    const manifest = await renderPieces(source, path.join(root, "pieces"), { keeps, media, handleSeconds: 0.2, platform: "linux" });
    assert.equal(manifest.durationFrames, 17 + 19 + 18);
    const stored = JSON.parse(await readFile(path.join(root, "pieces", "manifest.json"), "utf8"));
    assert.deepEqual(stored, manifest);
    for (const piece of manifest.pieces) {
      assert.equal(piece.frames, piece.expectedFrames, `${piece.file} frame count`);
      const levels = lumas(path.join(root, "pieces", piece.file));
      const first = piece.sourceStartFrame - piece.handleBeforeFrames;
      const frames = levels.map((y) => Math.round((y - 16) / 1.5));
      assert.deepEqual(frames, Array.from({ length: piece.frames }, (_, i) => first + i), `${piece.file} shows source frames ${first}…`);
    }
    assert.deepEqual(manifest.pieces.map((p) => p.handleBeforeFrames), [3, 6, 6]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
