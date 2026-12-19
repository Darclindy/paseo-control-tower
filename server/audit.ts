import { existsSync } from "node:fs";
import { resolve, relative, isAbsolute, sep } from "node:path";

const PROJECT_NORM_FILES = [
  "AGENTS.md",
  "CLAUDE.md",
  "GEMINI.md",
  "docs/COLLABORATION_SOP.md",
];

export function detectProjectDocs(root: string): string[] {
  if (!root) return [];
  return PROJECT_NORM_FILES.filter((rel) => existsSync(resolve(root, rel)));
}

export function normalizeAuditPath(root: string, raw: string) {
  const trimmed = raw.trim();
  if (!root) return trimmed.replace(/\\/g, "/");
  if (/^[a-z]:[\\/]/i.test(root) && /^[a-z]:[\\/]/i.test(trimmed)) {
    const normRoot = root.replace(/\\/g, "/").replace(/\/+$/, "");
    const normRaw = trimmed.replace(/\\/g, "/");
    if (normRaw.toLowerCase().startsWith(normRoot.toLowerCase() + "/"))
      return normRaw.slice(normRoot.length + 1);
  }
  const abs = isAbsolute(trimmed) ? resolve(trimmed) : resolve(root, trimmed);
  const rel = relative(resolve(root), abs);
  if (!rel || isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep))
    return trimmed.replace(/\\/g, "/");
  return rel.replace(/\\/g, "/");
}
