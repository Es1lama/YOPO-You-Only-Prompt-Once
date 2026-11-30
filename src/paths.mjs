import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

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

export function writeJsonAtomic(filePath, data, mode = 0o600) {
  const dir = path.dirname(filePath);
  ensureDir(dir, 0o700);
  const tmp = `${filePath}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode });
  fs.renameSync(tmp, filePath);
  try {
    fs.chmodSync(filePath, mode);
  } catch {
    // Best effort
  }
}

export function appendJsonl(filePath, record) {
  ensureDir(path.dirname(filePath), 0o700);
  fs.appendFileSync(filePath, JSON.stringify(record) + "\n", { mode: 0o600 });
}

export function resolveSafePath(targetPath, baseDir = process.cwd()) {
  if (!targetPath || typeof targetPath !== "string") return "";
  const expanded = targetPath.startsWith("~/")
    ? path.join(os.homedir(), targetPath.slice(2))
    : targetPath;
  const resolved = path.isAbsolute(expanded)
    ? path.resolve(expanded)
    : path.resolve(baseDir || process.cwd(), expanded);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function globToRegex(glob) {
  const norm = glob.replace(/\\/g, "/");
  let re = "^";
  for (let i = 0; i < norm.length; i++) {
    const ch = norm[i];
    if (ch === "*") {
      if (norm[i + 1] === "*") {
        i++;
        if (norm[i + 1] === "/") {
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
  re += "$";
  return new RegExp(re);
}

/**
 * Checks whether `candidatePath` is permitted by `patterns` relative to any of `workspaceRoots`.
 * Supports exact paths, directory prefixes (e.g. `backend/internal/mod_finance`),
 * and globs (e.g. `backend/internal/mod_finance/**`).
 */
export function matchesAllowedPath(candidatePath, patterns, workspaceRoots = []) {
  if (!candidatePath || !Array.isArray(patterns) || patterns.length === 0) {
    return false;
  }
  const roots = workspaceRoots.length > 0 ? workspaceRoots : [process.cwd()];
  const safeTarget = resolveSafePath(candidatePath, roots[0]).replace(/\\/g, "/");

  for (const rawPattern of patterns) {
    if (!rawPattern || typeof rawPattern !== "string") continue;
    const pat = rawPattern.trim();
    if (!pat) continue;

    // If pattern contains glob wildcards
    if (pat.includes("*") || pat.includes("?")) {
      if (path.isAbsolute(pat)) {
        const re = globToRegex(path.resolve(pat));
        if (re.test(safeTarget)) return true;
      } else {
        for (const root of roots) {
          const safeRoot = resolveSafePath(root).replace(/\\/g, "/").replace(/\/+$/, "");
          if (safeTarget === safeRoot || safeTarget.startsWith(safeRoot + "/")) {
            const rel = safeTarget.slice(safeRoot.length + 1);
            const re = globToRegex(pat.replace(/^\.\/+/, ""));
            if (re.test(rel)) return true;
          }
        }
      }
      continue;
    }

    // Exact path or directory prefix
    const candidatePrefixes = path.isAbsolute(pat)
      ? [resolveSafePath(pat)]
      : roots.map((r) => resolveSafePath(pat, r));

    for (const prefix of candidatePrefixes) {
      const normPrefix = prefix.replace(/\\/g, "/").replace(/\/+$/, "");
      if (safeTarget === normPrefix || safeTarget.startsWith(normPrefix + "/")) {
        return true;
      }
    }
  }
  return false;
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
