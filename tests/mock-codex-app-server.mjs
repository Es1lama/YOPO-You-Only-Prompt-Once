#!/usr/bin/env node
/**
 * Realistic Mock `codex app-server --stdio` (matches Codex CLI 0.163.0 v2 protocol).
 *
 * Behavior:
 * - Turn 1: emits v2 `item/started` with fileChange paths + `item/fileChange/requestApproval`
 *   using exact v2 `{ threadId, turnId, itemId }` (no fake `changes`), writes buggy code,
 *   and returns a retraction essay.
 * - Turn 2: stays silent until `turn/steer` arrives (testing stall watchdog + steer recovery!),
 *   then writes passing code and completes cleanly.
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
const waitingSteerResolvers = new Map();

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

  if (msg.id !== undefined && !msg.method && pendingServerReqs.has(msg.id)) {
    const resolve = pendingServerReqs.get(msg.id);
    pendingServerReqs.delete(msg.id);
    resolve(msg.result);
    return;
  }

  if (msg.id === undefined) return;

  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { userAgent: "mock-codex/0.163.0", codexHome: process.env.CODEX_HOME || "/tmp/mock" },
    });
    return;
  }

  if (msg.method === "model/list") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { data: [{ id: "mock-sol", displayName: "Mock Sol", defaultReasoningEffort: "low", supportedReasoningEfforts: [{ reasoningEffort: "low" }] }] },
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
    const threadId = msg.params?.threadId;
    const t = threads.get(threadId);
    if (t) t.steered.push(msg.params?.input?.[0]?.text || "");
    send({ jsonrpc: "2.0", id: msg.id, result: { turnId: msg.params?.expectedTurnId } });
    const resume = waitingSteerResolvers.get(threadId);
    if (resume) {
      waitingSteerResolvers.delete(threadId);
      resume();
    }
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
      // Realistic Codex 0.163.0 v2 flow: item/started carries fileChange paths, requestApproval carries itemId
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
    } else {
      // Turn 2: wait for steer (proves stall snapshot does NOT deadlock subsequent steer + wait!)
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
              text: `Fixed calc.mjs cleanly. Steered count=${t.steered.length}.`,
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
    }
    return;
  }

  send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `Unknown method ${msg.method}` } });
});
