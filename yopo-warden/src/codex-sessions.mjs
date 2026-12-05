import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { inspect } from "node:util";
import { assertSafeTaskCwd, resolveSafePath } from "./paths.mjs";

const LOCK_BUSY_EXIT = 75;
const WRITER_CONFLICT = /already has an active writer|writer[- ]lock|thread.*locked|EWOULDBLOCK|EAGAIN/i;
const SESSION_BLOCKS = [
  "INSTRUCTIONS",
  "user_instructions",
  "environment_context",
  "system-reminder",
  "system_instructions",
  "hook_context",
  "hook_prompt",
  "hook_instructions",
  "user_shell_command",
  "tool_output",
  "tool_result",
  "oai-mem-citation",
];

function sessionId(session) {
  return session?.id || session?.threadId || null;
}

export function normalizeSessionUpdatedAt(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number" || (typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value))) {
    const numberValue = Number(value);
    const milliseconds = numberValue < 1e12 ? numberValue * 1000 : numberValue;
    const date = new Date(milliseconds);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  const date = new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export function isThreadWriterLocked(codexHome, threadId) {
  if (!codexHome || !threadId) return false;
  const lockPath = path.join(String(codexHome), "thread-writer-locks", `${String(threadId)}.lock`);
  if (!fs.existsSync(lockPath)) return false;

  // Non-destructive probe: opens existing lock file R/W, tests non-blocking LOCK_EX, unlocks immediately.
  // Exit code 75 is reserved strictly for EWOULDBLOCK / EAGAIN contention.
  const script = [
    "import errno, fcntl, os, sys",
    "fd = -1",
    "try:",
    "    fd = os.open(sys.argv[1], os.O_RDWR)",
    "    try:",
    "        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)",
    "    except BlockingIOError:",
    "        sys.exit(75)",
    "    except OSError as e:",
    "        if e.errno in (errno.EWOULDBLOCK, errno.EAGAIN): sys.exit(75)",
    "        sys.exit(1)",
    "    else:",
    "        try: fcntl.flock(fd, fcntl.LOCK_UN)",
    "        except OSError: pass",
    "finally:",
    "    if fd >= 0: os.close(fd)",
  ].join("\n");

  try {
    const result = spawnSync("python3", ["-c", script, lockPath], {
      stdio: "ignore",
      timeout: 1500,
    });
    return result.status === LOCK_BUSY_EXIT;
  } catch {
    return false;
  }
}

export function isActiveWriterConflictError(err) {
  return WRITER_CONFLICT.test(
    [
      err?.message ?? err,
      err?.code,
      inspect(err?.data, { depth: null }),
      inspect(err?.cause),
    ].join("\n")
  );
}

function redactSessionSecrets(value) {
  return value
    .replace(/\r\n/g, "\n")
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "")
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[REDACTED_KEY]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED_TOKEN]")
    .replace(
      /\b(?:sk-[A-Za-z0-9_-]+|AIza[A-Za-z0-9_-]+|github_pat_[A-Za-z0-9_]+|gh[pousr]_[A-Za-z0-9_]+|(?:AKIA|ASIA)[A-Za-z0-9]{16})\b/g,
      "[REDACTED_KEY]"
    )
    .replace(/\beyJ[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+){1,2}\b/g, "[REDACTED_TOKEN]")
    .replace(/(\b(?:Authorization|Cookie)\s*:\s*)[^\r\n]+/gi, "$1[REDACTED]")
    .replace(
      /(\b(?:api[_-]?key|access[_-]?token|password|secret|token)["']?\s*[:=]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s,;}]+)/gi,
      "$1[REDACTED]"
    )
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[email]")
    .replace(/\/Users\/[^/\s]+/g, "/Users/[user]");
}

function sanitizeShortField(text, maxChars) {
  if (typeof text !== "string") return null;
  return text
    .replace(/\r\n/g, "\n")
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "")
    .replace(
      /\b(?:sk-[A-Za-z0-9_-]+|AIza[A-Za-z0-9_-]+|github_pat_[A-Za-z0-9_]+|gh[pousr]_[A-Za-z0-9_]+|(?:AKIA|ASIA)[A-Za-z0-9]{16})\b/g,
      "[REDACTED_KEY]"
    )
    .trim()
    .slice(0, maxChars);
}

export function cleanSessionUserOrAgentText(rawText, { maxChars = 3000 } = {}) {
  let cleaned = String(rawText ?? "");
  for (const tag of SESSION_BLOCKS) {
    const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    cleaned = cleaned.replace(new RegExp(`<${escaped}>[\\s\\S]*?<\\/${escaped}>`, "gi"), "");
  }
  cleaned = cleaned.replace(
    /#\s*Files mentioned by the user\s*:[\s\S]*?##\s*My request(?: for Codex)?\s*:/gi,
    ""
  );
  cleaned = cleaned.replace(/^\s*Yo-po review guidance[\s\S]*?(?:\r?\n\s*\r?\n|$)/i, "");
  cleaned = cleaned.replace(/```([^\n`]*)\n([\s\S]*?)```/g, (full, _fence, body) => {
    const normalizedBody = body.replace(/\r\n/g, "\n");
    const lineCount = normalizedBody.endsWith("\n")
      ? normalizedBody.slice(0, -1).split("\n").length
      : normalizedBody.split("\n").length;
    if (lineCount > 25) {
      return `[CODE_BLOCK_REDACTED: ${lineCount} lines stripped to preserve Warden file isolation]`;
    }
    return full;
  });
  cleaned = redactSessionSecrets(cleaned).replace(/[ \t]+\n/g, "\n").trim();
  const limit = Number.isFinite(Number(maxChars)) ? Math.max(0, Number(maxChars)) : 3000;
  if (cleaned.length <= limit) return cleaned;
  let end = limit;
  if (end > 0 && /[\uD800-\uDBFF]/.test(cleaned[end - 1])) end -= 1;
  return cleaned.slice(0, end).trimEnd();
}

function sessionDateMs(session) {
  const value =
    session?.updatedAt ??
    session?.updated_at ??
    session?.lastActivityAt ??
    session?.updated ??
    session?.timestamp ??
    session?.createdAt;
  const iso = normalizeSessionUpdatedAt(value);
  return iso ? Date.parse(iso) : 0;
}

function resolvedPath(value) {
  if (!value || typeof value !== "string") return "";
  try {
    return fs.realpathSync.native(path.resolve(value));
  } catch {
    return path.resolve(value);
  }
}

function newestFirst(items) {
  return [...items].sort((a, b) => sessionDateMs(b) - sessionDateMs(a));
}

export function resolveSessionTarget(sessions, selector, { cwd = null } = {}) {
  const input = (Array.isArray(sessions) ? sessions : []).filter((s) => typeof sessionId(s) === "string");
  const normalizedSelector = String(selector ?? "").trim();
  if (!normalizedSelector) {
    return { selected: null, candidates: [], matchKind: null };
  }

  const all = newestFirst(input);
  const active = all.filter((session) => !session?.archived);

  if (normalizedSelector.toLowerCase() === "latest") {
    const cwdKey = cwd ? resolvedPath(cwd) : "";
    const cwdMatches = cwdKey ? all.filter((session) => resolvedPath(session?.cwd) === cwdKey) : [];
    const candidates =
      cwdMatches.length > 0
        ? [...cwdMatches].sort(
            (a, b) =>
              Number(Boolean(a?.archived)) - Number(Boolean(b?.archived)) ||
              sessionDateMs(b) - sessionDateMs(a)
          )
        : active;
    return {
      selected: candidates[0] || null,
      candidates,
      matchKind: candidates.length > 0 ? "latest" : null,
    };
  }

  const lowerSelector = normalizedSelector.toLowerCase();
  const exact = all.filter((session) => sessionId(session).toLowerCase() === lowerSelector);
  if (exact.length > 0) {
    return { selected: exact[0], candidates: exact, matchKind: "id" };
  }

  if (normalizedSelector.length >= 6) {
    const prefix = all.filter((session) => sessionId(session).toLowerCase().startsWith(lowerSelector));
    if (prefix.length === 1) return { selected: prefix[0], candidates: prefix, matchKind: "id-prefix" };
    if (prefix.length > 1) return { selected: null, candidates: prefix, matchKind: "id-prefix" };
  }

  const matches = all.filter((session) =>
    [session?.title, session?.name, session?.preview, session?.cwd].some((value) =>
      String(value || "").toLowerCase().includes(lowerSelector)
    )
  );
  if (matches.length === 1) return { selected: matches[0], candidates: matches, matchKind: "text" };
  if (matches.length > 1) return { selected: null, candidates: matches, matchKind: "text" };

  return { selected: null, candidates: [], matchKind: null };
}

function positiveInt(value, fallback, label) {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${label} must be a positive integer`);
  return value;
}

async function requestSession(conn, method, params) {
  if (typeof conn.request !== "function") {
    throw new Error("Codex session operations require an app-server profile");
  }
  await conn.ensureConnected?.();
  return conn.request(method, params);
}

function sessionItems(result) {
  const items = Array.isArray(result) ? result : result?.sessions ?? result?.threads ?? result?.data;
  if (!Array.isArray(items)) throw new Error("Codex thread/list did not return a session list");
  return items.filter((session) => typeof sessionId(session) === "string");
}

async function listThreadsCompat(conn, { limit, cwd, query, includeArchived }, scanAll = false) {
  if (typeof conn.listThreads === "function") {
    return sessionItems(await conn.listThreads({ limit, cwd, query, includeArchived }));
  }

  const collections = await Promise.all(
    (includeArchived ? [false, true] : [false]).map(async (archived) => {
      const sessions = [];
      const cursors = new Set();
      let cursor;
      do {
        const page = await requestSession(conn, "thread/list", {
          limit: Math.min(limit, 100),
          cwd,
          searchTerm: query,
          sortKey: "updated_at",
          archived,
          cursor,
        });
        sessions.push(
          ...sessionItems(page).map((session) => ({ ...session, archived: session.archived ?? archived }))
        );
        cursor = page?.nextCursor;
        if (!cursor || cursors.has(cursor)) break;
        cursors.add(cursor);
      } while (cursor && (scanAll || sessions.length < limit));
      return sessions;
    })
  );

  const unique = new Map();
  for (const session of collections.flat()) {
    const id = sessionId(session);
    if (!unique.has(id)) unique.set(id, session);
  }
  return [...unique.values()];
}

function sessionMetadata(session) {
  const threadId = sessionId(session);
  return {
    id: threadId,
    threadId,
    title: sanitizeShortField(session.title || session.name, 240),
    cwd: typeof session.cwd === "string" ? session.cwd.trim().slice(0, 2048) : null,
    preview: cleanSessionUserOrAgentText(session.preview, { maxChars: 400 }) || null,
    updatedAt: normalizeSessionUpdatedAt(session.updatedAt) ?? session.updatedAt ?? null,
    createdAt: session.createdAt ?? null,
    archived: session.archived === true,
    ...(typeof session.writerLocked === "boolean" ? { writerLocked: session.writerLocked } : {}),
    ...(["resume", "fork"].includes(session.recommendedTakeoverMode)
      ? { recommendedTakeoverMode: session.recommendedTakeoverMode }
      : {}),
  };
}

export async function listCodexSessions(conn, { limit, cwd, query, includeArchived = false } = {}) {
  const pageSize = positiveInt(limit, 20, "limit");
  const sessions = await listThreadsCompat(conn, {
    limit: pageSize,
    cwd: cwd ? resolveSafePath(cwd, process.cwd()) : undefined,
    query,
    includeArchived,
  });
  return newestFirst(sessions).slice(0, pageSize).map(sessionMetadata);
}

export async function resolveSessionAdoption(conn, selector, cwd) {
  if (typeof selector !== "string" || !selector.trim()) {
    throw new Error("A session ID, prefix, latest, or keyword is required");
  }
  const sessions = await listThreadsCompat(
    conn,
    { limit: 100, includeArchived: selector.trim().toLowerCase() !== "latest" },
    true
  );
  const { selected, candidates, matchKind } = resolveSessionTarget(sessions, selector, { cwd });
  if (matchKind === "id-prefix" && !selected && candidates.length > 1) {
    throw new Error("Session ID prefix is ambiguous. Use the full thread ID.");
  }
  const session = selected || candidates[0] || null;
  if (!session) throw new Error("No Codex session matches the requested selector");
  return {
    adoptThreadId: sessionId(session),
    adoptThreadTitle: sanitizeShortField(session.title || session.name, 240),
    cwd: assertSafeTaskCwd(cwd ? resolveSafePath(cwd, process.cwd()) : session.cwd),
  };
}

function messageText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((part) => (part?.type === "text" || part?.type === "input_text" || part?.type === "output_text") && typeof part.text === "string")
      .map((part) => part.text)
      .join("\n");
  }
  return "";
}

export async function readCodexSessionContext(conn, { threadId, maxTurns, maxChars }) {
  const turnLimit = positiveInt(maxTurns, 5, "maxTurns");
  const charLimit = positiveInt(maxChars, 4000, "maxChars");
  const result =
    typeof conn.readThreadContext === "function"
      ? await conn.readThreadContext({ threadId, maxTurns: turnLimit, maxChars: charLimit })
      : await requestSession(conn, "thread/read", { threadId, includeTurns: true });

  const thread = result?.thread ?? result;
  const sourceTurns = Array.isArray(thread) ? thread : thread?.turns ?? result?.context?.turns;
  const sourceMessages = thread?.messages ?? result?.context?.messages;
  const context = typeof result === "string" ? result : result?.context;
  if (!Array.isArray(sourceTurns) && !Array.isArray(sourceMessages) && typeof context !== "string") {
    throw new Error("Codex thread/read did not return session context");
  }

  let remaining = charLimit;
  function collectMessages(items) {
    const messages = [];
    for (const item of [...items].reverse()) {
      const role = item.role || { userMessage: "user", agentMessage: "assistant" }[item.type];
      if (role !== "user" && role !== "assistant") continue;
      if (!remaining) break;
      const text = cleanSessionUserOrAgentText(messageText(item.text ?? item.content), {
        maxChars: remaining,
      });
      if (!text) continue;
      remaining -= text.length;
      messages.unshift({ role, text });
    }
    return messages;
  }

  const turns = [];
  for (const turn of (sourceTurns || []).slice(-turnLimit).reverse()) {
    const messages = collectMessages(turn.messages || turn.items || []);
    turns.unshift({ id: turn.id ?? turn.turnId ?? null, status: turn.status ?? null, messages });
    if (!remaining) break;
  }

  return {
    threadId,
    title: sanitizeShortField(thread?.title || thread?.name, 240),
    cwd: typeof thread?.cwd === "string" ? thread.cwd.trim().slice(0, 2048) : null,
    turns,
    messages: Array.isArray(sourceTurns)
      ? turns.flatMap((turn) => turn.messages)
      : collectMessages(sourceMessages || []),
    ...(typeof context === "string"
      ? { context: cleanSessionUserOrAgentText(context, { maxChars: remaining }) }
      : {}),
  };
}

export async function forkCodexSession(
  conn,
  { threadId, cwd, model, sandbox, allowedDirs, developerInstructions, newTitle }
) {
  if (typeof conn.forkThread === "function") {
    return conn.forkThread({
      threadId,
      cwd,
      model,
      sandbox,
      allowedDirs,
      developerInstructions,
      newTitle,
    });
  }
  const result = await requestSession(conn, "thread/fork", {
    threadId,
    cwd: assertSafeTaskCwd(cwd),
    model: model || conn.profile?.model || undefined,
    sandbox,
    approvalPolicy: "never",
    developerInstructions,
    newTitle,
  });
  const forkId = sessionId(result?.thread ?? result);
  if (!forkId || forkId === threadId) {
    throw new Error("Codex thread/fork did not return a new thread ID");
  }
  conn.threadMeta?.set(forkId, { cwd, sandbox, allowedDirs, developerInstructions });
  if (newTitle && result?.thread?.name !== newTitle && result?.thread?.title !== newTitle) {
    await conn.request("thread/name/set", { threadId: forkId, name: newTitle }).catch(() => {});
  }
  return { threadId: forkId };
}

export async function unsubscribeCodexSession(conn, threadId) {
  if (typeof conn.unsubscribeThread === "function") {
    await conn.unsubscribeThread({ threadId });
  } else {
    await requestSession(conn, "thread/unsubscribe", { threadId });
  }
  conn.threadMeta?.delete(threadId);
  conn.activeTurnByThread?.delete(threadId);
}
