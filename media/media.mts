// Media tools for filing attachments in a vault: OCR, previews, voice-memo transcription.
// Usage: node media/media.mts <command> ...
//   ensure tesseract|parakeet|all    install a tool if missing (prints the time only when it installs)
//   ocr <file> [lang]                 image or scanned PDF -> text on stdout ("--- page N ---" per PDF page)
//   preview <original> <out.jpg>      JPEG, longest side 800 px, under 150 KB; PDFs page 1, HEIC, video frame
//   transcribe <audio> [--timestamps] English speech -> text, one paragraph per 15-25 s chunk
// Nothing is installed up front: each tool installs on first use into PKS_MEDIA_HOME
// (default ~/.cache/pks-media). ffmpeg, ImageMagick and poppler are expected on the machine;
// Tesseract comes from apt, Parakeet (NVIDIA Parakeet TDT 0.6B v2, int8) runs through sherpa-onnx's
// Node addon with its model from GitHub releases (huggingface.co may be blocked).

import { execFileSync, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const SHERPA_VERSION = "2.0.4";
export const PARAKEET = "sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8";
const PARAKEET_URL = `https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/${PARAKEET}.tar.bz2`;
export const SR = 16000;
export const PREVIEW_MAX_BYTES = 150 * 1024;

export const cacheDir = (): string => process.env.PKS_MEDIA_HOME || path.join(os.homedir(), ".cache", "pks-media");
export const modelDir = (): string => path.join(cacheDir(), PARAKEET);
const log = (msg: string): void => { process.stderr.write(`pks-media: ${msg}\n`); };

function has(cmd: string): boolean {
  return spawnSync("sh", ["-c", 'command -v "$1"', "sh", cmd], { stdio: "ignore" }).status === 0;
}
function run(cmd: string, args: string[]): string {
  return execFileSync(cmd, args, { encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "pipe"] });
}

export function needBase(): void {
  for (const t of ["ffmpeg", "convert", "identify", "pdftoppm", "pdftotext", "file", "curl", "tar"])
    if (!has(t)) throw new Error(`${t} is missing; install it with apt-get`);
}

export function ensureTesseract(): void {
  if (has("tesseract")) return;
  const t0 = Date.now();
  const sudo = process.getuid?.() !== 0 && has("sudo") ? ["sudo", "-n"] : [];
  const apt = (...a: string[]) => spawnSync(sudo[0] ?? a[0], [...sudo.slice(1), ...(sudo.length ? a : a.slice(1))], { stdio: "ignore" }).status === 0;
  const install = () => apt("apt-get", "install", "-y", "-qq", "tesseract-ocr", "tesseract-ocr-eng");
  if (!install() && !(apt("apt-get", "update", "-qq") && install())) throw new Error("could not install tesseract-ocr");
  log(`installed tesseract in ${Math.round((Date.now() - t0) / 1000)} s`);
}

const addonDir = (): string => path.join(cacheDir(), "node");
const parakeetReady = (): boolean =>
  fs.existsSync(path.join(modelDir(), "encoder.int8.onnx")) &&
  fs.existsSync(path.join(addonDir(), "node_modules", "sherpa-onnx-node", "package.json"));

export function ensureParakeet(): void {
  if (parakeetReady()) return;
  const t0 = Date.now();
  fs.mkdirSync(addonDir(), { recursive: true });
  if (!fs.existsSync(path.join(addonDir(), "node_modules", "sherpa-onnx-node")))
    run("npm", ["install", "--prefix", addonDir(), "--silent", "--no-audit", "--no-fund", `sherpa-onnx-node@${SHERPA_VERSION}`]);
  if (!fs.existsSync(path.join(modelDir(), "encoder.int8.onnx"))) {
    const tmp = path.join(cacheDir(), `${PARAKEET}.tar.bz2`); // ~480 MB
    run("curl", ["-fsSL", "-o", tmp, PARAKEET_URL]);
    run("tar", ["xjf", tmp, "-C", cacheDir()]);
    fs.rmSync(tmp);
  }
  log(`installed Parakeet in ${Math.round((Date.now() - t0) / 1000)} s`);
}

export function ensure(what: string): void {
  needBase();
  if (what === "tesseract" || what === "all") ensureTesseract();
  if (what === "parakeet" || what === "all") ensureParakeet();
  if (!["tesseract", "parakeet", "all"].includes(what)) throw new Error("usage: ensure tesseract|parakeet|all");
}

const mime = (file: string): string => run("file", ["-b", "--mime-type", file]).trim();
/** A PDF whose text layer has more than 100 non-space characters needs no OCR. */
export const hasTextLayer = (text: string): boolean => text.replace(/\s/g, "").length > 100;
const tmpDir = (): string => fs.mkdtempSync(path.join(os.tmpdir(), "pks-media-"));

export function ocr(file: string, lang = "eng"): string {
  ensure("tesseract");
  const tess = (img: string) => spawnSync("tesseract", [img, "-", "-l", lang], { encoding: "utf8", maxBuffer: 1 << 26 }).stdout;
  if (mime(file) !== "application/pdf") return tess(file);
  const layer = spawnSync("pdftotext", ["-layout", file, "-"], { encoding: "utf8", maxBuffer: 1 << 28 }).stdout ?? "";
  if (hasTextLayer(layer)) return layer;
  const tmp = tmpDir();
  try {
    run("pdftoppm", ["-r", "300", "-gray", "-png", file, path.join(tmp, "p")]);
    return fs.readdirSync(tmp).filter((f) => f.endsWith(".png")).sort()
      .map((p, i) => `--- page ${i + 1} ---\n${tess(path.join(tmp, p))}`).join("");
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

/** How a file becomes the image the preview is made from. */
export function previewSource(type: string): "pdf" | "video" | "heic" | "image" {
  if (type === "application/pdf") return "pdf";
  if (type.startsWith("video/")) return "video";
  if (type === "image/heic" || type === "image/heif") return "heic";
  return "image";
}

/** JPEG qualities to try, best first, until the preview is under PREVIEW_MAX_BYTES. */
export const QUALITIES = [75, 65, 55, 45];

export function preview(input: string, out: string): { width: number; height: number; quality: number; bytes: number } {
  needBase();
  const tmp = tmpDir();
  try {
    let src = `${input}[0]`;
    const frame = path.join(tmp, "f.png");
    const ff = (...a: string[]) => spawnSync("ffmpeg", ["-nostdin", "-loglevel", "error", ...a], { stdio: "ignore" }).status === 0;
    switch (previewSource(mime(input))) {
      case "pdf":
        run("pdftoppm", ["-r", "150", "-f", "1", "-l", "1", "-png", input, path.join(tmp, "p")]);
        src = path.join(tmp, fs.readdirSync(tmp).find((f) => f.endsWith(".png"))!); // pdftoppm wrote exactly one page
        break;
      case "video":
        if (!ff("-ss", "1", "-i", input, "-frames:v", "1", frame) && !ff("-i", input, "-frames:v", "1", frame))
          throw new Error(`no frame in ${input}`);
        src = frame;
        break;
      case "heic":
        if (!ff("-i", input, "-frames:v", "1", frame)) throw new Error(`could not decode ${input}`);
        src = frame;
        break;
    }
    let quality = QUALITIES[0];
    for (quality of QUALITIES) {
      run("convert", [src, "-auto-orient", "-flatten", "-resize", "800x800>", "-strip", "-sampling-factor", "4:2:0", "-quality", String(quality), out]);
      if (fs.statSync(out).size < PREVIEW_MAX_BYTES) break;
    }
    const [width, height] = run("identify", ["-format", "%w %h", out]).split(" ").map(Number);
    const bytes = fs.statSync(out).size;
    log(`${width}x${height} q${quality} ${Math.round(bytes / 1024)} KB -> ${out}`);
    return { width, height, quality, bytes };
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

/**
 * Split audio into chunks of lo-hi seconds, each ending at the quietest 0.1 s inside its window,
 * so memory stays flat on long memos and chunks break between words. Returns [start, end) sample
 * offsets.
 */
export function chunks(x: Float32Array, sr = SR, lo = 15, hi = 25): Array<[number, number]> {
  const win = Math.floor(sr / 10), out: Array<[number, number]> = [];
  for (let i = 0; i < x.length;) {
    let end = Math.min(x.length, i + hi * sr);
    if (end < x.length) {
      const start = i + lo * sr;
      let best = start, bestE = Infinity;
      for (let j = start; j + win <= end - win; j += win) {
        let e = 0;
        for (let k = j; k < j + win; k++) e += Math.abs(x[k]);
        if (e < bestE) { bestE = e; best = j; }
      }
      end = best + Math.floor(win / 2);
    }
    out.push([i, end]);
    i = end;
  }
  return out;
}

export const stamp = (sec: number): string =>
  `[${String(Math.floor(sec / 60)).padStart(2, "0")}:${String(Math.floor(sec % 60)).padStart(2, "0")}]`;

function loadAudio(file: string): Float32Array {
  const pcm = execFileSync("ffmpeg", ["-nostdin", "-loglevel", "error", "-i", file, "-f", "s16le", "-ac", "1", "-ar", String(SR), "-"], { maxBuffer: 1 << 30 });
  const ints = new Int16Array(pcm.buffer, pcm.byteOffset, Math.floor(pcm.byteLength / 2));
  return Float32Array.from(ints, (v) => v / 32768);
}

/** The parts of sherpa-onnx-node used here (it ships no types). */
interface Sherpa {
  OfflineRecognizer: new (config: object) => {
    createStream(): { acceptWaveform(w: { sampleRate: number; samples: Float32Array }): void };
    decode(stream: unknown): void;
    getResult(stream: unknown): { text: string };
  };
}

export function transcribe(file: string, timestamps = false, write: (line: string) => void = (l) => console.log(l)): void {
  ensure("parakeet");
  const t0 = Date.now();
  const sherpa = createRequire(path.join(addonDir(), "x.js"))("sherpa-onnx-node") as Sherpa;
  const m = modelDir();
  const rec = new sherpa.OfflineRecognizer({
    featConfig: { sampleRate: SR, featureDim: 80 },
    modelConfig: {
      transducer: { encoder: `${m}/encoder.int8.onnx`, decoder: `${m}/decoder.int8.onnx`, joiner: `${m}/joiner.int8.onnx` },
      tokens: `${m}/tokens.txt`, modelType: "nemo_transducer", numThreads: os.availableParallelism(), provider: "cpu", debug: 0,
    },
  });
  const x = loadAudio(file);
  for (const [a, b] of chunks(x)) {
    const s = rec.createStream();
    s.acceptWaveform({ sampleRate: SR, samples: x.subarray(a, b) });
    rec.decode(s);
    const text = rec.getResult(s).text.trim();
    if (text) write(timestamps ? `${stamp(a / SR)} ${text}` : text);
  }
  log(`${Math.round(x.length / SR)} s of audio in ${Math.round((Date.now() - t0) / 1000)} s`);
}

if (import.meta.main) {
  const [cmd, ...args] = process.argv.slice(2);
  const plain = args.filter((a) => !a.startsWith("--"));
  try {
    if (cmd === "ensure" && plain.length === 1) ensure(plain[0]);
    else if (cmd === "ocr" && plain.length >= 1) process.stdout.write(ocr(plain[0], plain[1]));
    else if (cmd === "preview" && plain.length === 2) preview(plain[0], plain[1]);
    else if (cmd === "transcribe" && plain.length === 1) transcribe(plain[0], args.includes("--timestamps"));
    else {
      process.stderr.write("usage: media.mts ensure tesseract|parakeet|all | ocr <file> [lang] | preview <in> <out.jpg> | transcribe <audio> [--timestamps]\n");
      process.exit(2);
    }
  } catch (e) {
    log(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }
}
