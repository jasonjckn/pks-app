// Self-test for media/media.mts on real tools: OCR of an image and a scanned PDF, a PDF preview,
// and a transcription of the Parakeet model's own sample. Installs into a throwaway cache unless
// PKS_MEDIA_HOME is set, so it also covers the first-run install. Not in CI (480 MB model):
// run `node media/selftest.mts` after changing media.mts.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.PKS_MEDIA_HOME ||= fs.mkdtempSync(path.join(os.tmpdir(), "pks-media-home-"));
const media = await import("./media.mts");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pks-media-test-"));
const at = (f: string) => path.join(tmp, f);

test("OCR, image and scanned PDF", () => {
  execFileSync("convert", ["-size", "1400x300", "xc:white", "-font", "DejaVu-Sans", "-pointsize", "56", "-fill", "black",
    "-annotate", "+40+120", "Invoice 4721 due 2027-01-20", "-annotate", "+40+220", "Total 1,850.00 USD", at("scan.png")]);
  const text = media.ocr(at("scan.png"));
  assert.match(text, /Invoice 4721/);
  assert.match(text, /1,850/);
  execFileSync("convert", [at("scan.png"), at("scan.pdf")]);
  assert.match(media.ocr(at("scan.pdf")), /--- page 1 ---\n[^]*Invoice 4721/);
});

test("preview of a PDF is a small JPEG", () => {
  const p = media.preview(at("scan.pdf"), at("p.jpg"));
  assert.ok(p.width <= 800 && p.height <= 800, `${p.width}x${p.height}`);
  assert.ok(p.bytes < media.PREVIEW_MAX_BYTES);
  assert.equal(fs.readFileSync(at("p.jpg")).subarray(0, 2).toString("hex"), "ffd8");
});

test("transcribes a voice memo with timestamps", () => {
  media.ensure("parakeet");
  const wav = path.join(media.modelDir(), "test_wavs", "0.wav");
  execFileSync("ffmpeg", ["-nostdin", "-loglevel", "error", "-i", wav, "-c:a", "aac", at("memo.m4a")]);
  const lines: string[] = [];
  media.transcribe(at("memo.m4a"), true, (l) => lines.push(l));
  assert.match(lines[0] ?? "", /^\[00:00\] /);
  assert.match(lines.join(" "), /old portrait/i);
});

test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
