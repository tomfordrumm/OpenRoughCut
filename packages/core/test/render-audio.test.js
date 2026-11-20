import test from "node:test";
import assert from "node:assert/strict";
import { access, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { mediaFromProbe } from "../src/media.js";
import { exportPlan } from "../src/pipeline.js";
import { audioFilterGraph, loudnessFilter, normalizeAudioProcessing, parseLoudnessMeasurement, renderAudio, voiceFilters } from "../src/render-audio.js";
import { exportFitsMedia } from "../src/timeline-export.js";

const audioMedia = { duration: 10, hasVideo: false, width: 0, height: 0, frameRate: { numerator: 100, denominator: 1 }, audioChannels: 1 };
const measurement = `[Parsed_loudnorm_3 @ 0x1]
{
	"input_i" : "-26.30",
	"input_tp" : "-14.90",
	"input_lra" : "1.20",
	"input_thresh" : "-36.40",
	"output_i" : "-16.10",
	"output_tp" : "-1.50",
	"output_lra" : "1.00",
	"output_thresh" : "-26.20",
	"normalization_type" : "dynamic",
	"target_offset" : "0.10"
}`;

test("a recording without a picture is an audio source timed in hundredths of a second", () => {
  const stream = { codec_type: "audio", codec_name: "mp3", sample_rate: "44100", channels: 1, channel_layout: "mono" };
  const cover = { codec_type: "video", codec_name: "png", width: 600, height: 600, avg_frame_rate: "0/0", r_frame_rate: "90000/1", disposition: { attached_pic: 1 } };
  const media = mediaFromProbe({ streams: [stream, cover], format: { duration: "12.5", format_name: "mp3" } });
  assert.equal(media.hasVideo, false);
  assert.deepEqual(media.frameRate, { numerator: 100, denominator: 1 });
  assert.equal(media.audioRate, 44100);
  assert.equal(media.audioLayout, "mono");
  const video = mediaFromProbe({ streams: [{ codec_type: "video", codec_name: "h264", width: 1920, height: 1080, avg_frame_rate: "25/1" }, stream], format: { duration: "3" } });
  assert.equal(video.hasVideo, true);
  assert.throws(() => mediaFromProbe({ streams: [cover], format: { duration: "1" } }), /no audio stream/);
});

test("audio sources only export audio files; video sources export everything", () => {
  assert.equal(exportFitsMedia("mp3", audioMedia), true);
  assert.equal(exportFitsMedia("final-cut", audioMedia), false);
  assert.equal(exportFitsMedia("mp4", audioMedia), false);
  assert.equal(exportFitsMedia("wav", { hasVideo: true }), true);
  assert.equal(exportFitsMedia("final-cut", { hasVideo: true }), true);
});

test("processing choices are validated and the voice chain follows the preset", () => {
  assert.deepEqual(normalizeAudioProcessing({ preset: "nope", denoise: "yes" }), { preset: "podcast", denoise: false });
  assert.deepEqual(voiceFilters({ preset: "off", denoise: true }), []);
  const chain = voiceFilters({ preset: "podcast", denoise: true });
  assert.match(chain[0], /^highpass=f=80$/);
  assert.match(chain[1], /^afftdn=/);
  assert.match(chain[2], /^acompressor=threshold=-21dB:ratio=3/);
  assert.equal(loudnessFilter({ preset: "off" }), null);
  assert.match(loudnessFilter({ preset: "radio" }), /^loudnorm=I=-14:TP=-1:LRA=7:print_format=json$/);
  assert.match(loudnessFilter({ preset: "podcast" }, parseLoudnessMeasurement(measurement)), /measured_I=-26\.30:.*offset=0\.10:linear=true/);
});

test("kept ranges are trimmed, faded and joined before the voice chain", () => {
  const graph = audioFilterGraph([{ start: 1, end: 2 }, { start: 5, end: 5.5 }], { processing: { preset: "light" }, channels: 1 });
  assert.match(graph, /\[0:a:0\]atrim=start=1:end=2,asetpts=PTS-STARTPTS,afade=t=in:d=0\.005/);
  assert.match(graph, /\[a0\]\[a1\]concat=n=2:v=0:a=1\[joined\]/);
  assert.match(graph, /\[joined\]highpass=f=70,acompressor=.*,loudnorm=I=-16.*,aresample=48000,aformat=channel_layouts=mono\[aout\]$/);
  const single = audioFilterGraph([{ start: 0, end: 4 }], { processing: { preset: "off" }, channels: 2 });
  assert.match(single, /\[a0\]aformat=channel_layouts=stereo\[aout\]$/);
  assert.doesNotMatch(single, /concat|loudnorm/);
  assert.throws(() => audioFilterGraph([]), /entire recording/);
  assert.throws(() => parseLoudnessMeasurement("no json here"), /loudness/);
});

test("a processed export measures loudness first, then encodes once; a failure leaves no file", async () => {
  const calls = [];
  const out = path.join(tmpdir(), `orc-audio-test-${process.pid}.mp3`);
  const runCommand = async (_command, args) => {
    calls.push(args);
    if (args.includes("null")) return { stdout: "", stderr: measurement };
    await writeFile(args.at(-1), Buffer.alloc(4000));
    return { stdout: "", stderr: "" };
  };
  const result = await renderAudio("in.wav", out, { keeps: [{ start: 0, end: 3 }], media: audioMedia, format: "mp3", processing: { preset: "podcast" }, runCommand });
  assert.equal(calls.length, 2);
  assert.ok(calls[0].includes("info"), "the measuring pass logs loudnorm's report");
  assert.ok(calls[1].includes("libmp3lame"));
  assert.equal(result.measuredLoudness, -26.3);
  await access(out);
  const raw = [];
  await renderAudio("in.wav", out, { keeps: [{ start: 0, end: 3 }], media: audioMedia, format: "wav", processing: { preset: "off" }, runCommand: async (c, args) => { raw.push(args); await writeFile(args.at(-1), Buffer.alloc(4000)); return { stdout: "", stderr: "" }; } });
  assert.equal(raw.length, 1, "no processing means one pass");
  const failed = path.join(tmpdir(), `orc-audio-fail-${process.pid}.m4a`);
  await assert.rejects(renderAudio("in.wav", failed, { keeps: [{ start: 0, end: 1 }], media: audioMedia, format: "m4a", runCommand: async () => { throw new Error("boom"); } }), /boom/);
  await assert.rejects(access(failed));
});

test("exportPlan sends audio formats to the audio renderer and refuses timelines without video", async () => {
  const plan = { keeps: [{ startFrame: 0, endFrame: 250 }], removals: [], durationFrames: 1000 };
  let received = null;
  const result = await exportPlan(plan, {
    format: "m4a", inputPath: "in.flac", outputPath: "out.m4a", media: audioMedia, audioProcessing: { preset: "radio", denoise: true },
    dependencies: { renderAudio: async (_input, _output, options) => { received = options; return { durationSeconds: 2.5 }; } },
  });
  assert.deepEqual(received.keeps, [{ start: 0, end: 2.5 }]);
  assert.deepEqual(received.processing, { preset: "radio", denoise: true });
  assert.equal(result.rendered, true);
  await assert.rejects(exportPlan(plan, { format: "final-cut", inputPath: "in.flac", outputPath: "out.fcpxml", media: audioMedia }), /needs a video source/);
});
