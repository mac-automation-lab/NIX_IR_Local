import { createRequire, isBuiltin } from "node:module";

// Use the installed pnpm tree even when a parent directory has a Yarn PnP manifest.
export const nodeResolution = {
  name: "node-resolution",
  setup(bundler) {
    bundler.onResolve({ filter: /^[a-z@]/ }, ({ path, importer }) => {
      if (!importer || isBuiltin(path)) return;
      // Optional TypeScript CLI debugging aid, never installed or used by
      // createSourceFile. Do not resolve additional packages from a workspace.
      if (path === "source-map-support" && importer.endsWith("/typescript/lib/typescript.js"))
        return { path, namespace: "unused-debugger" };
      return { path: createRequire(importer).resolve(path) };
    });
    bundler.onLoad({ filter: /.*/, namespace: "unused-debugger" }, () => ({ contents: "module.exports = {}" }));
  },
};
