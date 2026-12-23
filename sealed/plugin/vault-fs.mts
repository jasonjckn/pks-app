/* Obsidian's file API (vault.adapter) as the few node:fs calls the engine makes. "/" is the vault folder.
 * What the phone's adapter does differently from Node, read from Obsidian 1.15.1:
 * - A rename onto an existing file fails (the engine never needs one: `posix: false`).
 * - A rename from a hidden folder isn't reported, so Obsidian wouldn't show the new note: `update` tells it.
 * - A note renamed into .trash/ stays open, from the trash: trashLocal is the move that Obsidian sees as a removal.
 * - rmdir deletes whatever is inside, so an emptied folder goes to .trash/ too: a note created there meanwhile survives.
 * - Names come back in NFC and with plain spaces, so they are asked for that way too (`normalize`).
 * - Errors may carry no code; the engine and isomorphic-git go by ENOENT. */
import type { DataAdapter } from "obsidian";
import type { Fs } from "../engine.mts";

export type Adapter = Pick<DataAdapter, "stat" | "list" | "readBinary" | "writeBinary" | "append" | "mkdir" | "remove" | "rename" | "trashLocal">
  & { /** not in Obsidian's typed API, but both adapters have it */ update?(path: string): Promise<void> };

const failure = (code: string, p: string) => Object.assign(new Error(`${code}: ${p}`), { code });
const base = (p: string) => p.slice(p.lastIndexOf("/") + 1);

export function vaultFs(a: Adapter, normalize: (p: string) => string): Fs {
  const stat = async (file: string) => {
    const s = await a.stat(normalize(file));
    if (!s) throw failure("ENOENT", file);
    const folder = s.type === "folder";
    return { isFile: () => !folder, isDirectory: () => folder, isSymbolicLink: () => false, mode: folder ? 0o040000 : 0o100644, size: s.size, mtimeMs: s.mtime, ctimeMs: s.ctime, dev: 0, ino: 0, uid: 0, gid: 0 };
  };
  /** A failure on a path that isn't there is ENOENT, whatever the adapter called it. */
  const at = async <T,>(file: string, f: (p: string) => Promise<T>): Promise<T> => {
    try { return await f(normalize(file)); } catch (e) { await stat(file); throw e; }
  };
  const remove = (file: string) => at(file, (p) => a.remove(p));
  const promises = {
    stat, lstat: stat,
    async readFile(file: string, o?: string | { encoding?: string }) {
      const data = new Uint8Array(await at(file, (p) => a.readBinary(p)));
      return (typeof o === "string" ? o : o?.encoding) ? new TextDecoder().decode(data) : data;
    },
    async writeFile(file: string, data: Uint8Array | string) {
      const b = typeof data === "string" ? new TextEncoder().encode(data) : data;
      await a.writeBinary(normalize(file), new Uint8Array(b).buffer); // a copy: a Buffer is a window on a larger block, and so is its slice()
    },
    async readdir(dir: string, o?: { withFileTypes?: boolean }) {
      const { files, folders } = await at(dir, (p) => a.list(p));
      if (!o?.withFileTypes) return [...files, ...folders].map(base);
      const entry = (folder: boolean) => (p: string) => ({ name: base(p), isFile: () => !folder, isDirectory: () => folder });
      return [...files.map(entry(false)), ...folders.map(entry(true))];
    },
    async mkdir(dir: string) { await a.mkdir(normalize(dir)); }, // makes the parents too, and is content when it exists
    async rename(from: string, to: string) {
      const p = normalize(to);
      if (p.startsWith(".trash/")) { await at(from, (q) => a.trashLocal(q)); return; } // it picks a free name itself
      await at(from, (q) => a.rename(q, p));
      if (a.update) await a.update(p); else await a.append(p, "");
    },
    unlink: remove,
    async rm(file: string, o?: { force?: boolean }) { try { await remove(file); } catch (e) { if (!o?.force || (e as { code?: string }).code !== "ENOENT") throw e; } },
    rmdir: (dir: string) => at(dir, (p) => a.trashLocal(p)),
    async readlink(file: string) { throw failure("ENOSYS", file); },
    async symlink(file: string) { throw failure("ENOSYS", file); },
  };
  return { promises } as unknown as Fs;
}
