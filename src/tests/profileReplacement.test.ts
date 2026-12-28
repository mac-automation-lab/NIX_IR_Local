import { link, mkdtemp, open, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Project } from "../optimize/project.js";

vi.mock("node:fs/promises", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, open: vi.fn(fs.open) };
});

let root: string, path: string, project: Project;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "nix-replacement-"));
  project = new Project(root, {directory:"/fixture", project:"example"});
  await project.skip("short_log");
  const dir = join(root, ".v2");
  path = join(dir, (await readdir(dir))[0]);
});
afterEach(async () => {
  vi.mocked(open).mockReset();
  await rm(root, { recursive:true, force:true });
});

// Use real file descriptors. Move a replacement over the opened path in
// precisely the interval between open and fstat, independent of scheduling.
async function replaceOnOpen(times: number, unsafe = false) {
  const original = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  const snapshot = await readFile(path);
  const handles: Awaited<ReturnType<typeof open>>[] = [];
  vi.mocked(open).mockImplementation(async (name, ...args) => {
    const handle = await original.open(name, ...args);
    if (name === path) {
      handles.push(handle);
      if (handles.length <= times) {
        await writeFile(path + ".new", snapshot, { flag:"wx", mode:0o600 });
        if (unsafe) await link(path + ".new", path + ".link");
        await rename(path + ".new", path);
      }
    }
    return handle;
  });
  return handles;
}

it("reopens an unlinked snapshot and closes every descriptor", async () => {
  const handles = await replaceOnOpen(2);
  expect((await project.stats()).commands).toBe(1);
  expect(handles.map(h => h.fd)).toEqual([-1, -1, -1]);
});
it("rejects a replacement with a second link", async () => {
  const handles = await replaceOnOpen(1, true);
  await expect(project.stats()).rejects.toMatchObject({code:"INVALID_OPTIMIZER_STATE"});
  expect(handles.map(h => h.fd)).toEqual([-1, -1]);
});
it("bounds retries when a writer keeps replacing the file", async () => {
  const handles = await replaceOnOpen(8);
  await expect(project.stats()).rejects.toMatchObject({code:"INVALID_OPTIMIZER_STATE"});
  expect(handles.map(h => h.fd)).toEqual([-1, -1, -1, -1]);
});
