import { readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

// The team's runbooks and support docs kept in their own repo (Brainstorm §6 "Better answers").
// Only the file names go in the prompt; the agent reads the relevant ones with Read.

export const DEFAULT_KNOWLEDGE_DIRS = ["docs/runbooks", "runbooks", "docs/support", ".fixloop/knowledge"];
const DOC = /\.(md|mdx|markdown|txt|rst)$/i;
const MAX_FILES = 50;

export function findKnowledgeFiles(workspace: string, extra: string[] = [], isProtected: (path: string) => boolean = () => false): string[] {
  const out: string[] = [];
  const walk = (abs: string, depth: number) => {
    if (out.length >= MAX_FILES || depth > 4) return;
    let st;
    try {
      st = statSync(abs);
    } catch {
      return;
    }
    const rel = relative(workspace, abs).split(sep).join("/");
    if (rel.startsWith("..")) return; // stays inside the checkout
    if (st.isFile()) {
      if (DOC.test(rel) && !isProtected(rel) && !out.includes(rel)) out.push(rel);
      return;
    }
    if (!st.isDirectory()) return;
    for (const name of readdirSync(abs).sort()) {
      if (name === "node_modules" || name === ".git") continue;
      walk(join(abs, name), depth + 1);
    }
  };
  for (const dir of [...DEFAULT_KNOWLEDGE_DIRS, ...extra]) walk(join(workspace, dir), 0);
  return out;
}
