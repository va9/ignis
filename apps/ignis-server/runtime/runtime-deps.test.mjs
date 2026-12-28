import { describe, expect, it } from "vitest";
import fs from "fs";
import path from "path";
import { builtinModules } from "module";

// The image installs apps/ignis-server/runtime only. Keep it in step with the source tree.
const repo = path.resolve(import.meta.dirname, "..", "..", "..");
const readJson = (p) => JSON.parse(fs.readFileSync(path.join(repo, p), "utf-8"));
const runtime = readJson("apps/ignis-server/runtime/package.json");
const runtimeLock = readJson("apps/ignis-server/runtime/package-lock.json");
const root = readJson("package.json");
const serverCore = readJson("packages/server-core/package.json");

function sourceFiles(dir) {
  const out = [];

  for (const entry of fs.readdirSync(path.join(repo, dir), { withFileTypes: true })) {
    const rel = path.join(dir, entry.name);

    if (entry.isDirectory()) {
      // The headless-sync Obsidian plugin is bundled for the browser, not run by the server.
      if (!["node_modules", "dist", "obsidian"].includes(entry.name)) {
        out.push(...sourceFiles(rel));
      }
    } else if (/\.js$/.test(entry.name) && !/\.test\./.test(entry.name)) {
      out.push(rel);
    }
  }

  return out;
}

function bareRequires() {
  const found = new Set();

  for (const file of [
    ...sourceFiles("apps/ignis-server/server"),
    ...sourceFiles("packages/server-core/src"),
  ]) {
    const text = fs.readFileSync(path.join(repo, file), "utf-8");

    for (const [, name] of text.matchAll(/require\("([^"./][^"]*)"\)/g)) {
      const pkg = name.startsWith("@")
        ? name.split("/").slice(0, 2).join("/")
        : name.split("/")[0];

      if (!pkg.startsWith("node:") && !builtinModules.includes(pkg)) {
        found.add(pkg);
      }
    }
  }

  return found;
}

describe("server runtime dependencies", () => {
  it("lists every package the server requires", () => {
    const missing = [...bareRequires()].filter(
      (pkg) => pkg !== "@ignis/server-core" && !runtime.dependencies[pkg],
    );

    expect(missing).toEqual([]);
  });

  it("uses the same ranges as the workspace manifests", () => {
    const workspace = { ...root.dependencies, ...serverCore.dependencies };

    for (const [pkg, range] of Object.entries(runtime.dependencies)) {
      expect(workspace[pkg], pkg).toBe(range);
    }

    expect(runtime.overrides).toEqual(root.overrides);
  });

  it("has a lockfile for exactly these dependencies", () => {
    expect(runtimeLock.packages[""].dependencies).toEqual(runtime.dependencies);
  });
});
