import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { continuationName, createRecorderStore, extensionForMimeType, joinTakesArguments, recordingStamp } from "../src/recording.js";

test("recording folders sort by time and take files follow the recorder's container", () => {
  assert.equal(recordingStamp(new Date(2026, 10, 20, 9, 5, 3)), "2026-11-20 09-05-03");
  assert.equal(extensionForMimeType("audio/webm;codecs=opus"), "webm");
  assert.equal(extensionForMimeType("audio/mp4"), "m4a");
  assert.equal(extensionForMimeType(undefined), "webm");
});

test("takes are joined in order into one mono FLAC", () => {
  const args = joinTakesArguments(["a.webm", "b.webm"], "out.flac");
  assert.deepEqual(args.filter((_, i) => args[i - 1] === "-i"), ["a.webm", "b.webm"]);
  const graph = args[args.indexOf("-filter_complex") + 1];
  assert.match(graph, /\[0:a:0\]aresample=48000,aformat=sample_fmts=s32:channel_layouts=mono,afade=t=in:d=0\.01\[t0\]/);
  assert.match(graph, /\[t0\]\[t1\]concat=n=2:v=0:a=1\[out\]$/);
  assert.equal(args.at(-1), "out.flac");
  assert.match(joinTakesArguments(["only.webm"], "o.flac").join(" "), /afade=t=in:d=0\.01\[out\]/);
  assert.throws(() => joinTakesArguments([], "o.flac"), /at least one take/);
});

test("chunks are written to the take file as they arrive; finish joins the kept takes", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "orc-recording-"));
  const joined = [];
  const store = createRecorderStore({
    rootDirectory: root,
    now: () => new Date(2026, 10, 20, 14, 5, 33),
    runCommand: async (_command, args) => { joined.push(args.filter((_, i) => args[i - 1] === "-i").map((file) => path.basename(file))); await writeFile(args.at(-1), "flac"); return { stdout: "", stderr: "" }; },
  });
  try {
    const { recordingId, directory } = await store.start();
    assert.equal(path.basename(directory), "2026-11-20 14-05-33");
    const first = await store.startTake({ recordingId, mimeType: "audio/webm;codecs=opus" });
    await assert.rejects(store.startTake({ recordingId, mimeType: "audio/webm" }), /already being recorded/);
    await store.append({ takeId: first.takeId, chunk: new Uint8Array([1, 2, 3]) });
    await store.append({ takeId: first.takeId, chunk: new Uint8Array([4]) });
    assert.equal((await store.stopTake({ takeId: first.takeId })).bytes, 4);
    assert.deepEqual([...await readFile(path.join(directory, "take-01.webm"))], [1, 2, 3, 4]);
    await assert.rejects(store.append({ takeId: first.takeId, chunk: new Uint8Array([5]) }), /already stopped/);

    const second = await store.startTake({ recordingId, mimeType: "audio/webm" });
    await store.append({ takeId: second.takeId, chunk: new Uint8Array([9]) });
    await store.stopTake({ takeId: second.takeId });
    const third = await store.startTake({ recordingId, mimeType: "audio/webm" });
    await store.append({ takeId: third.takeId, chunk: new Uint8Array([7]) });
    await assert.rejects(store.finish({ recordingId, takeIds: [first.takeId, third.takeId] }), /Stop the current take/);
    await store.stopTake({ takeId: third.takeId });
    await store.discardTake({ takeId: second.takeId });
    assert.deepEqual((await readdir(directory)).sort(), ["take-01.webm", "take-03.webm"]);

    const result = await store.finish({ recordingId, takeIds: [first.takeId, third.takeId] });
    assert.deepEqual(joined, [["take-01.webm", "take-03.webm"]]);
    assert.equal(path.basename(result.outputPath), "Recording 2026-11-20 14-05-33.flac");
    assert.equal(await readFile(result.outputPath, "utf8"), "flac");
    await assert.rejects(store.finish({ recordingId, takeIds: [second.takeId] }), /does not belong|no longer being recorded/);
    await assert.rejects(store.append({ takeId: first.takeId, chunk: "not bytes" }), /invalid/);
    store.close({ recordingId });
    await assert.rejects(store.startTake({ recordingId }), /no longer open/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("continuing a recording keeps its timing and names the result after it", async () => {
  const args = joinTakesArguments(["episode.mp3", "take-01.webm"], "out.flac", { channels: 2, untouched: 1 });
  const graph = args[args.indexOf("-filter_complex") + 1];
  assert.match(graph, /\[0:a:0\]aresample=48000,aformat=sample_fmts=s32:channel_layouts=stereo\[t0\]/, "the existing recording gets no fade");
  assert.match(graph, /\[1:a:0\]aresample=48000,aformat=sample_fmts=s32:channel_layouts=stereo,afade=t=in:d=0\.01\[t1\]/);
  assert.equal(continuationName("/m/Episode 3.wav", "2026-11-20 15-00-00"), "Episode 3 + 2026-11-20 15-00-00.flac");
  assert.equal(continuationName("/m/Episode 3 + 2026-11-20 15-00-00.flac", "2026-11-21 09-00-00"), "Episode 3 + 2026-11-21 09-00-00.flac");

  const root = await mkdtemp(path.join(tmpdir(), "orc-continue-"));
  const calls = [];
  const store = createRecorderStore({
    rootDirectory: root,
    now: () => new Date(2026, 10, 20, 15, 0, 0),
    runCommand: async (_command, commandArgs) => { calls.push(commandArgs); await writeFile(commandArgs.at(-1), "flac"); return { stdout: "", stderr: "" }; },
  });
  try {
    const { recordingId } = await store.start();
    const { takeId } = await store.startTake({ recordingId, mimeType: "audio/webm" });
    await store.append({ takeId, chunk: new Uint8Array([1]) });
    await store.stopTake({ takeId });
    const continued = await store.finish({ recordingId, takeIds: [takeId], continueFrom: "/m/Episode.wav", channels: 1 });
    assert.equal(path.basename(continued.outputPath), "Episode + 2026-11-20 15-00-00.flac");
    assert.deepEqual(calls[0].filter((_, i) => calls[0][i - 1] === "-i").map((file) => path.basename(file)), ["Episode.wav", "take-01.webm"]);
    const added = await store.appendFiles({ continueFrom: continued.outputPath, filePaths: ["/m/outro.mp3"], channels: 1 });
    assert.equal(path.basename(added.outputPath), "Episode + 2026-11-20 15-00-00.flac");
    assert.match(calls[1][calls[1].indexOf("-filter_complex") + 1], /\[0:a:0\]aresample=48000,aformat=sample_fmts=s32:channel_layouts=mono\[t0\]/);
    await assert.rejects(store.appendFiles({ continueFrom: "/m/a.wav", filePaths: [] }), /Choose a file/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
