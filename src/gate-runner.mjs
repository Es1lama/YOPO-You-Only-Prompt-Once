import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { matchesAllowedPath } from "./paths.mjs";

const TRASH_FILE_RE =
  /(?:^|\/)(?:utils|helpers|common|misc|shared_helpers)\.(?:go|ts|tsx|js|jsx|mjs)$|(?:_part\d+|_ext)\.(?:go|ts|tsx|js|jsx|mjs)$/i;

function getGitChangedFiles(cwd) {
  try {
    const out = execFileSync("git", ["status", "--porcelain", "-uall"], {
      cwd,
      encoding: "utf8",
      timeout: 10_000,
    });
    const files = [];
    for (const line of out.split("\n")) {
      if (!line.trim()) continue;
      let filePart = line.slice(3).trim();
      if (filePart.includes(" -> ")) {
        filePart = filePart.split(" -> ").pop().trim();
      }
      filePart = filePart.replace(/^"|"$/g, "");
      if (filePart) files.push(filePart);
    }
    return { isGitRepo: true, files: [...new Set(files)] };
  } catch {
    return { isGitRepo: false, files: [] };
  }
}

function countLines(filePath) {
  try {
    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) return 0;
    const content = fs.readFileSync(filePath, "utf8");
    if (!content) return 0;
    return content.split("\n").length;
  } catch {
    return 0;
  }
}

function checkGoCrossModuleImports(cwd, relPath) {
  const m = relPath.replace(/\\/g, "/").match(/internal\/(mod_[a-zA-Z0-9_]+)\//);
  if (!m || !relPath.endsWith(".go")) return [];
  const ownMod = m[1];
  const fullPath = path.join(cwd, relPath);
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
    .replace(/(sk-[a-zA-Z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,})/g, "[REDACTED_KEY]")
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  return cleaned.slice(-maxChars);
}

/**
 * Runs deterministic engineering verification gates in `cwd` and returns a compact,
 * source-code-free JSON report so the file-isolated Warden can objectively verify work
 * without ever reading source code.
 */
export function runDeterministicGates({
  cwd,
  allowedDirs = [],
  gateCommands = [],
  enableCharterChecks = true,
  commandTimeoutMs = 120_000,
}) {
  const resolvedCwd = path.resolve(cwd);
  const checks = [];
  const git = getGitChangedFiles(resolvedCwd);
  const changedFiles = git.files;
  let outOfScopeFiles = [];

  // 1. Directory Scope Boundary Check (目录囚禁)
  if (allowedDirs.length > 0) {
    if (!git.isGitRepo) {
      checks.push({
        name: "scope_boundary",
        ok: true,
        detail: "Skipped (workspace is not a git repository)",
      });
    } else {
      outOfScopeFiles = changedFiles.filter(
        (rel) => !matchesAllowedPath(path.join(resolvedCwd, rel), allowedDirs, [resolvedCwd])
      );
      checks.push({
        name: "scope_boundary",
        ok: outOfScopeFiles.length === 0,
        detail:
          outOfScopeFiles.length === 0
            ? `All ${changedFiles.length} changed file(s) strictly inside allowedDirs`
            : `OUT OF SCOPE edits detected: ${outOfScopeFiles.join(", ")}`,
      });
    }
  }

  // 2. Charter static checks (anti-bloat line limits, anti-trash filenames, Go mod_* zero cross-import)
  if (enableCharterChecks && changedFiles.length > 0) {
    const trashHits = changedFiles.filter((f) => TRASH_FILE_RE.test(f));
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

    for (const rel of changedFiles) {
      const full = path.join(resolvedCwd, rel);
      const lines = countLines(full);
      if (rel.endsWith(".go") && !rel.endsWith("_test.go")) {
        if (lines > 500) lineViolations.push(`${rel}:${lines}L(>500)`);
        else if (lines > 350) lineWarnings.push(`${rel}:${lines}L(>350)`);
      } else if (/\.(?:tsx|jsx)$/.test(rel) && !/\.test\.|\.spec\./.test(rel)) {
        if (lines > 380) lineViolations.push(`${rel}:${lines}L(>380)`);
        else if (lines > 250) lineWarnings.push(`${rel}:${lines}L(>250)`);
      }
      crossImports.push(...checkGoCrossModuleImports(resolvedCwd, rel));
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

    if (changedFiles.some((f) => f.endsWith(".go"))) {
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

  // 3. Custom deterministic verification commands (unit tests, linters, builds)
  for (let i = 0; i < gateCommands.length; i++) {
    const cmd = String(gateCommands[i]).trim();
    if (!cmd) continue;
    const t0 = Date.now();
    const res = spawnSync(cmd, {
      cwd: resolvedCwd,
      shell: true,
      encoding: "utf8",
      timeout: commandTimeoutMs,
      maxBuffer: 4 * 1024 * 1024,
    });
    const durationMs = Date.now() - t0;
    const ok = res.status === 0 && !res.error;
    const tail = sanitizeOutputSnippet(
      ok ? res.stdout : `${res.stderr || ""}\n${res.stdout || ""}\n${res.error?.message || ""}`,
      600
    );
    checks.push({
      name: `gate_cmd_${i + 1}`,
      command: cmd,
      ok,
      exitCode: res.status ?? -1,
      durationMs,
      detail: ok ? `PASS (${durationMs}ms)` : `FAIL (exit=${res.status ?? -1}, ${durationMs}ms): ${tail}`,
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
    isGitRepo: git.isGitRepo,
    changedFiles,
    outOfScopeFiles,
    allPassed,
    summary,
    checks,
  };
}
