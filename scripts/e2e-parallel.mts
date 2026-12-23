/* Run the e2e tests split across several Obsidians at once (test/e2e.mts › Sharding).
 *   node scripts/e2e-parallel.mts [n]     (default 4; npm run e2e)
 * Builds once, starts shard 1..n each on its own debugging port, and prints each shard's report
 * as it finishes; test/sealed/e2e.mts runs beside them. Exits 1 when any fails. `node test/e2e.mts` still runs everything in one. */
import { spawn, spawnSync } from "node:child_process";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");

/** Run shard i of n, or, after the last one, Sealed Sync's own test; resolves with its exit code and full output. */
function shard(i: number, n: number): Promise<{ code: number, out: string }> {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, ["--test-reporter=spec", path.join(ROOT, i > n ? "test/sealed/e2e.mts" : "test/e2e.mts")], {
      env: { ...process.env, E2E_SHARD: `${i}/${n}`, E2E_PORT: String(9333 + i), E2E_NO_BUILD: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    p.stdout.on("data", (d) => { out += d; });
    p.stderr.on("data", (d) => { out += d; });
    p.on("close", (code) => resolve({ code: code ?? 1, out }));
  });
}

if (import.meta.main) {
  const n = Number(process.argv[2]) || 4;
  const b = spawnSync(process.execPath, [path.join(ROOT, "scripts/build.mts")], { stdio: "inherit" });
  if (b.status !== 0) process.exit(1);
  const t0 = Date.now();
  const runs = await Promise.all(Array.from({ length: n + 1 }, (_, k) => shard(k + 1, n).then((r) => {
    console.log(`\n===== ${k < n ? `shard ${k + 1}/${n}` : "Sealed Sync"} (${r.code ? "FAILED" : "passed"}, ${Math.round((Date.now() - t0) / 1000)} s) =====\n${r.out}`);
    return r;
  })));
  const failed = runs.filter((r) => r.code !== 0).length;
  console.log(`\ne2e: ${n + 1 - failed}/${n + 1} passed in ${Math.round((Date.now() - t0) / 1000)} s`);
  process.exit(failed ? 1 : 0);
}
