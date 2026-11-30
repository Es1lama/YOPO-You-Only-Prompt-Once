#!/usr/bin/env node
/**
 * Mock `codex app-server --stdio` for deterministic MCP E2E testing.
 *
 * Behavior:
 * - Attempt 1 on a thread: requests an out-of-scope fileChange approval (expects decline),
 *   writes a broken file inside workspace, and emits a Chinese "retraction essay".
 * - Attempt 2 on a thread: waits briefly so `turn/steer` can arrive, writes valid file,
 *   and completes cleanly.
 */

import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin });
let threadCounter = 0;
let turnCounter = 0;
let reqId = 1000;
const threads = new Map();
const pendingServerReqs = new Map();

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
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

  // Reply to our ServerRequest
  if (msg.id !== undefined && !msg.method && pendingServerReqs.has(msg.id)) {
    const resolve = pendingServerReqs.get(msg.id);
    pendingServerReqs.delete(msg.id);
    resolve(msg.result);
    return;
  }

  if (msg.id === undefined) return; // notification

  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { userAgent: "mock-codex/0.163.0", codexHome: process.env.CODEX_HOME || "/tmp/mock" },
    });
    return;
  }

  if (msg.method === "thread/start") {
    const threadId = `thr_${++threadCounter}`;
    threads.set(threadId, { cwd: msg.params?.cwd || process.cwd(), turns: 0, steered: [] });
    send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: threadId } } });
    return;
  }

  if (msg.method === "turn/steer") {
    const t = threads.get(msg.params?.threadId);
    if (t) t.steered.push(msg.params?.input?.[0]?.text || "");
    send({ jsonrpc: "2.0", id: msg.id, result: { turnId: msg.params?.expectedTurnId } });
    return;
  }

  if (msg.method === "turn/interrupt") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }

  if (msg.method === "turn/start") {
    const threadId = msg.params.threadId;
    const t = threads.get(threadId);
    t.turns += 1;
    const turnId = `turn_${++turnCounter}`;
    send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: turnId, status: "inProgress" } } });
    send({ jsonrpc: "2.0", method: "turn/started", params: { threadId, turn: { id: turnId } } });

    if (t.turns === 1) {
      // Simulate out-of-scope approval attempt -> should be declined by CodexProfileConnection
      const approval = await askClient("item/fileChange/requestApproval", {
        threadId,
        turnId,
        changes: [{ path: path.join(t.cwd, "mod_other/hack.js") }],
      });
      // Write failing code in mod_finance
      fs.mkdirSync(path.join(t.cwd, "mod_finance"), { recursive: true });
      fs.writeFileSync(path.join(t.cwd, "mod_finance/calc.mjs"), "export const add = (a, b) => a - b;\n");
      send({
        jsonrpc: "2.0",
        method: "item/completed",
        params: {
          threadId,
          turnId,
          item: {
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
            type: "agentMessage",
            text: `你说的对，之前我全部撤回（approval=${approval?.decision}）。`,
          },
        },
      });
      send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed" } } });
    } else {
      // Turn 2: brief delay so mid-turn steer can be exercised, then write passing code
      setTimeout(() => {
        fs.mkdirSync(path.join(t.cwd, "mod_finance"), { recursive: true });
        fs.writeFileSync(path.join(t.cwd, "mod_finance/calc.mjs"), "export const add = (a, b) => a + b;\n");
        send({
          jsonrpc: "2.0",
          method: "item/completed",
          params: {
            threadId,
            turnId,
            item: {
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
              type: "agentMessage",
              text: `Fixed calc.mjs cleanly. Steered count=${t.steered.length}.`,
            },
          },
        });
        send({
          jsonrpc: "2.0",
          method: "turn/completed",
          params: { threadId, turn: { id: turnId, status: "completed" } },
        });
      }, 250);
    }
    return;
  }

  send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `Unknown method ${msg.method}` } });
});
