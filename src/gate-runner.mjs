import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { matchesAllowedPath, resolveSafePath } from "./paths.mjs";

const execFileAsync = promisify(execFile);

const TRASH_FILE_RE =
  /(?:^|\/)(?:utils|helpers|common|misc|shared_helpers)\.(?:go|ts|tsx|js|jsx|mjs)$|(?:_part\d+|_ext)\.(?:go|ts|tsx|js|jsx|mjs)$/i;

const TEST_FILE_RE =
  /(?:_test\.go|\.(?:test|spec)\.(?:ts|tsx|js|jsx|mjs)|(?:^|\/)test_[^/]+\.py|_test\.(?:py|rs))$/i;
const TEST_SKIP_RE =
  /(?:\b(?:t\.Skip|t\.Skipf|t\.SkipNow|it\.skip|test\.skip|describe\.skip|it\.only|test\.only|describe\.only|xit|xtest|xdescribe)\s*\(|@pytest\.mark\.skip|^\s*#\[ignore\])/m;

function hashFileSync(filePath) {
  try {
    const stat = fs.lstatSync(filePath);
    if (stat.isSymbolicLink()) {
      return `symlink:${fs.readlinkSync(filePath)}`;
    }
    if (!stat.isFile()) return null;
    if (stat.size > 4 * 1024 * 1024) return `size:${stat.size}:${stat.mtimeMs}`;
    return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
  } catch {
    return null;
  }
}

async function runGit(args, cwd, timeoutMs = 15_000) {
  return await execFileAsync("git", ["-c", "core.quotePath=false", ...args], {
    cwd,
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
  });
}

/**
 * Parses `git status --porcelain=v1 -z -uall` output into structured entries.
 * Preserves XY status codes and BOTH old and new paths on renames/copies (`R` / `C`).
 */
export function parseGitPorcelainZ(raw) {
  const entries = [];
  if (!raw) return entries;
  const tokens = raw.split("\0");
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!tok || tok.length < 4) continue;
    const x = tok[0];
    const y = tok[1];
    const filePath = tok.slice(3);
    const isRenameOrCopy = x === "R" || x === "C" || y === "R" || y === "C";
    let origPath = null;
    if (isRenameOrCopy && i + 1 < tokens.length) {
      origPath = tokens[++i] || null;
    }
    entries.push({
      xy: `${x}${y}`,
      deleted: (x === "D" || y === "D") && x !== "A" && y !== "A",
      path: filePath,
      origPath,
    });
  }
  return entries;
}

/**
 * Captures repository root, current HEAD commit, and hashes of pre-existing dirty files
 * so gates can detect `git commit` evasion without blaming Codex for pre-existing dirty files.
 */
export async function captureGitBaseline(cwd) {
  const resolvedCwd = path.resolve(cwd);
  let repoRoot = null;
  try {
    const { stdout } = await runGit(["rev-parse", "--show-toplevel"], resolvedCwd);
    repoRoot = stdout.trim();
  } catch (err) {
    const msg = String(err?.stderr || err?.message || "");
    if (/not a git repository/i.test(msg)) {
      return { isGitRepo: false, repoRoot: null, baseHead: null, dirtyHashes: {} };
    }
    return { isGitRepo: false, gitError: msg.slice(0, 300), repoRoot: null, baseHead: null, dirtyHashes: {} };
  }

  let baseHead = null;
  try {
    const { stdout } = await runGit(["rev-parse", "HEAD"], repoRoot);
    baseHead = stdout.trim() || null;
  } catch {
    baseHead = null; // unborn repo without commits yet
  }

  const dirtyHashes = {};
  try {
    const { stdout } = await runGit(["status", "--porcelain=v1", "-z", "-uall"], repoRoot);
    for (const e of parseGitPorcelainZ(stdout)) {
      dirtyHashes[e.path] = hashFileSync(path.join(repoRoot, e.path));
      if (e.origPath) dirtyHashes[e.origPath] = hashFileSync(path.join(repoRoot, e.origPath));
    }
  } catch {
    // Best effort
  }

  return { isGitRepo: true, repoRoot, baseHead, dirtyHashes };
}

/**
 * Collects changed files (working tree + committed since `baseHead`), filtering out
 * pre-existing dirty files whose content hash hasn't changed since task creation.
 */
export async function inspectGitChanges(cwd, gitBaseline = null) {
  const resolvedCwd = path.resolve(cwd);
  let repoRoot = null;
  try {
    const { stdout } = await runGit(["rev-parse", "--show-toplevel"], resolvedCwd);
    repoRoot = stdout.trim();
  } catch (err) {
    const msg = String(err?.stderr || err?.message || "");
    if (/not a git repository/i.test(msg)) {
      return { isGitRepo: false, gitError: null, repoRoot: null, scopePaths: [], activePaths: [] };
    }
    return {
      isGitRepo: true,
      gitError: `git rev-parse failed: ${msg.slice(0, 300)}`,
      repoRoot: null,
      scopePaths: [],
      activePaths: [],
    };
  }

  const baselineHashes = gitBaseline?.dirtyHashes || {};
  const scopeSet = new Set(); // all touched paths including deleted & rename sources
  const activeSet = new Set(); // existing non-deleted paths to inspect for charter checks

  // 1. Working tree & untracked files
  try {
    const { stdout } = await runGit(["status", "--porcelain=v1", "-z", "-uall"], repoRoot);
    for (const e of parseGitPorcelainZ(stdout)) {
      const currentHash = hashFileSync(path.join(repoRoot, e.path));
      const unchangedBaseline =
        Object.prototype.hasOwnProperty.call(baselineHashes, e.path) &&
        baselineHashes[e.path] === currentHash &&
        !e.origPath;
      if (unchangedBaseline) continue;

      scopeSet.add(e.path);
      if (e.origPath) scopeSet.add(e.origPath);
      if (!e.deleted && fs.existsSync(path.join(repoRoot, e.path))) {
        activeSet.add(e.path);
      }
    }
  } catch (err) {
    return {
      isGitRepo: true,
      gitError: `git status failed: ${String(err?.stderr || err?.message || "").slice(0, 300)}`,
      repoRoot,
      scopePaths: [],
      activePaths: [],
    };
  }

  // 2. Catch any `git commit` performed by Codex since task creation (`baseHead..HEAD`)
  if (gitBaseline?.baseHead) {
    try {
      const { stdout: headNow } = await runGit(["rev-parse", "HEAD"], repoRoot);
      if (headNow.trim() && headNow.trim() !== gitBaseline.baseHead) {
        const { stdout } = await runGit(
          ["diff", "--name-status", "-z", gitBaseline.baseHead, "HEAD"],
          repoRoot
        );
        const toks = stdout.split("\0");
        for (let i = 0; i < toks.length; i++) {
          const st = toks[i];
          if (!st) continue;
          const p1 = toks[++i];
          if (!p1) break;
          scopeSet.add(p1);
          if (st.startsWith("R") || st.startsWith("C")) {
            const p2 = toks[++i];
            if (p2) {
              scopeSet.add(p2);
              if (fs.existsSync(path.join(repoRoot, p2))) activeSet.add(p2);
            }
          } else if (!st.startsWith("D") && fs.existsSync(path.join(repoRoot, p1))) {
            activeSet.add(p1);
          }
        }
      }
    } catch (err) {
      return {
        isGitRepo: true,
        gitError: `Fail-closed: unable to diff baseHead '${gitBaseline.baseHead}' against HEAD (${String(err?.stderr || err?.message || "").slice(0, 200)})`,
        repoRoot,
        scopePaths: [],
        activePaths: [],
      };
    }
  }

  return {
    isGitRepo: true,
    gitError: null,
    repoRoot,
    scopePaths: [...scopeSet].sort(),
    activePaths: [...activeSet].sort(),
  };
}

export function countLines(filePath) {
  try {
    if (!fs.existsSync(filePath)) return 0;
    const stat = fs.lstatSync(filePath);
    if (stat.isDirectory() || stat.isSymbolicLink()) return 0;
    const content = fs.readFileSync(filePath, "utf8");
    if (!content) return 0;
    const trimmed = content.endsWith("\n") ? content.slice(0, -1) : content;
    if (!trimmed) return 0;
    return trimmed.split("\n").length;
  } catch {
    return 0;
  }
}

function checkGoCrossModuleImports(repoRoot, relPath) {
  const m = relPath.replace(/\\/g, "/").match(/internal\/(mod_[a-zA-Z0-9_]+)\//);
  if (!m || !relPath.endsWith(".go")) return [];
  const ownMod = m[1];
  const fullPath = path.join(repoRoot, relPath);
  if (!fs.existsSync(fullPath)) return [];
  const src = fs.readFileSync(fullPath, "utf8");
  const violations = [];
  const importRe = /"([^"]*\/internal\/(mod_[a-zA-Z0-9_]+)(?:\/[^"]*)?)"/g;
  let hit;
  while ((hit = importRe.exec(src)) !== null) {
    if (hit[2] !== ownMod) {
      violations.push(`${relPath} (${ownMod}) imports sibling ${hit[2]}: ${hit[1]}`);
    }
  }
  return violations;
}

function sanitizeOutputSnippet(text, maxChars = 600) {
  const cleaned = String(text || "")
    .replace(/\x1b\[[0-9;]*m/g, "")
    .replace(/(sk-[a-zA-Z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,}|ghp_[a-zA-Z0-9]{20,})/g, "[REDACTED_KEY]")
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  return cleaned.slice(-maxChars);
}

function runCommandAsync(cmd, cwd, timeoutMs) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const child = spawn(cmd, {
      cwd,
      shell: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const outChunks = [];
    const errChunks = [];
    let outBytes = 0;
    let errBytes = 0;
    const MAX_CAPTURE = 512 * 1024;
    let timedOut = false;

    child.stdout.on("data", (d) => {
      if (outBytes < MAX_CAPTURE) {
        outChunks.push(d);
        outBytes += d.length;
      }
    });
    child.stderr.on("data", (d) => {
      if (errBytes < MAX_CAPTURE) {
        errChunks.push(d);
        errBytes += d.length;
      }
    });

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
      setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }, 2000).unref();
    }, timeoutMs);

    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({
        exitCode: -1,
        durationMs: Date.now() - t0,
        stdout: "",
        stderr: err.message,
        timedOut,
      });
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        exitCode: timedOut ? -1 : code ?? -1,
        durationMs: Date.now() - t0,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: Buffer.concat(errChunks).toString("utf8"),
        timedOut,
      });
    });
  });
}

/**
 * Runs deterministic engineering verification gates ASYNCHRONOUSLY in `cwd` and returns
 * a compact, source-code-free JSON report so the file-isolated Warden can objectively verify
 * Codex output without blocking the shared MCP event loop or reading raw source code.
 */
export async function runDeterministicGates({
  cwd,
  allowedDirs = [],
  peerAllowedDirs = [],
  selfTouchedPaths = [],
  gateCommands = [],
  enableCharterChecks = true,
  gitBaseline = null,
  commandTimeoutMs = 120_000,
}) {
  const resolvedCwd = path.resolve(cwd);
  const checks = [];
  const git = await inspectGitChanges(resolvedCwd, gitBaseline);
  const repoRoot = git.repoRoot || resolvedCwd;
  const roots = [resolvedCwd];
  if (repoRoot && repoRoot !== resolvedCwd) roots.push(repoRoot);

  // Separate concurrent sibling-task files in shared-repo multi-agent runs:
  // A file belongs to a sibling task ONLY if it is NOT in this task's `allowedDirs`,
  // was NOT touched/attempted by this task's own Codex worker (`selfTouchedPaths`),
  // AND matches another active task's `peerAllowedDirs` in the exact same `repoRoot`.
  const normSelf = new Set(
    (selfTouchedPaths || [])
      .map((p) => resolveSafePath(p, repoRoot).replace(/\\/g, "/"))
      .filter(Boolean)
  );
  const siblingTaskFiles = [];
  const changedFiles = [];
  for (const rel of git.scopePaths) {
    const abs = path.join(repoRoot, rel);
    const canonAbs = resolveSafePath(abs).replace(/\\/g, "/");
    if (
      allowedDirs.length > 0 &&
      peerAllowedDirs.length > 0 &&
      !matchesAllowedPath(abs, allowedDirs, roots, resolvedCwd) &&
      !normSelf.has(canonAbs) &&
      matchesAllowedPath(abs, peerAllowedDirs, roots, resolvedCwd)
    ) {
      siblingTaskFiles.push(rel);
      continue;
    }
    changedFiles.push(rel);
  }

  const siblingSet = new Set(siblingTaskFiles);
  const activeFiles = git.activePaths.filter((rel) => !siblingSet.has(rel));
  const activeSet = new Set(activeFiles);
  let outOfScopeFiles = [];
  const testTamperingWarnings = [];

  // Detect deleted test files or newly introduced test skip/only markers (diff `+` lines only!)
  for (const rel of changedFiles) {
    if (!TEST_FILE_RE.test(rel)) continue;
    if (!activeSet.has(rel)) {
      testTamperingWarnings.push(`Test file deleted: ${rel}`);
      continue;
    }
    try {
      let addedText = "";
      if (git.isGitRepo) {
        const baseRef = gitBaseline?.baseHead || "HEAD";
        try {
          const { stdout: diffOut } = await runGit(["diff", "--unified=0", baseRef, "--", rel], repoRoot);
          if (diffOut.trim()) {
            addedText = diffOut
              .split("\n")
              .filter((l) => l.startsWith("+") && !l.startsWith("+++"))
              .map((l) => l.slice(1))
              .join("\n");
          } else {
            // Untracked brand-new test file (no git diff against baseRef)
            const { stdout: lsOut } = await runGit(["ls-files", "--", rel], repoRoot);
            if (!lsOut.trim()) {
              addedText = fs.readFileSync(path.join(repoRoot, rel), "utf8");
            }
          }
        } catch {
          addedText = fs.readFileSync(path.join(repoRoot, rel), "utf8");
        }
      } else {
        addedText = fs.readFileSync(path.join(repoRoot, rel), "utf8");
      }
      if (addedText && TEST_SKIP_RE.test(addedText)) {
        testTamperingWarnings.push(`Newly added test skip/only marker in: ${rel}`);
      }
    } catch {
      // ignore
    }
  }

  if (enableCharterChecks || testTamperingWarnings.length > 0) {
    checks.push({
      name: "test_integrity",
      ok: testTamperingWarnings.length === 0,
      detail:
        testTamperingWarnings.length === 0
          ? "No deleted tests or newly added skip/only markers"
          : testTamperingWarnings.join("; "),
    });
  }

  // 1. Directory Scope Boundary Check (目录囚禁 — fail closed on git errors / non-git with allowedDirs)
  if (allowedDirs.length > 0) {
    if (git.gitError) {
      checks.push({
        name: "scope_boundary",
        ok: false,
        detail: `Fail-closed: ${git.gitError}`,
      });
    } else if (!git.isGitRepo) {
      checks.push({
        name: "scope_boundary",
        ok: false,
        detail: "Fail-closed: allowedDirs is configured but workspace is not a git repository.",
      });
    } else {
      const roots = [resolvedCwd];
      if (repoRoot && repoRoot !== resolvedCwd) roots.push(repoRoot);

      const symlinkEscapes = [];
      for (const rel of changedFiles) {
        const abs = path.join(repoRoot, rel);
        let isEscapingSymlink = false;
        try {
          if (fs.lstatSync(abs).isSymbolicLink()) {
            const realTarget = resolveSafePath(abs);
            if (!matchesAllowedPath(realTarget, allowedDirs, roots, resolvedCwd)) {
              symlinkEscapes.push(`${rel} -> ${realTarget}`);
              isEscapingSymlink = true;
            }
          }
        } catch {
          // deleted or unreadable
        }
        if (isEscapingSymlink) continue;
        if (!matchesAllowedPath(abs, allowedDirs, roots, resolvedCwd)) {
          outOfScopeFiles.push(rel);
        }
      }

      checks.push({
        name: "scope_boundary",
        ok: outOfScopeFiles.length === 0 && symlinkEscapes.length === 0,
        detail:
          outOfScopeFiles.length === 0 && symlinkEscapes.length === 0
            ? `All ${changedFiles.length} changed file(s) strictly inside allowedDirs`
            : [
                outOfScopeFiles.length > 0
                  ? `OUT OF SCOPE edits: ${outOfScopeFiles.join(", ")}`
                  : null,
                symlinkEscapes.length > 0
                  ? `SYMLINK ESCAPES: ${symlinkEscapes.join(", ")}`
                  : null,
              ]
                .filter(Boolean)
                .join(" | "),
      });
    }
  } else if (git.gitError) {
    checks.push({
      name: "git_inspection",
      ok: false,
      detail: git.gitError,
    });
  }

  // 2. Charter static checks (only on active non-deleted files)
  if (enableCharterChecks && activeFiles.length > 0) {
    const trashHits = activeFiles.filter((f) => TRASH_FILE_RE.test(f));
    checks.push({
      name: "charter_no_trash_filenames",
      ok: trashHits.length === 0,
      detail:
        trashHits.length === 0
          ? "No utils/helpers/common/misc/*_part2 trash filenames"
          : `Forbidden trash filenames: ${trashHits.join(", ")}`,
    });

    const lineViolations = [];
    const lineWarnings = [];
    const crossImports = [];

    for (const rel of activeFiles) {
      const full = path.join(repoRoot, rel);
      const lines = countLines(full);
      if (rel.endsWith(".go") && !rel.endsWith("_test.go")) {
        if (lines > 500) lineViolations.push(`${rel}:${lines}L(>500)`);
        else if (lines > 350) lineWarnings.push(`${rel}:${lines}L(>350)`);
      } else if (/\.(?:tsx|jsx)$/.test(rel) && !/\.test\.|\.spec\./.test(rel)) {
        if (lines > 380) lineViolations.push(`${rel}:${lines}L(>380)`);
        else if (lines > 250) lineWarnings.push(`${rel}:${lines}L(>250)`);
      }
      crossImports.push(...checkGoCrossModuleImports(repoRoot, rel));
    }

    checks.push({
      name: "charter_line_limits",
      ok: lineViolations.length === 0,
      detail:
        lineViolations.length === 0
          ? lineWarnings.length > 0
            ? `Pass (warnings: ${lineWarnings.join(", ")})`
            : "All changed files within line limits"
          : `Hard line limit exceeded: ${lineViolations.join(", ")}`,
    });

    if (activeFiles.some((f) => f.endsWith(".go"))) {
      checks.push({
        name: "charter_go_zero_cross_import",
        ok: crossImports.length === 0,
        detail:
          crossImports.length === 0
            ? "0 sibling mod_* cross-imports"
            : `Cross-module import violations: ${crossImports.join("; ")}`,
      });
    }
  }

  // 3. Parent-authored deterministic verification commands (async!)
  for (let i = 0; i < gateCommands.length; i++) {
    const cmd = String(gateCommands[i]).trim();
    if (!cmd) continue;
    const res = await runCommandAsync(cmd, resolvedCwd, commandTimeoutMs);
    const ok = res.exitCode === 0 && !res.timedOut;
    const tail = sanitizeOutputSnippet(
      res.timedOut
        ? `Timed out after ${commandTimeoutMs}ms`
        : ok
        ? res.stdout
        : `${res.stderr || ""}\n${res.stdout || ""}`,
      600
    );
    checks.push({
      name: `gate_cmd_${i + 1}`,
      command: cmd,
      ok,
      exitCode: res.exitCode,
      durationMs: res.durationMs,
      detail: ok ? `PASS (${res.durationMs}ms)` : `FAIL (exit=${res.exitCode}, ${res.durationMs}ms): ${tail}`,
    });
  }

  const failed = checks.filter((c) => !c.ok);
  const allPassed = failed.length === 0;
  const summary = allPassed
    ? `ALL ${checks.length} GATE(S) PASSED (${changedFiles.length} changed file(s))`
    : `${failed.length}/${checks.length} GATE(S) FAILED: ${failed.map((c) => c.name).join(", ")}`;

  return {
    ts: new Date().toISOString(),
    cwd: resolvedCwd,
    repoRoot,
    isGitRepo: git.isGitRepo,
    changedFiles,
    outOfScopeFiles,
    testTamperingWarnings,
    allPassed,
    summary,
    checks,
  };
}
