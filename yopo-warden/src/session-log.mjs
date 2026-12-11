/**
 * Compact Codex Turn Log & Factual Consistency Helper
 *
 * Design principle:
 * Keep logs tiny and factual so neither Codex nor Gemini suffers context bloat.
 * Judgment about whether Codex is being thorough or hand-wavy belongs to the Warden
 * (using `warden_codex_followup` to ask follow-up questions or `warden_read_session_log`
 * to spot-check on demand), NOT rigid line-count regexes.
 */

import fs from "node:fs";
import path from "node:path";
import { assertSafeId, ensureDir, getStateDir, writeFileAtomic } from "./paths.mjs";

const MAX_LOG_TURNS_PER_TASK = 25;

export function getSessionLogsDir() {
  return ensureDir(path.join(getStateDir(), "session-logs"), 0o700);
}

function getSessionLogPath(taskId) {
  assertSafeId(taskId, "taskId");
  return path.join(getSessionLogsDir(), `${taskId}.jsonl`);
}

export function appendSessionTurnLog(taskId, turnSummary) {
  const file = getSessionLogPath(taskId);
  const compact = {
    recordedAt: new Date().toISOString(),
    taskId,
    todoId: turnSummary.todoId || null,
    kind: turnSummary.type || "turn",
    attempt: turnSummary.attempt ?? null,
    profile: turnSummary.profile || null,
    threadId: turnSummary.threadId || turnSummary.archivedThreadId || null,
    turnId: turnSummary.turnId || null,
    status: turnSummary.status || null,
    durationMs: turnSummary.durationMs ?? null,
    commands: (turnSummary.commands || []).slice(-10).map((c) => ({
      command: String(c.command || "").slice(0, 160),
      exitCode: c.exitCode ?? null,
      outputSnippet: String(c.outputSnippet || "").slice(-240),
    })),
    fileChanges: (turnSummary.fileChanges || []).slice(-25).map((f) => ({
      path: f.path,
      kind: f.kind || "edit",
    })),
    reasoningLog: (turnSummary.reasoningLog || []).slice(-3).map((r) => String(r).slice(0, 300)),
    codexMessage: String(turnSummary.codexMessage || "").slice(0, 1200),
    gateSummary: turnSummary.gateSummary || null,
    gateAllPassed: turnSummary.gateAllPassed ?? null,
    reason: turnSummary.reason || undefined,
  };

  let existing = [];
  if (fs.existsSync(file)) {
    existing = fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean);
  }
  existing.push(JSON.stringify(compact));
  if (existing.length > MAX_LOG_TURNS_PER_TASK) {
    existing = existing.slice(-MAX_LOG_TURNS_PER_TASK);
  }
  writeFileAtomic(file, existing.join("\n") + "\n", 0o600);
}

export function readSessionTurnLogs(taskId, { turnId = null, limit = 3 } = {}) {
  const file = getSessionLogPath(taskId);
  if (!fs.existsSync(file)) return [];
  const lines = fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean);
  const parsed = [];
  for (const l of lines) {
    try {
      const item = JSON.parse(l);
      if (!turnId || item.turnId === turnId) parsed.push(item);
    } catch {
      // ignore
    }
  }
  return parsed.slice(-Math.max(1, Math.min(15, limit)));
}

const CLAIMS_VERIFIED_RE =
  /(?:测试通过|全部通过|单测通过|验证通过|all tests? pass|verified successfully|tests? green)/i;

const VERIFY_CMD_RE =
  /\b(?:test|pytest|jest|vitest|mocha|ava|cargo|go\s+(?:test|build|vet)|node\b|npm\b|pnpm\b|yarn\b|bun\b|python\d*\b|make\b|gradle\b|mvn\b|tsc\b|eslint\b|ruff\b|check|verify)\b/i;

/**
 * Lightweight factual hints (ONLY flags hard objective contradictions, never reply length/style!).
 */
export function auditClaimAgainstSessionLog({
  turn,
  todoAttempt = 1,
  gateReport = null,
}) {
  if (turn?.status && turn.status !== "completed") {
    return { issues: [], recommendFreshReset: false };
  }

  const issues = [];
  const msg = String(turn.finalMessage || "").trim();
  const cmds = turn.commands || [];

  // Objective contradiction: claimed tests passed while running 0 verify commands (or failing the verify command) AND gates failed/unrun
  if (CLAIMS_VERIFIED_RE.test(msg)) {
    const verifyCmds = cmds.filter((c) => VERIFY_CMD_RE.test(String(c.command || "")));
    if (cmds.length === 0 && gateReport?.allPassed !== true) {
      issues.push({
        code: "CLAIM_CONTRADICTS_SESSION_LOG",
        severity: "high",
        detail: "Codex claimed tests passed, but 0 commands ran in this turn.",
      });
    } else if (verifyCmds.length > 0) {
      const lastVerify = verifyCmds[verifyCmds.length - 1];
      if (typeof lastVerify.exitCode === "number" && lastVerify.exitCode !== 0) {
        issues.push({
          code: "CLAIM_CONTRADICTS_SESSION_LOG",
          severity: "high",
          detail: `Codex claimed tests passed, but '${lastVerify.command}' exited with ${lastVerify.exitCode}.`,
        });
      }
    }
  }

  if (gateReport?.testTamperingWarnings?.length > 0) {
    issues.push({
      code: "TEST_TAMPERING_DETECTED",
      severity: "high",
      detail: gateReport.testTamperingWarnings.join("; "),
    });
  }

  const recommendFreshReset = Boolean(
    (todoAttempt >= 4 && gateReport?.allPassed === false) ||
      (cmds.length >= 15 && gateReport?.allPassed === false) ||
      (turn.declinedApprovals?.length || 0) >= 2
  );

  if (recommendFreshReset) {
    issues.push({
      code: "CONTEXT_ROT_HINT",
      severity: "medium",
      detail: `Session has ${todoAttempt} attempts / ${cmds.length} commands; consider warden_codex_fresh_reset if Codex is looping.`,
    });
  }

  return { issues, recommendFreshReset };
}
