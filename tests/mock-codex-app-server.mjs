#!/usr/bin/env node
/**
 * Realistic Mock `codex app-server --stdio` (matches Codex CLI 0.163.0 v2 protocol).
 *
 * Behavior:
 * - Thread 1, Turn 1: emits v2 `item/started` with fileChange paths + `item/fileChange/requestApproval`
 *   using exact v2 `{ threadId, turnId, itemId }`, writes buggy code, and returns a retraction essay.
 * - Thread 1, Turn 2: stays silent until `turn/steer` arrives (testing stall watchdog + steer recovery!),
 *   emits reasoning + commandExecution + fileChange, writes passing code, and explains Why/What/How/Effect.
 * - Thread 2+ (after `warden_codex_fresh_reset`): verifies pitfalls & human notes arrived in prompt,
 *   runs cleanly in a fresh thread!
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
      result: {
        data: [
          {
            id: "mock-sol",
            displayName: "Mock Sol",
            defaultReasoningEffort: "low",
            supportedReasoningEfforts: [{ reasoningEffort: "low" }],
          },
        ],
      },
    });
    return;
  }

  if (msg.method === "thread/start") {
    const threadId = `thr_${++threadCounter}`;
    threads.set(threadId, { cwd: msg.params?.cwd || process.cwd(), turns: 0, steered: [] });
    send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: threadId } } });
    return;
  }

  if (msg.method === "thread/resume") {
    const threadId = msg.params?.threadId || `thr_${++threadCounter}`;
    if (!threads.has(threadId)) {
      threads.set(threadId, { cwd: msg.params?.cwd || process.cwd(), turns: 0, steered: [] });
    }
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
    const promptText = msg.params?.input?.[0]?.text || "";
    const t = threads.get(threadId);
    t.turns += 1;
    const turnId = `turn_${++turnCounter}`;
    send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: turnId, status: "inProgress" } } });
    send({ jsonrpc: "2.0", method: "turn/started", params: { threadId, turn: { id: turnId } } });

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
      // Turn 2: wait for steer, then emit reasoning + commandExecution + causal explanation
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
      // Turn 3 on thr_1: conversational follow-up question (`warden_codex_followup`) without touching files!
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
      // Fresh-reset thread (thr_2+): implements mul(a,b) cleanly and echoes pitfalls/notes confirmation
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
