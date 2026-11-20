import test from "node:test";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { bestLag, createEnvelope, crossCorrelation, onsetCurve } from "../src/audio-sync.js";
import { copyJoinBlocker, joinAudioGraph, joinEncodeGraph, joinedPath, joinVideos, replaceAudio, syncedAudioGraph } from "../src/combine-sources.js";

const camera = { hasVideo: true, duration: 60, width: 1920, height: 1080, frameRate: { numerator: 25, denominator: 1 }, videoCodec: "h264", videoPixelFormat: "yuv420p", audioCodec: "aac", audioRate: 48000, audioChannels: 2, sourceTimecode: "10:00:00:00" };

test("cross-correlation finds the shift between two curves, in both directions", () => {
  const signal = Array.from({ length: 400 }, (_, i) => Math.sin(i * 0.37) * Math.sin(i * 0.051) + (i % 17 === 0 ? 2 : 0));
  const later = [...new Array(37).fill(0), ...signal];
  assert.equal(bestLag(Float64Array.from(signal), Float64Array.from(later), { minLag: -Infinity, maxLag: Infinity, guard: 5 }).lag, 37);
  assert.equal(bestLag(Float64Array.from(later), Float64Array.from(signal), { minLag: -Infinity, maxLag: Infinity, guard: 5 }).lag, -37);
  const direct = (a, b, lag) => a.reduce((sum, value, i) => sum + value * (b[i + lag] ?? 0), 0);
  const correlation = crossCorrelation([1, 2, 3], [0, 1, 2, 3, 0]);
  for (const lag of [-2, 0, 1, 2]) assert.ok(Math.abs(correlation.at(lag) - direct([1, 2, 3], [0, 1, 2, 3, 0], lag)) < 1e-9);
});

test("envelopes and onset curves ignore gain and steady noise", () => {
  const envelope = createEnvelope(4);
  envelope.write(Int16Array.from([0, 0, 0, 0, 16384, -16384, 16384, -16384, 0, 0]));
  const values = envelope.finish();
  assert.equal(values.length, 2);
  assert.ok(values[1] > values[0]);
  const curve = (gain) => onsetCurve(Float64Array.from({ length: 200 }, (_, i) => Math.log10((i % 40 < 8 ? 0.2 : 0.001) * gain)), 20);
  const quiet = curve(1), loud = curve(30);
  for (let i = 0; i < 200; i++) assert.ok(Math.abs(quiet[i] - loud[i]) < 1e-9, "a louder recorder gives the same curve");
});

test("recordings with the same camera settings join without re-encoding the picture", () => {
  assert.equal(copyJoinBlocker(camera, { ...camera, duration: 12 }), null);
  assert.equal(copyJoinBlocker(camera, { ...camera, width: 1280 }), "frame size");
  assert.equal(copyJoinBlocker(camera, { ...camera, frameRate: { numerator: 50, denominator: 2 } }), null, "25/1 equals 50/2");
  assert.equal(copyJoinBlocker(camera, { ...camera, frameRate: { numerator: 30000, denominator: 1001 } }), "frame rate");
  assert.equal(copyJoinBlocker(camera, { ...camera, audioCodec: "pcm_s24le", audioRate: 44100 }), null, "sound is decoded in any case");
  const sound = joinAudioGraph([{ ...camera, audioChannels: 1, duration: 10.5 }, { ...camera, duration: 4 }]);
  assert.match(sound, /^\[1:a:0\]aresample=48000,aformat=sample_fmts=s32:channel_layouts=stereo,apad,atrim=end=10\.500000,asetpts=PTS-STARTPTS\[a0\];\[2:a:0\]/);
  assert.match(sound, /\[a0\]\[a1\]concat=n=2:v=0:a=1\[aout\]$/);
  assert.equal(joinedPath("/v/Talk.mov", ["/v/Talk 2.MOV"], "mov"), path.join("/v", "Talk + Talk 2.mov"));
  const graph = joinEncodeGraph([camera, { ...camera, width: 1280, height: 720 }]);
  assert.match(graph, /\[1:v:0\]scale=1920:1080:force_original_aspect_ratio=decrease,pad=1920:1080.*fps=25\/1/);
  assert.match(graph, /\[v0\]\[a0\]\[v1\]\[a1\]concat=n=2:v=1:a=1\[vout\]\[aout\]$/);
});

test("joinVideos copies matching parts and re-encodes mismatched ones; a failure leaves no file", async () => {
  const directory = tmpdir();
  const first = path.join(directory, `orc-join-a-${process.pid}.mov`), second = path.join(directory, `orc-join-b-${process.pid}.mov`);
  const calls = [];
  const runCommand = async (_command, args) => { calls.push(args); await writeFile(args.at(-1), Buffer.alloc(4000)); return { stdout: "", stderr: "" }; };
  const copied = await joinVideos([first, second], [camera, camera], { runCommand, platform: "linux" });
  assert.equal(copied.mode, "copy");
  assert.equal(path.extname(copied.outputPath), ".mov");
  assert.deepEqual(calls[0].slice(calls[0].indexOf("-c:v"), calls[0].indexOf("-c:v") + 4), ["-c:v", "copy", "-c:a", "pcm_s24le"], "sound is decoded so each part's encoder delay is dropped");
  assert.deepEqual(calls[0].filter((_, i) => calls[0][i - 1] === "-i").slice(1), [first, second], "each part's sound is read on its own");
  assert.ok(calls[0].includes("10:00:00:00"), "the first part's timecode is kept");
  const encoded = await joinVideos([first, second], [camera, { ...camera, videoCodec: "hevc" }], { runCommand, platform: "linux" });
  assert.deepEqual([encoded.mode, encoded.reason, path.extname(encoded.outputPath)], ["encode", "video codec", ".mp4"]);
  assert.ok(calls[1].includes("libx264"));
  await assert.rejects(joinVideos([first], [camera]), /at least one video/);
  await assert.rejects(joinVideos([first, second], [camera, camera], { runCommand: async () => { throw new Error("boom"); } }), /boom/);
});

test("recorder sound is shifted, drift-corrected and fitted to the video length", async () => {
  assert.equal(syncedAudioGraph({ offset: 1.5, duration: 60, channels: 2 }), "[1:a:0]atrim=start=1.500000,asetpts=PTS-STARTPTS,aresample=48000,aformat=channel_layouts=stereo,apad,atrim=end=60.000000[synced]");
  const late = syncedAudioGraph({ offset: -0.25, drift: 0.0002, duration: 10 });
  assert.match(late, /^\[1:a:0\]adelay=delays=250:all=1,aresample=192000,asetrate=192038,aresample=48000,aformat=channel_layouts=mono/);
  let args = null;
  const result = await replaceAudio(path.join(tmpdir(), `orc-cam-${process.pid}.mov`), "/v/ZOOM0001.WAV", {
    videoMedia: camera, audioMedia: { audioChannels: 4 }, sync: { offset: 2, drift: 0 },
    runCommand: async (_command, commandArgs) => { args = commandArgs; await writeFile(commandArgs.at(-1), Buffer.alloc(4000)); return { stdout: "", stderr: "" }; },
  });
  assert.equal(path.basename(result.outputPath), `orc-cam-${process.pid} + ZOOM0001.mov`);
  assert.deepEqual(args.slice(args.indexOf("-map"), args.indexOf("-map") + 4), ["-map", "0:v:0", "-map", "[synced]"]);
  assert.ok(args.includes("pcm_s24le"));
  assert.match(args[args.indexOf("-filter_complex") + 1], /channel_layouts=stereo/);
});
