import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);

const __pathsDirname = path.dirname(fileURLToPath(import.meta.url));
export const PLUGIN_ROOT = path.resolve(__pathsDirname, "..");

export const SAFE_ID_RE = /^[a-zA-Z0-9._-]+$/;

export function assertSafeId(id, label = "id") {
  if (!id || typeof id !== "string" || !SAFE_ID_RE.test(id)) {
    throw new Error(`Invalid ${label}: '${id}' (must match ${SAFE_ID_RE})`);
  }
  return id;
}

export function getStateDir() {
  const dir = process.env.YOPO_WARDEN_STATE_DIR
    ? path.resolve(process.env.YOPO_WARDEN_STATE_DIR)
    : path.join(os.homedir(), ".gemini", "cache", "yopo-warden");
  ensureDir(dir, 0o700);
  return dir;
}

export function ensureDir(dir, mode = 0o700) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode });
  }
  try {
    fs.chmodSync(dir, mode);
  } catch {
    // Ignore on platforms/filesystems without POSIX chmod
  }
  return dir;
}

export function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return structuredClone(fallback);
    const raw = fs.readFileSync(filePath, "utf8");
    if (!raw.trim()) return structuredClone(fallback);
    return JSON.parse(raw);
  } catch {
    return structuredClone(fallback);
  }
}

export function writeFileAtomic(filePath, content, mode = 0o600) {
  const dir = path.dirname(filePath);
  ensureDir(dir, 0o700);
  const tmp = `${filePath}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  fs.writeFileSync(tmp, content, { mode });
  fs.renameSync(tmp, filePath);
  try {
    fs.chmodSync(filePath, mode);
  } catch {
    // Best effort
  }
}

export function writeJsonAtomic(filePath, data, mode = 0o600) {
  writeFileAtomic(filePath, JSON.stringify(data, null, 2) + "\n", mode);
}

export function appendJsonl(filePath, record) {
  ensureDir(path.dirname(filePath), 0o700);
  fs.appendFileSync(filePath, JSON.stringify(record) + "\n", { mode: 0o600 });
}

/**
 * Resolves `targetPath` safely, canonicalizing symlinks even if leaf segments don't exist yet.
 * If `targetPath` is relative and `baseDir` is null/empty, returns "" (fail-closed).
 */
export function resolveSafePath(targetPath, baseDir = null) {
  if (!targetPath || typeof targetPath !== "string") return "";
  const expanded = targetPath.startsWith("~/")
    ? path.join(os.homedir(), targetPath.slice(2))
    : targetPath;

  if (!path.isAbsolute(expanded) && !baseDir) {
    return "";
  }

  const resolved = path.isAbsolute(expanded)
    ? path.resolve(expanded)
    : path.resolve(baseDir, expanded);

  // Walk up to the nearest existing ancestor so symlinks like /tmp -> /private/tmp
  // are canonicalized even for not-yet-created files.
  let probe = resolved;
  const suffix = [];
  while (true) {
    try {
      const real = fs.realpathSync(probe);
      return suffix.length > 0 ? path.join(real, ...suffix.reverse()) : real;
    } catch {
      const parent = path.dirname(probe);
      if (parent === probe) return resolved;
      suffix.push(path.basename(probe));
      probe = parent;
    }
  }
}

function globToRegex(glob) {
  const norm = glob.replace(/\\/g, "/");
  // Special-case trailing `/**` so `dir/**` matches BOTH `dir` itself AND `dir/...`
  const hasTrailingGlobstar = norm.endsWith("/**") && norm.length > 3;
  const baseGlob = hasTrailingGlobstar ? norm.slice(0, -3) : norm;

  const compile = (g) => {
    let re = "";
    for (let i = 0; i < g.length; i++) {
      const ch = g[i];
      if (ch === "*") {
        if (g[i + 1] === "*") {
          i++;
          if (g[i + 1] === "/") {
            i++;
            re += "(?:.*/)?";
          } else {
            re += ".*";
          }
        } else {
          re += "[^/]*";
        }
      } else if (ch === "?") {
        re += "[^/]";
      } else if (/[.+^${}()|[\]\\]/.test(ch)) {
        re += "\\" + ch;
      } else {
        re += ch;
      }
    }
    return re;
  };

  const flags = process.platform === "darwin" || process.platform === "win32" ? "i" : "";
  if (hasTrailingGlobstar) {
    const prefixRe = compile(baseGlob);
    return new RegExp(`^${prefixRe}(?:/.*)?$`, flags);
  }
  return new RegExp(`^${compile(norm)}$`, flags);
}

/**
 * Canonicalizes the non-wildcard static prefix of an absolute glob pattern
 * (e.g. `/tmp/ws/**` -> `/private/tmp/ws/**` on macOS).
 */
function canonicalizeAbsoluteGlob(absGlob) {
  const expanded = absGlob.startsWith("~/")
    ? path.join(os.homedir(), absGlob.slice(2))
    : absGlob;
  const norm = expanded.replace(/\\/g, "/");
  const wildcardIdx = norm.search(/[*?]/);
  if (wildcardIdx < 0) return resolveSafePath(norm).replace(/\\/g, "/");

  const before = norm.slice(0, wildcardIdx);
  const lastSlash = before.lastIndexOf("/");
  const staticPrefix = lastSlash > 0 ? before.slice(0, lastSlash) : "/";
  const tail = lastSlash >= 0 ? norm.slice(lastSlash + 1) : norm;
  const realPrefix = resolveSafePath(staticPrefix).replace(/\\/g, "/").replace(/\/+$/, "");
  return `${realPrefix}/${tail}`;
}

/**
 * Checks whether `candidatePath` is permitted by `patterns` relative to `workspaceRoots` / `cwd`.
 * - Relative `candidatePath` is resolved against `cwd` first (then each workspace root).
 * - If `candidatePath` is relative and BOTH `cwd` and `workspaceRoots` are empty, returns `false` (fail-closed).
 */
export function matchesAllowedPath(candidatePath, patterns, workspaceRoots = [], cwd = null) {
  if (!candidatePath || !Array.isArray(patterns) || patterns.length === 0) {
    return false;
  }

  const roots = [];
  if (cwd) roots.push(cwd);
  for (const r of workspaceRoots || []) {
    if (r && !roots.includes(r)) roots.push(r);
  }

  const expandedCand = candidatePath.startsWith("~/")
    ? path.join(os.homedir(), candidatePath.slice(2))
    : candidatePath;
  const isAbsCand = path.isAbsolute(expandedCand);

  if (!isAbsCand && roots.length === 0) {
    return false; // Fail-closed: never resolve relative paths against hook's plugin dir
  }

  const primaryBase = cwd || roots[0] || null;
  const safeTarget = resolveSafePath(expandedCand, primaryBase).replace(/\\/g, "/");
  if (!safeTarget) return false;

  const eq = (a, b) =>
    process.platform === "darwin" || process.platform === "win32"
      ? a.toLowerCase() === b.toLowerCase()
      : a === b;
  const startsWithDir = (target, dirPrefix) => {
    const t = process.platform === "darwin" || process.platform === "win32" ? target.toLowerCase() : target;
    const p =
      process.platform === "darwin" || process.platform === "win32"
        ? dirPrefix.toLowerCase()
        : dirPrefix;
    return t === p || t.startsWith(p + "/");
  };

  for (const rawPattern of patterns) {
    if (!rawPattern || typeof rawPattern !== "string") continue;
    const pat = rawPattern.trim();
    if (!pat) continue;

    const isAbsPat = path.isAbsolute(pat) || pat.startsWith("~/");

    if (pat.includes("*") || pat.includes("?")) {
      if (isAbsPat) {
        const canonGlob = canonicalizeAbsoluteGlob(pat);
        if (globToRegex(canonGlob).test(safeTarget)) return true;
      } else {
        for (const root of roots) {
          const safeRoot = resolveSafePath(root).replace(/\\/g, "/").replace(/\/+$/, "");
          if (startsWithDir(safeTarget, safeRoot)) {
            const rel = safeTarget.length === safeRoot.length ? "" : safeTarget.slice(safeRoot.length + 1);
            const cleanPat = pat.replace(/^\.\/+/, "");
            if (globToRegex(cleanPat).test(rel)) return true;
          }
        }
      }
      continue;
    }

    // Exact path or directory prefix
    const candidatePrefixes = isAbsPat
      ? [resolveSafePath(pat)]
      : roots.map((r) => resolveSafePath(pat, r));

    for (const prefix of candidatePrefixes) {
      if (!prefix) continue;
      const normPrefix = prefix.replace(/\\/g, "/").replace(/\/+$/, "");
      if (eq(safeTarget, normPrefix) || startsWithDir(safeTarget, normPrefix)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Defense-in-depth guard (SEC-8): rejects any task/Codex `cwd` that equals, is inside,
 * or is an ancestor of YOPO's control-plane directories (stateDir, ~/.gemini/config,
 * ~/.codex, PLUGIN_ROOT), preventing Codex from ever modifying ACLs, tasks, or hooks.
 */
export function assertSafeTaskCwd(cwd) {
  if (!cwd || typeof cwd !== "string") {
    throw new Error("SECURITY_POLICY: task cwd is required.");
  }
  const safeCwd = resolveSafePath(cwd).replace(/\\/g, "/").replace(/\/+$/, "") || "/";
  const home = resolveSafePath(os.homedir()).replace(/\\/g, "/").replace(/\/+$/, "");

  const protectedRoots = [
    resolveSafePath(getStateDir()),
    resolveSafePath(path.join(home, ".gemini", "config")),
    resolveSafePath(path.join(home, ".codex")),
    resolveSafePath(path.join(home, ".codex-profiles")),
    resolveSafePath(path.join(home, ".yopo-warden")),
    resolveSafePath(PLUGIN_ROOT),
  ]
    .filter(Boolean)
    .map((p) => p.replace(/\\/g, "/").replace(/\/+$/, ""));

  const norm = (s) =>
    process.platform === "darwin" || process.platform === "win32" ? s.toLowerCase() : s;
  const nCwd = norm(safeCwd);

  if (nCwd === "/" || nCwd === norm(home)) {
    throw new Error(`SECURITY_POLICY: refusing broad root/home cwd '${safeCwd}'.`);
  }

  for (const prot of protectedRoots) {
    const nProt = norm(prot);
    const cwdInsideProt = nCwd === nProt || nCwd.startsWith(nProt + "/");
    const cwdIsAncestorOfProt = nProt.startsWith(nCwd + "/");
    if (cwdInsideProt || cwdIsAncestorOfProt) {
      throw new Error(
        `SECURITY_POLICY: task cwd '${safeCwd}' overlaps or encloses protected control-plane path '${prot}'.`
      );
    }
  }
  return safeCwd;
}

export function parseDurationMs(spec) {
  if (typeof spec === "number" && Number.isFinite(spec)) return spec;
  if (!spec || typeof spec !== "string") return 10 * 60 * 1000;
  const trimmed = spec.trim().toLowerCase();
  const m = trimmed.match(/^(\d+(?:\.\d+)?)\s*(ms|s|m|h)?$/);
  if (!m) throw new Error(`Invalid duration: ${spec}`);
  const val = Number(m[1]);
  const unit = m[2] || "m";
  const mult = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 }[unit];
  return Math.max(1000, Math.round(val * mult));
}

/**
 * Strictly sanitizes `allowedDirs` into safe relative directory/file prefixes inside `repoRoot`
 * for `git checkout --` / `git clean` (blocks `.`, `..`, `.git`, leading `/`, `-`, `:`, `*`, `?`).
 */
export function sanitizeGitRevertPrefixes(allowedDirs = [], repoRoot) {
  const safeRoot = resolveSafePath(repoRoot).replace(/\\/g, "/").replace(/\/+$/, "");
  if (!safeRoot) return [];
  const normCase = (s) =>
    process.platform === "darwin" || process.platform === "win32" ? s.toLowerCase() : s;
  const nRoot = normCase(safeRoot);
  const out = [];

  for (const raw of allowedDirs || []) {
    if (!raw || typeof raw !== "string") continue;
    const stripped = raw
      .replace(/\\/g, "/")
      .trim()
      .replace(/\/\*\*$/, "")
      .replace(/\/\*$/, "")
      .replace(/^\.\/+/, "");
    if (!stripped) continue;
    if (
      stripped === "." ||
      stripped === ".." ||
      stripped.startsWith("/") ||
      stripped.startsWith("-") ||
      stripped.startsWith(":") ||
      stripped.includes("*") ||
      stripped.includes("?")
    ) {
      continue;
    }
    const clean = path.posix.normalize(stripped).replace(/\/+$/, "");
    if (
      !clean ||
      clean === "." ||
      clean === ".." ||
      clean === ".git" ||
      clean.startsWith(".git/") ||
      clean.startsWith("../") ||
      clean.startsWith("/") ||
      clean.startsWith("-") ||
      clean.startsWith(":") ||
      clean.split("/").includes("..")
    ) {
      continue;
    }
    const absTarget = resolveSafePath(clean, safeRoot).replace(/\\/g, "/").replace(/\/+$/, "");
    const nTarget = normCase(absTarget);
    if (!nTarget || nTarget === nRoot || !nTarget.startsWith(nRoot + "/")) {
      continue;
    }
    out.push(clean);
  }
  return [...new Set(out)];
}

/**
 * Reverts uncommitted tracked modifications & untracked files strictly inside `allowedDirs`
 * relative to `repoRoot`, while preserving any pre-existing dirty files recorded in `gitBaseline`.
 */
export async function revertUncommittedInScope(cwd, allowedDirs = [], gitBaseline = null) {
  const repoRoot = gitBaseline?.repoRoot ? resolveSafePath(gitBaseline.repoRoot) : resolveSafePath(cwd);
  if (!repoRoot) return [];
  const cleanPrefixes = sanitizeGitRevertPrefixes(allowedDirs, repoRoot);
  if (cleanPrefixes.length === 0) return [];

  const dirtyHashes = gitBaseline?.dirtyHashes || {};
  const reverted = [];

  try {
    const { stdout } = await execFileAsync(
      "git",
      ["status", "--porcelain", "-uall", "-z", "--", ...cleanPrefixes],
      { cwd: repoRoot }
    );
    const entries = stdout.split("\0").filter(Boolean);
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      const xy = entry.slice(0, 2);
      const relPath = entry.slice(3);
      if (xy.startsWith("R") || xy.startsWith("C")) {
        i += 1; // skip origin path in -z output
      }
      if (!relPath || Object.prototype.hasOwnProperty.call(dirtyHashes, relPath)) {
        continue; // Preserve pre-existing dirty files!
      }
      if (relPath === ".git" || relPath.startsWith(".git/") || relPath.startsWith("-") || relPath.startsWith(":")) {
        continue;
      }
      if (xy === "??") {
        const full = resolveSafePath(relPath, repoRoot);
        if (full && full.startsWith(repoRoot + path.sep)) {
          fs.rmSync(full, { recursive: true, force: true });
          reverted.push(relPath);
        }
      } else {
        try {
          await execFileAsync("git", ["checkout", "--", relPath], { cwd: repoRoot });
          reverted.push(relPath);
        } catch {
          // ignore
        }
      }
    }
  } catch {
    // ignore non-git or empty status
  }

  return reverted;
}
