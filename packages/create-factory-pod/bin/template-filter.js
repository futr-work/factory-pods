// A template is the deployable pod, so operator-local state must never travel with it:
// env files, local databases, build output, installed dependencies and VCS metadata.
// `.dev.vars.example` and `.env.example` are documentation and stay.
const SKIP_DIRECTORIES = new Set([
  "node_modules",
  ".git",
  ".wrangler",
  "dist",
  "data",
  "coverage",
  ".factory",
  ".turbo",
]);
const SKIP_FILES = new Set(["package-lock.json", ".DS_Store"]);

/** True when a path relative to a template root must be excluded from the copy. */
export function isOperatorLocalPath(relativePath) {
  const parts = relativePath.split(/[\\/]/).filter(Boolean);
  if (parts.some((part) => SKIP_DIRECTORIES.has(part))) return true;
  const base = parts.at(-1) ?? "";
  if (SKIP_FILES.has(base)) return true;
  if (base.endsWith(".log")) return true;
  if (/\.sqlite(?:-(?:wal|shm))?$/.test(base)) return true;
  if (base === ".env" || base === ".dev.vars") return true;
  if (/^\.env\./.test(base) || /^\.dev\.vars\./.test(base)) return !/\.example$/.test(base);
  return false;
}
