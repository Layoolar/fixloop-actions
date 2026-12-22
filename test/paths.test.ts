import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hideSecretFiles, PathGuard, patternIsSafe, toolPaths } from "../src/guards/paths.js";
import { BUILTIN_PROTECTED_PATHS } from "../src/repo-config.js";

let root: string;
let ws: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "fixloop-paths-"));
  ws = join(root, "repo");
  mkdirSync(join(ws, "src"), { recursive: true });
  mkdirSync(join(ws, ".git"), { recursive: true });
  mkdirSync(join(ws, "config"), { recursive: true });
  writeFileSync(join(ws, "src", "app.ts"), "export {}");
  writeFileSync(join(ws, ".env"), "DATABASE_URL=postgres://u:p@h/db");
  writeFileSync(join(ws, "config", ".env.production"), "X=1");
  writeFileSync(join(ws, "config", "server.pem"), "key");
  writeFileSync(join(ws, ".git", "config"), "[core]");
  writeFileSync(join(root, "outside.txt"), "secret");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("PathGuard", () => {
  it("allows normal files and the root for reading", () => {
    const g = new PathGuard(ws);
    expect(g.check("src/app.ts", "read")).toEqual({ ok: true, relativePath: "src/app.ts" });
    expect(g.check(join(ws, "src", "app.ts"), "read")).toMatchObject({ ok: true });
    expect(g.check(".", "read")).toMatchObject({ ok: true });
  });

  it.each(["../outside.txt", "src/../../outside.txt", ".git/config", ".env", "config/.env.production", "config/server.pem", "id_rsa", ".ssh/known_hosts"])(
    "denies %s",
    (p) => {
      expect(new PathGuard(ws).check(p, "read").ok).toBe(false);
    },
  );

  it("denies absolute paths outside the checkout", () => {
    expect(new PathGuard(ws).check(join(root, "outside.txt"), "read").ok).toBe(false);
  });

  it("denies writes to protected paths but allows normal writes", () => {
    const g = new PathGuard(ws, { writeProtected: [...BUILTIN_PROTECTED_PATHS, "src/billing/**"] });
    expect(g.check("src/app.ts", "write").ok).toBe(true);
    expect(g.check("src/new-file.ts", "write").ok).toBe(true);
    expect(g.check(".github/workflows/ci.yml", "write").ok).toBe(false);
    expect(g.check("src/billing/charge.ts", "write").ok).toBe(false);
    expect(g.check("deploy/Dockerfile", "write").ok).toBe(false);
    expect(g.check(".fixloop.yml", "write").ok).toBe(false);
    expect(g.check("src/billing/charge.ts", "read").ok).toBe(true);
  });

  it("follows symlinks that escape the checkout", () => {
    try {
      symlinkSync(root, join(ws, "escape"), "junction");
    } catch {
      return; // symlinks not permitted on this machine
    }
    expect(new PathGuard(ws).check("escape/outside.txt", "read").ok).toBe(false);
  });

  it("rejects unsafe glob patterns", () => {
    expect(patternIsSafe("src/**/*.ts")).toBe(true);
    expect(patternIsSafe(undefined)).toBe(true);
    expect(patternIsSafe("../**")).toBe(false);
    expect(patternIsSafe("/etc/*")).toBe(false);
    expect(patternIsSafe("C:/Windows/*")).toBe(false);
    expect(patternIsSafe("~/.ssh/*")).toBe(false);
  });

  it("extracts tool paths and refuses unknown tools", () => {
    expect(toolPaths("Read", { file_path: "a.ts" })).toEqual({ paths: ["a.ts"], kind: "read" });
    expect(toolPaths("Grep", { pattern: "x" })).toEqual({ paths: [], kind: "read" });
    expect(toolPaths("Edit", { file_path: "a.ts" })).toEqual({ paths: ["a.ts"], kind: "write" });
    expect(toolPaths("Bash", { command: "ls" })).toBeNull();
  });
});

describe("hideSecretFiles", () => {
  it("moves secret-looking files out and puts them back", async () => {
    const stash = join(root, "stash");
    const { hidden, restore } = await hideSecretFiles(ws, stash);
    expect(hidden.sort()).toEqual([".env", "config/.env.production", "config/server.pem"]);
    expect(existsSync(join(ws, ".env"))).toBe(false);
    expect(existsSync(join(ws, ".git", "config"))).toBe(true);
    expect(existsSync(join(ws, "src", "app.ts"))).toBe(true);
    await restore();
    expect(existsSync(join(ws, ".env"))).toBe(true);
    expect(existsSync(join(ws, "config", "server.pem"))).toBe(true);
  });
});
