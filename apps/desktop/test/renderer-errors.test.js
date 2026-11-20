import test from "node:test";
import assert from "node:assert/strict";
import { createRendererErrorFilter, rendererErrorRecord } from "../src/renderer-errors.js";

test("renderer reports are trimmed to known fields", () => {
  const record = rendererErrorRecord({ kind: "crash", message: "x".repeat(10_000), stack: 42, line: 7, extra: "dropped" });
  assert.equal(record.message.length, 4_000);
  assert.equal(record.stack, undefined);
  assert.equal(record.line, 7);
  assert.equal("extra" in record, false);
  assert.equal(rendererErrorRecord(null).message, "Unknown renderer error");
});

test("repeats, Chromium noise and floods are not written", () => {
  let time = 0;
  const shouldLog = createRendererErrorFilter({ now: () => time });
  const record = (message) => rendererErrorRecord({ message });
  assert.equal(shouldLog(record("The Content Security Policy directive 'frame-ancestors' is ignored when delivered via a <meta> element.")), false);
  assert.equal(shouldLog(record("Uncaught TypeError: boom")), true);
  time = 1_000;
  assert.equal(shouldLog(record("Uncaught TypeError: boom")), false, "same message within 5 s");
  time = 7_000;
  assert.equal(shouldLog(record("Uncaught TypeError: boom")), true);
  for (let i = 0; i < 200; i++) shouldLog(record(`error ${i}`));
  assert.equal(shouldLog(record("one more")), false, "at most 100 per run");
});
