// Simulated process death. Everything a client changes on disk goes through node:fs/promises, so wrapping that one
// module lets a test stop a client before its Nth change. After that every call of that client fails, reads included,
// so no clean-up code can run: the disk is left as a killed process would leave it.
import { AsyncLocalStorage } from "node:async_hooks";
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";

export class Killed extends Error { constructor() { super("killed"); } }
export interface Life { at: number; n: number; dead: boolean } // at: die at this change (Infinity: only count)
const life = new AsyncLocalStorage<Life>();
export const newLife = (at = Infinity): Life => ({ at, n: 0, dead: false });
export const living = <T,>(l: Life, f: () => Promise<T>): Promise<T> => life.run(l, f);

/** Called before a change; true = this is where the process dies. */
function dies(change: boolean): boolean {
  const l = life.getStore();
  if (!l) return false;
  if (l.dead) throw new Killed();
  if (change && ++l.n === l.at) { l.dead = true; return true; }
  return false;
}
export function step(): void { if (dies(true)) throw new Killed(); }
export function check(): void { dies(false); }

const real = { ...fsp } as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
const box = fsp as unknown as typeof real;
for (const name of ["rename", "rm", "unlink", "mkdir", "rmdir", "chmod"]) box[name] = async (...a) => { step(); return real[name](...a); };
for (const name of ["readFile", "readdir", "stat", "lstat"]) box[name] = async (...a) => { check(); return real[name](...a); };
box.writeFile = async (file, data, opt) => {
  if (dies(true)) { // cut off half way
    const b = typeof data === "string" ? Buffer.from(data) : Buffer.from(data as Uint8Array);
    await real.writeFile(file, b.subarray(0, b.length >> 1), opt);
    throw new Killed();
  }
  return real.writeFile(file, data, opt);
};
syncBuiltinESMExports();

