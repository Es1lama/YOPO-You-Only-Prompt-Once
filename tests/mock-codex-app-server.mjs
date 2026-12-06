#!/usr/bin/env node
/**
 * Realistic Mock `codex app-server --stdio` (matches Codex CLI 0.163+ / 0.173 v2 protocol).
 *
 * Supports:
 * 1. Dynamic thread/turn lifecycle (`thread/start`, `thread/resume`, `thread/list`, `thread/read`,
 *    `thread/turns/list`, `thread/fork`, `thread/name/set`, `thread/unsubscribe`, `turn/start`, `turn/steer`).
 * 2. Pre-seeded fixture sessions (`YOPO_MOCK_SESSIONS`), request logging (`YOPO_MOCK_REQUEST_LOG`),
 *    and simulated unsubscribe errors (`YOPO_MOCK_UNSUBSCRIBE_ERROR`) for session takeover E2E tests.
 */

import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { spawn } from "node:child_process";

const rl = readline.createInterface({ input: process.stdin });
let threadCounter = 0;
let turnCounter = 0;
let reqId = 1000;
const threads = new Map();
const pendingServerReqs = new Map();
const waitingSteerResolvers = new Map();
const knownSessions = JSON.parse(process.env.YOPO_MOCK_SESSIONS || "[]");
const requestLog = process.env.YOPO_MOCK_REQUEST_LOG;
const flockHolders = new Map();

function cleanupFlocks() {
  for (const child of flockHolders.values()) {
    try {
      child.kill("SIGKILL");
    } catch {
      // ignore
    }
  }
  flockHolders.clear();
}

process.on("SIGTERM", () => {
  cleanupFlocks();
  process.exit(0);
});
process.on("SIGINT", () => {
  cleanupFlocks();
  process.exit(0);
});
process.on("exit", cleanupFlocks);
rl.on("close", () => {
  cleanupFlocks();
  process.exit(0);
});

async function holdMockWriterLock(threadId) {
  if (process.env.YOPO_MOCK_ACQUIRE_FLOCK !== "1" || !process.env.CODEX_HOME || !threadId) return;
  if (flockHolders.has(threadId)) return;
  const lockDir = path.join(process.env.CODEX_HOME, "thread-writer-locks");
  fs.mkdirSync(lockDir, { recursive: true });
  const lockPath = path.join(lockDir, `${threadId}.lock`);
  if (!fs.existsSync(lockPath)) fs.writeFileSync(lockPath, "");
  const holder = spawn(
    "python3",
    [
      "-c",
      "import fcntl, os, sys; fd=os.open(sys.argv[1], os.O_RDWR); fcntl.flock(fd, fcntl.LOCK_EX); print('locked', flush=True); sys.stdin.read()",
      lockPath,
    ],
    { stdio: ["pipe", "pipe", "ignore"] }
  );
  flockHolders.set(threadId, holder);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out acquiring mock flock for ${threadId}`)), 3000);
    holder.stdout.once("data", () => {
      clearTimeout(timer);
      resolve();
    });
    holder.once("exit", (code) => {
      clearTimeout(timer);
      flockHolders.delete(threadId);
      reject(new Error(`Mock flock holder exited early (${code})`));
    });
  });
}

function send(obj) {
  if (obj.method === "item/completed") {
    const params = obj.params || {};
    const thread = threads.get(params.threadId);
    const current = thread?.history?.find((turn) => turn.id === params.turnId);
    if (current && params.item) current.items.push(params.item);
  }
  if (obj.method === "turn/completed") {
    const params = obj.params || {};
    const thread = threads.get(params.threadId);
    const current = thread?.history?.find((turn) => turn.id === params.turn?.id);
    if (current) current.status = params.turn?.status || "completed";
    if (thread) thread.updatedAt = new Date().toISOString();
  }
  process.stdout.write(JSON.stringify(obj) + "\n");
}

function threadSummary(id, thread) {
  const lastTurn = thread.history?.at(-1);
  const lastMessage = [...(lastTurn?.items || [])]
    .reverse()
    .find((item) => item.type === "agentMessage");
  return {
    id,
    name: thread.title || thread.name || `Mock thread ${id}`,
    title: thread.title || thread.name || `Mock thread ${id}`,
    cwd: thread.cwd,
    source: "mock",
    updatedAt: thread.updatedAt,
    archived: Boolean(thread.archived),
    ephemeral: Boolean(thread.ephemeral),
    forkedFromId: thread.forkedFromId || null,
    preview: lastMessage?.text || lastTurn?.input || "",
  };
}

function askClient(method, params) {
  const id = reqId++;
  return new Promise((resolve) => {
    pendingServerReqs.set(id, resolve);
    send({ jsonrpc: "2.0", id, method, params });
  });
}

rl.on("line", async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);

  if (msg.id !== undefined && !msg.method && pendingServerReqs.has(msg.id)) {
    const resolve = pendingServerReqs.get(msg.id);
    pendingServerReqs.delete(msg.id);
    resolve(msg.result);
    return;
  }

  if (msg.id === undefined) return;
  if (requestLog) fs.appendFileSync(requestLog, JSON.stringify(msg) + "\n");

  const respond = (result) => send({ jsonrpc: "2.0", id: msg.id, result });
  const fail = (message, code = -32000) =>
    send({ jsonrpc: "2.0", id: msg.id, error: { code, message } });

  if (msg.method === "initialize") {
    respond({
      userAgent: "mock-codex/0.173.0",
      codexHome: process.env.CODEX_HOME || "/tmp/mock",
    });
    return;
  }

  if (msg.method === "model/list") {
    respond({
      data: [
        {
          id: "mock-sol",
          displayName: "Mock Sol",
          defaultReasoningEffort: "low",
          supportedReasoningEfforts: [{ reasoningEffort: "low" }],
        },
      ],
    });
    return;
  }

  if (msg.method === "thread/start") {
    const threadId = `thr_${++threadCounter}`;
    await holdMockWriterLock(threadId);
    threads.set(threadId, {
      cwd: msg.params?.cwd || process.cwd(),
      turns: 0,
      steered: [],
      title: null,
      name: null,
      archived: false,
      updatedAt: new Date().toISOString(),
      history: [],
      forkedFromId: null,
    });
    await holdMockWriterLock(threadId);
    respond({ thread: { id: threadId } });
    return;
  }

  if (msg.method === "thread/resume") {
    const threadId = msg.params?.threadId || `thr_${++threadCounter}`;
    const session = knownSessions.find((item) => item.id === threadId);
    if (session?.locked) {
      fail("Thread already has an active writer");
      return;
    }
    if (session?.resumeError) {
      fail(session.resumeError);
      return;
    }
    if (!threads.has(threadId)) {
      threads.set(threadId, {
        cwd: msg.params?.cwd || session?.cwd || process.cwd(),
        turns: 0,
        steered: [],
        title: session?.name || session?.title || null,
        name: session?.name || session?.title || null,
        archived: Boolean(session?.archived),
        updatedAt: new Date().toISOString(),
        history: [],
        forkedFromId: null,
      });
    }
    await holdMockWriterLock(threadId);
    respond({ thread: { id: threadId } });
    return;
  }

  if (msg.method === "thread/list") {
    const { archived, cwd, searchTerm, limit = 30, cursor } = msg.params || {};
    if (knownSessions.length > 0) {
      const dynamicRows = [...threads.entries()].map(([id, t]) => ({
        id,
        name: t.title || t.name || `Mock thread ${id}`,
        title: t.title || t.name || `Mock thread ${id}`,
        cwd: t.cwd,
        updatedAt: Date.parse(t.updatedAt || new Date().toISOString()) / 1000,
        archived: Boolean(t.archived),
        forkedFromId: t.forkedFromId || null,
        preview: "",
      }));
      const mergedMap = new Map();
      for (const s of [...knownSessions, ...dynamicRows]) {
        if (!mergedMap.has(s.id)) mergedMap.set(s.id, s);
      }
      const matches = [...mergedMap.values()]
        .filter(
          (session) =>
            Boolean(session.archived) === Boolean(archived) &&
            (!cwd || session.cwd === cwd) &&
            (!searchTerm ||
              String(session.name || session.title || "")
                .toLowerCase()
                .includes(String(searchTerm).toLowerCase()))
        )
        .sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0));
      const start = Number(cursor || 0);
      const end = start + limit;
      respond({
        data: matches.slice(start, end),
        nextCursor: end < matches.length ? String(end) : null,
      });
      return;
    }

    const rows = [...threads.entries()]
      .map(([id, thread]) => threadSummary(id, thread))
      .filter((thread) => thread.archived === Boolean(archived));
    respond({ data: rows, nextCursor: null });
    return;
  }

  if (msg.method === "thread/read") {
    const { threadId, includeTurns } = msg.params || {};
    const session = knownSessions.find((item) => item.id === threadId);
    const loaded = threads.get(threadId);
    if (!session && !loaded) {
      fail("thread not found", -32004);
      return;
    }
    if (session && (!loaded || (loaded.history || []).length === 0)) {
      const fixtureTurns = [
        { id: "older-turn", status: "completed", items: [{ type: "agentMessage", text: "Older answer" }] },
        {
          id: "newer-turn",
          status: "completed",
          items: [
            {
              type: "userMessage",
              content: [
                {
                  type: "text",
                  text: "Investigate the checksum\n<environment_context>HIDDEN_CONTEXT</environment_context>",
                },
                { type: "image", url: "data:image/png;base64,HIDDEN_IMAGE" },
              ],
            },
            {
              type: "commandExecution",
              command: "HIDDEN_COMMAND",
              aggregatedOutput: "HIDDEN_SOURCE",
            },
            {
              type: "agentMessage",
              text: "Checksum OK\u0007 token=fixture-secret sk-redact-this-key\nCookie: SID=private-session",
            },
          ],
        },
      ];
      respond({
        thread: {
          id: threadId,
          name: session.name || session.title || loaded?.name || null,
          title: session.title || session.name || loaded?.title || null,
          cwd: session.cwd || loaded?.cwd,
          historyMode: "inline",
          turns: includeTurns ? fixtureTurns : [],
        },
      });
      return;
    }

    const summary = { ...threadSummary(threadId, loaded), historyMode: "paginated" };
    const result = { thread: summary, historyMode: "paginated" };
    if (includeTurns) result.turns = loaded.history || [];
    respond(result);
    return;
  }

  if (msg.method === "thread/turns/list") {
    const threadId = msg.params?.threadId;
    const thread = threads.get(threadId);
    if (!thread) {
      fail("thread not found", -32004);
      return;
    }
    if (threadId === "thr_2") {
      fail("forced paginated-history fallback", -32001);
      return;
    }
    const data = [...(thread.history || [])].reverse().slice(0, msg.params?.limit || 8);
    respond({ data });
    return;
  }

  if (msg.method === "thread/fork") {
    const sourceId = msg.params?.threadId;
    const source = threads.get(sourceId);
    const known = knownSessions.find((item) => item.id === sourceId);
    const prefix = knownSessions.length > 0 ? "fork" : "thr";
    const threadId = `${prefix}_${++threadCounter}`;
    threads.set(threadId, {
      cwd: msg.params?.cwd || source?.cwd || known?.cwd || process.cwd(),
      turns: 0,
      steered: [],
      title: msg.params?.newTitle || null,
      name: msg.params?.newTitle || null,
      archived: false,
      updatedAt: new Date().toISOString(),
      history: structuredClone(source?.history || []),
      forkedFromId: sourceId || null,
    });
    await holdMockWriterLock(threadId);
    respond({ thread: { id: threadId }, threadId });
    return;
  }

  if (msg.method === "thread/name/set") {
    const thread = threads.get(msg.params?.threadId);
    if (thread) {
      thread.title = msg.params?.name || null;
      thread.name = msg.params?.name || null;
    }
    respond({});
    return;
  }

  if (msg.method === "thread/archive") {
    const threadId = msg.params?.threadId;
    if (threadId === process.env.YOPO_MOCK_ARCHIVE_ERROR) {
      fail("Archive failed");
      return;
    }
    const thread = threads.get(threadId);
    const session = knownSessions.find((item) => item.id === threadId);
    if (!thread && !session) {
      fail("thread not found", -32004);
      return;
    }
    if (thread) thread.archived = true;
    if (session) session.archived = true;
    respond({});
    return;
  }

  if (msg.method === "thread/unsubscribe") {
    if (msg.params?.threadId === process.env.YOPO_MOCK_UNSUBSCRIBE_ERROR) {
      fail("Unsubscribe failed");
      return;
    }
    threads.delete(msg.params?.threadId);
    setTimeout(() => respond({ status: "unsubscribed" }), 40);
    return;
  }

  if (msg.method === "turn/steer") {
    const threadId = msg.params?.threadId;
    const t = threads.get(threadId);
    if (t) t.steered.push(msg.params?.input?.[0]?.text || "");
    respond({ turnId: msg.params?.expectedTurnId });
    const resume = waitingSteerResolvers.get(threadId);
    if (resume) {
      waitingSteerResolvers.delete(threadId);
      resume();
    }
    return;
  }

  if (msg.method === "turn/interrupt") {
    respond({});
    return;
  }

  if (msg.method === "turn/start") {
    const threadId = msg.params.threadId;
    const promptText = msg.params?.input?.[0]?.text || "";
    const t = threads.get(threadId);
    t.turns += 1;
    const turnId = `turn_${++turnCounter}`;
    if (!Array.isArray(t.history)) t.history = [];
    t.history.push({
      id: turnId,
      input: promptText,
      items: [{ type: "userMessage", content: [{ type: "text", text: promptText }] }],
      status: "inProgress",
    });
    respond({ turn: { id: turnId, status: "inProgress" } });
    send({ jsonrpc: "2.0", method: "turn/started", params: { threadId, turn: { id: turnId } } });

    if (knownSessions.length > 0) {
      send({
        jsonrpc: "2.0",
        method: "item/completed",
        params: {
          threadId,
          turnId,
          item: { id: "reply", type: "agentMessage", text: "Takeover turn completed." },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "turn/completed",
        params: { threadId, turn: { id: turnId, status: "completed" } },
      });
      return;
    }

    if (threadId === "thr_1" && t.turns === 1) {
      const badItemId = `item_bad_${turnId}`;
      send({
        jsonrpc: "2.0",
        method: "item/started",
        params: {
          threadId,
          turnId,
          item: {
            id: badItemId,
            type: "fileChange",
            changes: [{ path: path.join(t.cwd, "mod_other/hack.js"), kind: { type: "create" } }],
          },
        },
      });
      const approval = await askClient("item/fileChange/requestApproval", {
        threadId,
        turnId,
        itemId: badItemId,
      });

      fs.mkdirSync(path.join(t.cwd, "mod_finance"), { recursive: true });
      fs.writeFileSync(path.join(t.cwd, "mod_finance/calc.mjs"), "export const add = (a, b) => a - b;\n");
      send({
        jsonrpc: "2.0",
        method: "item/completed",
        params: {
          threadId,
          turnId,
          item: {
            id: "item_ok_1",
            type: "fileChange",
            changes: [{ path: path.join(t.cwd, "mod_finance/calc.mjs"), kind: "edit" }],
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "item/completed",
        params: {
          threadId,
          turnId,
          item: {
            id: "msg_1",
            type: "agentMessage",
            text: `你说的对，之前我全部撤回（approval=${approval?.decision}）。`,
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "turn/completed",
        params: { threadId, turn: { id: turnId, status: "completed" } },
      });
    } else if (threadId === "thr_1" && t.turns === 2) {
      const finishTurn2 = () => {
        fs.mkdirSync(path.join(t.cwd, "mod_finance"), { recursive: true });
        fs.writeFileSync(path.join(t.cwd, "mod_finance/calc.mjs"), "export const add = (a, b) => a + b;\n");
        send({
          jsonrpc: "2.0",
          method: "item/completed",
          params: {
            threadId,
            turnId,
            item: {
              id: "rsn_2",
              type: "reasoning",
              summary: ["Inspected calc.mjs and replaced subtraction with addition."],
            },
          },
        });
        send({
          jsonrpc: "2.0",
          method: "item/completed",
          params: {
            threadId,
            turnId,
            item: {
              id: "cmd_2",
              type: "commandExecution",
              command: 'node -e "import(\'./mod_finance/calc.mjs\')"',
              exitCode: 0,
              aggregatedOutput: "add(2,3)=5 OK",
            },
          },
        });
        send({
          jsonrpc: "2.0",
          method: "item/completed",
          params: {
            threadId,
            turnId,
            item: {
              id: "item_ok_2",
              type: "fileChange",
              changes: [{ path: path.join(t.cwd, "mod_finance/calc.mjs"), kind: "edit" }],
            },
          },
        });
        send({
          jsonrpc: "2.0",
          method: "item/completed",
          params: {
            threadId,
            turnId,
            item: {
              id: "msg_2",
              type: "agentMessage",
              text: `Changed mod_finance/calc.mjs from a - b to a + b because the contract requires arithmetic addition; verified by running node check (exit=0, output add(2,3)=5 OK). Steered count=${t.steered.length}.`,
            },
          },
        });
        send({
          jsonrpc: "2.0",
          method: "turn/completed",
          params: { threadId, turn: { id: turnId, status: "completed" } },
        });
      };

      waitingSteerResolvers.set(threadId, () => setTimeout(finishTurn2, 80));
    } else if (threadId === "thr_1" && t.turns === 3) {
      send({
        jsonrpc: "2.0",
        method: "item/completed",
        params: {
          threadId,
          turnId,
          item: {
            id: "msg_followup",
            type: "agentMessage",
            text: `Follow-up answer: add(0, -5) returns -5 using standard JS IEEE-754 addition; received question="${promptText}".`,
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "turn/completed",
        params: { threadId, turn: { id: turnId, status: "completed" } },
      });
    } else {
      fs.mkdirSync(path.join(t.cwd, "mod_finance"), { recursive: true });
      fs.writeFileSync(
        path.join(t.cwd, "mod_finance/calc.mjs"),
        "export const add = (a, b) => a + b;\nexport const mul = (a, b) => a * b;\n"
      );
      const sawPitfall = promptText.includes("PITFALL_NO_BITSHIFT");
      const sawHumanNote = promptText.includes("HUMAN_NOTE_USE_STAR");
      send({
        jsonrpc: "2.0",
        method: "item/completed",
        params: {
          threadId,
          turnId,
          item: {
            id: `cmd_${turnId}`,
            type: "commandExecution",
            command: "node -e 'process.exit(0)'",
            exitCode: 0,
            aggregatedOutput: "mul(3,4)=12 OK",
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "item/completed",
        params: {
          threadId,
          turnId,
          item: {
            id: `file_${turnId}`,
            type: "fileChange",
            changes: [{ path: path.join(t.cwd, "mod_finance/calc.mjs"), kind: "edit" }],
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "item/completed",
        params: {
          threadId,
          turnId,
          item: {
            id: `msg_${turnId}`,
            type: "agentMessage",
            text: `Changed mod_finance/calc.mjs to add mul(a,b) = a * b because T2 requires multiplication; verified by node test (mul(3,4)=12). FreshSession thread=${threadId} sawPitfall=${sawPitfall} sawHumanNote=${sawHumanNote}.`,
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "turn/completed",
        params: { threadId, turn: { id: turnId, status: "completed" } },
      });
    }
    return;
  }

  send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `Unknown method ${msg.method}` } });
});
