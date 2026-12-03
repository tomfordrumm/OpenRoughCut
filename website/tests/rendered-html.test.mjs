import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { stripClientRuntime } from "../scripts/static-html.mjs";

async function render() {
  const workerUrl = new URL("../dist/server/index.js", import.meta.url);
  workerUrl.searchParams.set("test", `${process.pid}-${Date.now()}`);
  const { default: worker } = await import(workerUrl.href);
  return worker.fetch(
    new Request("http://localhost/", { headers: { accept: "text/html" } }),
    { ASSETS: { fetch: async () => new Response("Not found", { status: 404 }) } },
    { waitUntil() {}, passThroughOnException() {} },
  );
}

test("server-renders the OpenRoughCut landing page", async () => {
  const response = await render();
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /^text\/html\b/i);

  const html = await response.text();
  assert.match(html, /<title>OpenRoughCut — Cut the silence\. Keep the story\.<\/title>/i);
  assert.match(html, /Cut the silence\./);
  assert.match(html, /Less trimming\./);
  assert.match(html, /Download OpenRoughCut/);
  assert.match(html, /Open code\./);
  assert.match(html, /github\.com\/tomfordrumm\/OpenRoughCut\/issues\/new/);
  const cards = [...html.matchAll(/<li class="download-card[^"]*">([\s\S]*?)<\/li>/g)].map((match) => match[1]);
  assert.equal(cards.length, 3);
  assert.match(cards[0], /Apple Silicon/);
  assert.match(cards[0], /class="version">v0\.2\.0<\/span>/);
  assert.match(cards[0], /releases\/download\/v0\.2\.0\/OpenRoughCut-0\.2\.0-mac-arm64\.dmg/);
  assert.match(cards[1], />Intel</);
  assert.match(cards[1], /class="version">v0\.2\.0<\/span>/);
  assert.match(cards[1], /releases\/download\/v0\.2\.0\/OpenRoughCut-0\.2\.0-mac-x64\.dmg/);
  assert.match(cards[2], /Windows x64/);
  assert.match(cards[2], /class="version">v0\.2\.0<\/span>/);
  assert.match(cards[2], /The installer is unsigned\. Windows may show a warning or block it from running\./);
  assert.match(cards[2], /releases\/download\/v0\.2\.0\/OpenRoughCut-0\.2\.0-win-x64\.exe/);
  assert.match(html, /releases\/tag\/v0\.2\.0/);
  assert.match(html, /releases\/download\/v0\.2\.0\/SHA256SUMS\.txt/);
  assert.match(html, /releases\/download\/v0\.2\.0\/SHA256SUMS-win-x64\.txt/);
  assert.doesNotMatch(html, /OpenRoughCut-0\.1\.3-win/);
  assert.doesNotMatch(html, /releases\/(?:tag|download)\/v0\.1\.[01]/);
  assert.doesNotMatch(html, /codex-preview|Your site is taking shape|SkeletonPreview/);
});

test("download section links do not trap Chrome in smooth scrolling", async () => {
  const css = await readFile(new URL("../app/globals.css", import.meta.url), "utf8");

  assert.match(css, /html\s*\{\s*scroll-behavior:\s*auto;\s*\}/);
  assert.doesNotMatch(css, /html\s*\{\s*scroll-behavior:\s*smooth;/);
});

test("Yhub static HTML excludes the vinext client router", async () => {
  const response = await render();
  const html = stripClientRuntime(await response.text());

  assert.match(html, /<link rel="stylesheet"/);
  assert.match(html, /href="#download"/);
  assert.match(html, /id="download"/);
  assert.doesNotMatch(html, /<script\b/i);
  assert.doesNotMatch(html, /rel="modulepreload"/i);
  assert.doesNotMatch(html, /__VINEXT_RSC_|_rsc=/i);
});
