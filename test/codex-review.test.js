import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import test from 'node:test';
import { runCodexReview } from '../src/codex-review.js';

const request = {
  model: 'gpt-6-astra', effort: 'max', instructions: 'Return a JSON object with your verdict.',
  payload: { evidence: 'Confidential review input 证据' }
};
const start = [
  { type: 'thread.started', thread_id: 'fixture-thread' },
  { type: 'turn.started' }
];
const message = text => ({ type: 'item.completed', item: { type: 'agent_message', id: 'item_1', text } });
const done = { type: 'turn.completed', usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1, reasoning_output_tokens: 0 } };
const pass = message('{"verdict":"pass"}');
const redPng = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAAXNSR0IArs4c6QAAAARnQU1BAACxjwv8YQUAAAAJcEhZcwAADsMAAA7DAcdvqGQAAAARSURBVBhXY/jPwPAfhBlgDABHygf5POQJCgAAAABJRU5ErkJggg==';
const bluePng = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAAXNSR0IArs4c6QAAAARnQU1BAACxjwv8YQUAAAAJcEhZcwAADsMAAA7DAcdvqGQAAAAQSURBVBhXY2Bg+P8fgqEMAD/SB/nX2+9yAAAAAElFTkSuQmCC';

function fixture(code, options = {}) {
  const childScript = `
    let input = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', chunk => input += chunk);
    process.stdin.on('end', () => {
      const emit = value => process.stdout.write(JSON.stringify(value) + '\\n');
      ${code}
    });
  `;
  return { launch: [process.execPath, ['-e', childScript, '--']], ...options };
}

function emitRows(rows) {
  return `for (const row of ${JSON.stringify(rows)}) emit(row);`;
}

test('the isolated Codex process reads the payload on stdin and yields a JSON object', async () => {
  const env = { ...process.env, CODEX_HOME: 'synthetic-login-store', YOPO_API_KEY: 'secret', OPENAI_API_KEY: 'secret', CODEX_API_KEY: 'secret' };
  const result = await runCodexReview(request, fixture(`
    ${emitRows(start)}
    emit({ type: 'item.completed', item: { type: 'reasoning', id: 'item_0', text: 'Reasoning summary.' } });
    const details = { args: process.argv.slice(1), cwd: process.cwd(), input,
      home: process.env.CODEX_HOME, secretKeys: Object.keys(process.env).filter(k => k.endsWith('_API_KEY')) };
    emit({ type: 'item.completed', item: { type: 'agent_message', id: 'item_1', text: JSON.stringify(details) } });
    emit(${JSON.stringify(done)});
  `, { env }));
  assert.equal(result.args[0], 'exec');
  assert.equal(result.args.at(-1), '-');
  for (const flag of ['--ignore-user-config', '--ignore-rules', '--ephemeral', '--skip-git-repo-check', '--json']) {
    assert.ok(result.args.includes(flag), `missing ${flag}`);
  }
  for (const [flag, value] of [['--sandbox', 'read-only'], ['--model', 'gpt-6-astra'], ['--cd', result.cwd]]) {
    assert.equal(result.args[result.args.indexOf(flag) + 1], value);
  }
  for (const value of ['approval_policy="never"', 'model_reasoning_effort="max"', 'project_doc_max_bytes=0', 'web_search="disabled"']) {
    assert.ok(result.args.includes(value), `missing ${value}`);
  }
  for (const feature of ['hooks', 'shell_tool', 'apps', 'plugins', 'view_image']) {
    assert.ok(result.args.some((arg, index) => arg === '--disable' && result.args[index + 1] === feature));
  }
  assert.notEqual(result.cwd, process.cwd());
  assert.equal(existsSync(result.cwd), false);
  assert.equal(result.home, 'synthetic-login-store');
  assert.deepEqual(result.secretKeys, []);
  assert.ok(result.input.includes(request.instructions));
  assert.ok(result.input.includes(JSON.stringify(request.payload)));
  assert.ok(!result.args.join(' ').includes(request.payload.evidence));
  assert.ok(!result.args.some(arg => arg.startsWith('--image')));
});

test('Codex receives attached image bytes in order through generated files inside its temporary directory', async () => {
  const images = [
    { name: '../outside,private.png', mimeType: 'image/png', data: redPng },
    { name: '--disable=hooks.png', mimeType: 'image/png', data: bluePng }
  ];
  const result = await runCodexReview({ ...request, images }, fixture(`
    const { readFileSync, readdirSync, statSync } = require('node:fs');
    const args = process.argv.slice(1);
    const paths = args.filter(arg => arg.startsWith('--image=')).map(arg => arg.slice('--image='.length));
    const details = { args, cwd: process.cwd(), files: readdirSync('.'), input,
      images: paths.map(file => readFileSync(file).toString('base64')),
      modes: paths.map(file => statSync(file).mode & 0o777) };
    ${emitRows(start)}
    emit({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(details) } });
    emit(${JSON.stringify(done)});
  `));
  assert.deepEqual(result.images, [redPng, bluePng]);
  assert.deepEqual(result.files.sort(), ['review-image-1.png', 'review-image-2.png']);
  assert.ok(result.args.includes('--image=./review-image-1.png'));
  assert.ok(result.args.includes('--image=./review-image-2.png'));
  assert.equal(result.args.at(-1), '-');
  assert.ok(result.input.includes('attached images as evidence'));
  for (const { name, data } of images) {
    assert.ok(!result.args.join(' ').includes(name));
    assert.ok(!result.args.join(' ').includes(data));
    assert.ok(!result.input.includes(data));
  }
  if (process.platform !== 'win32') assert.deepEqual(result.modes, [0o600, 0o600]);
  assert.equal(existsSync(result.cwd), false);
});

test('Codex rejects invalid image evidence before launching its child process', async () => {
  const image = { mimeType: 'image/png', data: redPng };
  const cases = [
    { path: 'sensitive.png' },
    [image, image, image, image],
    [{ mimeType: 'image/png', path: 'sensitive.png' }],
    [{ ...image, data: 'sensitive text' }],
    [{ ...image, data: `${redPng}\n` }],
    [{ ...image, mimeType: 'image/jpeg' }],
    [{ ...image, mimeType: 'image/svg+xml' }]
  ];
  for (const images of cases) {
    await assert.rejects(runCodexReview({ ...request, images }, fixture(emitRows([...start, pass, done]))),
      err => /invalid Codex review image/i.test(err.message) && !err.message.includes('sensitive'));
  }
});

test('a forbidden tool start cannot produce an accepted verdict', async () => {
  const tool = { type: 'item.started', item: { type: 'mcp_tool_call', id: 'tool_1', arguments: request.payload } };
  await assert.rejects(runCodexReview(request, fixture(emitRows([...start, tool, pass, done]))),
    err => /unexpected.*tool/i.test(err.message) && !err.message.includes(request.payload.evidence));
});

test('Codex JSONL nonfatal warnings do not stop a completed review', async () => {
  const warning = { type: 'item.completed', item: { type: 'error', id: 'warning_1', message: 'Codex startup warning.' } };
  assert.deepEqual(await runCodexReview(request, fixture(emitRows([start[0], warning, start[1], pass, done]))),
    { verdict: 'pass' });
});

test('Codex review accepts a JSON object wrapped in a markdown code fence', async () => {
  const fenced = message('```json\n{"verdict":"pass"}\n```');
  assert.deepEqual(await runCodexReview(request, fixture(emitRows([...start, fenced, done]))),
    { verdict: 'pass' });
});

test('missing completion, malformed output and nonzero exit cannot produce accepted verdicts', async t => {
  const cases = [
    ['missing turn completion', emitRows([...start, pass]), /incomplete/i],
    ['missing message', emitRows([...start, done]), /incomplete/i],
    ['multiple turns', emitRows([...start, pass, done, ...start, pass, done]), /unexpected/i],
    ['malformed event', `${emitRows(start)} process.stdout.write('bad event\\n');`, /protocol/i],
    ['array output', emitRows([...start, message('[]'), done]), /JSON object/i],
    ['nonzero exit', `${emitRows([...start, pass, done])} process.exitCode = 1;`, /failed/i],
    ['error during turn', emitRows([...start, { type: 'item.completed', item: { type: 'error', message: request.payload.evidence } }, pass, done]), /unexpected/i],
    ['turn failure', emitRows([...start, { type: 'turn.failed', error: { message: request.payload.evidence } }]), /failed/i]
  ];
  for (const [name, code, pattern] of cases) {
    await t.test(name, () => assert.rejects(runCodexReview(request, fixture(code)),
      err => pattern.test(err.message) && !err.message.includes(request.payload.evidence)));
  }
});

test('oversized output is rejected without including it in the error', async () => {
  await assert.rejects(runCodexReview(request, fixture(`process.stderr.write('sensitive log'.repeat(300000));`)),
    err => /output limit/i.test(err.message) && !err.message.includes('sensitive log'));
});

test('a stuck process is killed on timeout or abort', async t => {
  const wait = 'setInterval(() => {}, 1000);';
  await t.test('timeout', () => assert.rejects(runCodexReview(request, fixture(wait, { timeoutMs: 120 })), /timed out/i));
  await t.test('abort', async () => {
    const controller = new AbortController();
    const pending = runCodexReview({ ...request, signal: controller.signal }, fixture(wait));
    const abort = setTimeout(() => controller.abort(new Error('sensitive reason')), 120);
    try {
      await assert.rejects(pending, err => /cancel/i.test(err.message) && !err.message.includes('sensitive reason'));
    } finally {
      clearTimeout(abort);
    }
  });
});
