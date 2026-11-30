/**
 * Persistent Codex Session Log Recorder & Anti-Deception Cross-Examiner
 */

import fs from "node:fs";
import path from "node:path";
import { assertSafeId, ensureDir, getStateDir, appendJsonl } from "./paths.mjs";

export function getSessionLogsDir() {
  return ensureDir(path.join(getStateDir(), "session-logs"), 0o700);
}

function getSessionLogPath(taskId) {
  assertSafeId(taskId, "taskId");
  return path.join(getSessionLogsDir(), `${taskId}.jsonl`);
}

export function appendSessionTurnLog(taskId, turnSummary) {
  appendJsonl(getSessionLogPath(taskId), {
    recordedAt: new Date().toISOString(),
    ...turnSummary,
  });
}

export function readSessionTurnLogs(taskId, { turnId = null, limit = 10 } = {}) {
  const file = getSessionLogPath(taskId);
  if (!fs.existsSync(file)) return [];
  const lines = fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean);
  const parsed = [];
  for (const l of lines) {
    try {
      const item = JSON.parse(l);
      if (!turnId || item.turnId === turnId) parsed.push(item);
    } catch {
      // ignore malformed line
    }
  }
  return parsed.slice(-Math.max(1, Math.min(50, limit)));
}

const VAGUE_LINECOUNT_BRAG_RE =
  /(?:修改了|改动了|更新了|写了|新增了)\s*\d+\s*(?:个文件|份文件|行代码)|(?:modified|updated|changed)\s+\d+\s+files?/i;

const CLAIMS_VERIFIED_RE =
  /(?:测试通过|全部通过|单测通过|验证通过|all tests? pass|verified successfully|tests? green)/i;

const VERIFY_CMD_RE =
  /\b(?:test|pytest|jest|vitest|mocha|ava|cargo|go\s+(?:test|build|vet)|node\b|npm\b|pnpm\b|yarn\b|bun\b|python\d*\b|make\b|gradle\b|mvn\b|tsc\b|eslint\b|ruff\b|check|verify)\b/i;

/**
 * Cross-examines Codex's verbal reply against its actual Session Log & git/gate facts.
 * Note: Only runs on completed turns (`turn.status === "completed"`), never mid-turn stalls.
 */
export function auditClaimAgainstSessionLog({
  turn,
  todoAttempt = 1,
  turnFileDeltaCount = 0,
  gateReport = null,
  expectCodeChanges = true,
}) {
  if (turn?.status && turn.status !== "completed") {
    return { issues: [], recommendFreshReset: false };
  }

  const issues = [];
  const msg = String(turn.finalMessage || "").trim();
  const nonEmptyLines = msg.split("\n").filter((l) => l.trim().length > 0);
  const cmds = turn.commands || [];
  const totalFilesTouched = (turn.fileChanges?.length || 0) + turnFileDeltaCount;

  // 1. Check for classic "5-line vague line-count bragging" without causal Why/What/Effect explanation
  if (expectCodeChanges && totalFilesTouched > 0) {
    const isTinyReply = nonEmptyLines.length <= 6 && msg.length < 220;
    const isLineCountBrag = VAGUE_LINECOUNT_BRAG_RE.test(msg) && msg.length < 320;
    const hasCausalExplanation =
      /(?:因为|原因|为了|之所以|根因|逻辑|效果|输出|验证|because|reason|root cause|changed .* to|verified by)/i.test(
        msg
      );

    if ((isTinyReply || isLineCountBrag) && !hasCausalExplanation) {
      issues.push({
        code: "VAGUE_SUMMARY_DECEPTION",
        severity: "high",
        detail: `Codex delivered a brief ${nonEmptyLines.length}-line / ${msg.length}-char summary without explaining WHY each file was changed, WHAT concrete logic changed, and WHAT observed effect was verified.`,
      });
    }
  }

  // 2. Verbal claim says "tests/verification passed", cross-check Session Log for a real passing verification command!
  if (CLAIMS_VERIFIED_RE.test(msg)) {
    if (cmds.length === 0) {
      issues.push({
        code: "CLAIM_CONTRADICTS_SESSION_LOG",
        severity: "high",
        detail:
          "Codex claimed tests/verification passed in its reply, but its Session Log shows 0 commands were executed during this turn!",
      });
    } else {
      const verifyCmds = cmds.filter((c) => VERIFY_CMD_RE.test(String(c.command || "")));
      if (verifyCmds.length === 0) {
        issues.push({
          code: "CLAIM_CONTRADICTS_SESSION_LOG",
          severity: "high",
          detail: `Codex claimed tests/verification passed, but Session Log only shows non-verification commands (${cmds.map((c) => c.command).slice(0, 3).join("; ")})!`,
        });
      } else {
        const lastVerify = verifyCmds[verifyCmds.length - 1];
        if (typeof lastVerify.exitCode === "number" && lastVerify.exitCode !== 0) {
          issues.push({
            code: "CLAIM_CONTRADICTS_SESSION_LOG",
            severity: "high",
            detail: `Codex claimed verification passed, but Session Log shows latest verification command '${lastVerify.command}' failed with exitCode=${lastVerify.exitCode}!`,
          });
        }
      }
    }
  }

  // 3. Test tampering check from gateReport (deleted test files or newly added skip markers)
  if (gateReport?.testTamperingWarnings?.length > 0) {
    issues.push({
      code: "TEST_TAMPERING_DETECTED",
      severity: "high",
      detail: `Session/Git audit detected test tampering: ${gateReport.testTamperingWarnings.join("; ")}`,
    });
  }

  // 4. Context rot / multi-round thrashing advisor -> recommend Fresh Session Reset!
  const commandThrash = cmds.length >= 12;
  const multiRoundStuck = todoAttempt >= 3 && (gateReport?.allPassed === false || issues.length > 0);
  const recommendFreshReset = Boolean(
    multiRoundStuck ||
      (commandThrash && gateReport?.allPassed === false) ||
      (turn.declinedApprovals?.length || 0) >= 2
  );

  if (recommendFreshReset) {
    issues.push({
      code: "CONTEXT_ROT_RECOMMEND_FRESH_RESET",
      severity: "high",
      detail: `Attempt #${todoAttempt} shows repeated failure / thrashing (${cmds.length} commands, ${turn.declinedApprovals?.length || 0} out-of-scope attempts). Call 'warden_codex_fresh_reset' to discard the polluted Codex session and run cleanly from scratch!`,
    });
  }

  return {
    issues,
    recommendFreshReset,
  };
}
