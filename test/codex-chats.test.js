import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { listCodexChats, readCodexChatContext as readContext } from '../src/codex-chats.js';

const recent = '019a3100-1240-7c92-91ba-5a006b19aa91';
const archived = '038c93cd-6313-40e4-88cd-31648c14beff';
const newChat = '019a3100-1240-7c92-91ba-5a006b19aa92';
const agent = '019a3100-1240-7c92-91ba-5a006b19aa93';
const ephemeral = '019a3100-1240-7c92-91ba-5a006b19aa94';
const row = (id, name, updatedAt, extra = {}) => ({ id, name, updatedAt, source: 'vscode', ...extra });

function launch(code) {
  const script = `
    const input = require('node:readline').createInterface({ input: process.stdin });
    let initialized = false;
    input.on('line', line => {
      const { id, method, params } = JSON.parse(line);
      const send = value => process.stdout.write(JSON.stringify({ id, ...value }) + '\\n');
      const reply = result => send({ result });
      if (method === 'initialize') return reply({ userAgent: 'test' });
      if (method === 'initialized') { initialized = true; return; }
      if (method !== 'thread/list' || !initialized || !params.useStateDbOnly ||
          params.limit < 1 || params.sortKey !== 'updated_at' || params.modelProviders?.length ||
          typeof params.archived !== 'boolean') process.exit(42);
      ${code}
    });
  `;
  return [process.execPath, ['-e', script, '--']];
}

test('lists active and archived metadata, pages results, and filters non-chat records', async () => {
  const chats = await listCodexChats({ launch: launch(`
    if (params.archived) {
      return reply({ data: ${JSON.stringify([row(archived, null, 1730750000, { preview: 'Private first message' }), row(recent, 'Duplicate', 1730831111)])}, nextCursor: null });
    }
    if (params.cursor === 'opaque-next') {
      return reply({ data: ${JSON.stringify([row(newChat, 'Just opened', 1730831200), row(recent, 'Duplicate', 1730831110)])}, nextCursor: null });
    }
    return reply({ data: ${JSON.stringify([row(recent, '  Existing chat  ', 1730831111), row(agent, 'Child agent', 1730831111, { source: { subAgent: 'review' } }), row(ephemeral, 'Throwaway', 1730831111, { ephemeral: true }), row('not-a-thread-id', 'Invalid', 1730831111)])}, nextCursor: 'opaque-next' });
  `) });
  assert.deepEqual(chats, [
    { id: newChat, title: 'Just opened', updatedAt: '2024-11-05T18:26:40.000Z', archived: false },
    { id: recent, title: '  Existing chat  ', updatedAt: '2024-11-05T18:25:11.000Z', archived: false },
    { id: archived, title: '未命名 Codex 聊天', updatedAt: '2024-11-04T19:53:20.000Z', archived: true }
  ]);
});

test('a fresh refresh includes a chat that appeared since the previous refresh', async () => {
  const initial = launch(`reply({ data: [], nextCursor: null });`);
  const updated = launch(`reply({ data: params.archived ? [] : ${JSON.stringify([row(recent, 'New desktop chat', 1730831111)])}, nextCursor: null });`);
  assert.deepEqual(await listCodexChats({ launch: initial }), []);
  assert.deepEqual((await listCodexChats({ launch: updated })).map(chat => chat.id), [recent]);
});

test('a malformed response, repeated cursor or local failure rejects the listing', async t => {
  const cases = [
    ['malformed data', `reply({ data: {}, nextCursor: null });`],
    ['cursor loop', `reply({ data: [], nextCursor: 'again' });`],
    ['RPC error', `send({ error: { code: -32603, message: 'Private local content' } });`]
  ];
  for (const [name, code] of cases) {
    await t.test(name, () => assert.rejects(listCodexChats({ launch: launch(code) }),
      err => /Codex chat directory/.test(err.message) && !err.message.includes('Private local content')));
  }
});

test('a stalled directory lookup times out or cancels and releases its app-server connection', async t => {
  const stalled = launch('');
  await t.test('timeout', () => assert.rejects(listCodexChats({ launch: stalled, timeoutMs: 150 }), /timed out/i));
  await t.test('cancel', async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('Private abort reason')), 150);
    try {
      await assert.rejects(listCodexChats({ launch: stalled, signal: controller.signal }),
        err => /cancel/i.test(err.message) && !err.message.includes('Private abort reason'));
    } finally { clearTimeout(timer); }
  });
});

const user = (...content) => ({ type: 'userMessage', content: content.map(part => typeof part === 'string' ? { type: 'text', text: part } : part) });
const answer = (text, phase = 'final_answer', extra = {}) => ({ type: 'agentMessage', text, phase, ...extra });
const turn = (...items) => ({ itemsView: 'full', items });

function launchHistory({ thread = { id: recent, source: 'vscode', historyMode: 'paginated' }, pages, legacyTurns, stall = false } = {}) {
  const script = `
    const input = require('node:readline').createInterface({ input: process.stdin });
    let initialized = false;
    const send = value => process.stdout.write(JSON.stringify(value) + '\\n');
    input.on('line', line => {
      const { id, method, params } = JSON.parse(line);
      const reply = result => send({ id, result });
      if (method === 'initialize') return reply({});
      if (method === 'initialized') { initialized = true; return; }
      if (!initialized || params.threadId !== ${JSON.stringify(recent)}) process.exit(42);
      if (${stall}) return;
      const thread = ${JSON.stringify(thread)};
      if (method === 'thread/read' && params.includeTurns === false) return reply({ thread });
      if (method === 'thread/read' && params.includeTurns === true && ${legacyTurns !== undefined}) {
        return reply({ thread: { ...thread, turns: ${JSON.stringify(legacyTurns)} } });
      }
      if (method === 'thread/turns/list' && params.sortDirection === 'desc' && params.itemsView === 'full' && params.limit > 0) {
        const page = (${JSON.stringify(pages ?? {})})[params.cursor ?? 'first'];
        if (page) return reply(page);
        return send({ id, error: { code: -32603, message: 'Private RPC error data' } });
      }
      process.exit(43);
    });
  `;
  return [process.execPath, ['-e', script, '--']];
}

test('selected context uses only conversational text from the selected thread and orders pages chronologically', async () => {
  const code = 'Keep this code:\n```js\nconst count = 2;\n```';
  const instructions = '# AGENTS.md instructions for a private folder\n\n<INSTRUCTIONS>Local file body</INSTRUCTIONS>\n<environment_context>Private environment</environment_context>';
  const latest = turn(
    user(instructions, 'Continue the code.', { type: 'localImage', path: 'private image file' }),
    { type: 'hookPrompt', fragments: [{ text: 'Hidden hook instruction' }] },
    { type: 'reasoning', content: ['Private reasoning'] },
    { type: 'commandExecution', command: 'Private tool call', aggregatedOutput: 'Private tool output' },
    { type: 'collabAgentToolCall', prompt: 'Unselected agent prompt' },
    answer('Progress message', 'commentary'),
    answer('Hidden answer', 'final_answer', { moderation: { display: { mode: 'hide' } } }),
    answer('Done.')
  );
  const earlier = turn(
    user('<user_instructions>Private instructions</user_instructions>Original request<user_shell_command>Private shell line</user_shell_command>'),
    answer(code, null)
  );
  const result = await readContext(recent, { launch: launchHistory({ pages: {
    first: { data: [latest], nextCursor: 'older' }, older: { data: [earlier], nextCursor: null }
  } }) });
  assert.deepEqual(result, { messages: [
    { role: 'user', text: 'Original request' }, { role: 'assistant', text: code },
    { role: 'user', text: 'Continue the code.' }, { role: 'assistant', text: 'Done.' }
  ], truncated: false });
});

test('selected context redacts credentials even within a usable code block', async () => {
  const text = '```text\nPASSWORD="example with spaces"\nAuthorization: Bearer EXAMPLE_TOKEN_VALUE\nhttps://example.invalid/?token=AUTHENTICATION_VALUE\nconst count = 2\n```';
  const launch = launchHistory({ pages: { first: { data: [turn(user(text))], nextCursor: null } } });
  const { messages } = await readContext(recent, { launch });
  assert.equal(messages.length, 1);
  assert.match(messages[0].text, /```text\nPASSWORD="\[REDACTED\]"/);
  assert.match(messages[0].text, /const count = 2\n```/);
  assert.doesNotMatch(messages[0].text, /example with spaces|EXAMPLE_TOKEN_VALUE|AUTHENTICATION_VALUE/);
});

test('selected context retains the newest text within a bounded context', async () => {
  const data = [turn(answer('Latest reply.')), ...Array.from({ length: 4 }, () => turn(user('W'.repeat(6500)))), turn(user('Older content to omit.'))];
  const result = await readContext(recent, { launch: launchHistory({ pages: { first: { data, nextCursor: null } } }) });
  assert.equal(result.messages.at(-1).text, 'Latest reply.');
  assert.equal(result.truncated, true);
  assert.ok(result.messages.reduce((total, message) => total + message.text.length, 0) <= 24_000);
  assert.ok(result.messages.every(message => !message.text.includes('Older content to omit.')));
});

test('selected context supports legacy app-server thread histories', async () => {
  const legacyTurns = [turn(user('The oldest request.')), turn(answer('The newest reply.'))];
  const launch = launchHistory({ thread: { id: recent, source: 'vscode' }, legacyTurns });
  assert.deepEqual(await readContext(recent, { launch }), { messages: [
    { role: 'user', text: 'The oldest request.' }, { role: 'assistant', text: 'The newest reply.' }
  ], truncated: false });
});

test('selected context rejects mismatched, child, private error and incomplete history responses', async t => {
  for (const [name, fixture] of [
    ['foreign thread ID', { thread: { id: archived, preview: 'Private RPC error data' } }],
    ['child thread', { thread: { id: recent, source: { subAgent: 'review' } } }],
    ['RPC failure', {}],
    ['incomplete items', { pages: { first: { data: [{ itemsView: 'summary', items: [] }], nextCursor: null } } }]
  ]) {
    await t.test(name, () => assert.rejects(readContext(recent, { launch: launchHistory(fixture) }),
      err => /selected Codex chat context/.test(err.message) && !err.message.includes('Private RPC error data')));
  }
});

test('selected context rejects invalid IDs and cancels or times out a stalled read', async t => {
  const launch = launchHistory({ stall: true });
  await t.test('invalid', () => assert.rejects(readContext('invalid', { launch }), /invalid.*chat id/i));
  await t.test('timeout', () => assert.rejects(readContext(recent, { launch, timeoutMs: 150 }), /timed out/i));
  await t.test('cancel', async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('Private abort reason')), 150);
    try {
      await assert.rejects(readContext(recent, { launch, signal: controller.signal }),
        err => /cancel/i.test(err.message) && !err.message.includes('Private abort reason'));
    } finally { clearTimeout(timer); }
  });
});

test('selected file scope collects recent workspace references without promoting links or tool output into attachments', async () => {
  const cwd = path.resolve('selected-workspace');
  const screenshot = path.resolve('external-temp', 'attached screenshot.png');
  const managedName = 'codex-clipboard-62d42821-a5f0-46dd-bcb9-491a4f54c9cf.png';
  const managedScreenshot = path.join(os.tmpdir(), managedName);
  const forgedScreenshot = path.resolve('external-temp', managedName);
  const document = path.resolve('external-temp', 'attached document.md');
  const unselected = path.resolve('external-temp', 'ordinary link.md');
  const source = `# Files mentioned by the user:\n\n## Document: ${document} (line 4)\n## Managed screenshot: ${managedScreenshot}\n## Forged screenshot: ${forgedScreenshot}\n\n## My request for Codex:\nInspect [the guide](./docs/guide.md), \`src/settings.js\` and README.md. [An unrelated link](<${unselected}>)`;
  const thread = { id: recent, source: 'vscode', historyMode: 'paginated', cwd };
  const latest = turn(
    user(source, { type: 'localImage', path: screenshot }, { type: 'localImage', path: document },
      { type: 'mention', name: 'Routes', path: './src/routes.js' }, { type: 'image', url: 'https://example.invalid/image.png' }),
    { type: 'commandExecution', command: 'read tool-only.txt', aggregatedOutput: 'private-output.txt' },
    { type: 'fileChange', changes: [{ path: path.join(cwd, 'src', 'app.js') }, { path: '../outside.txt' }, { path: unselected }] },
    answer(`See [a generated external link](<${unselected}>).`)
  );
  const launch = launchHistory({ thread, pages: { first: { data: [latest], nextCursor: null } } });
  const result = await readContext(recent, { launch, includeFileScope: true });
  assert.deepEqual(result.fileScope, { cwd, paths: [
    path.join('src', 'app.js'), document, forgedScreenshot,
    path.join('docs', 'guide.md'), path.join('src', 'settings.js'), 'README.md', path.join('src', 'routes.js')
  ], attachments: [managedScreenshot, screenshot] });
  assert.doesNotMatch(result.messages[0].text, /Files mentioned by the user|attached document\.md|ordinary link\.md|My request for Codex/);
  assert.match(result.messages[0].text, /^Inspect \[the guide\]/);
});

test('selected file scope can be read without conversation and handles an absent workspace directory', async () => {
  const { readCodexFileScope } = await import('../src/codex-chats.js');
  const pages = { first: { data: [turn(user('Please check `src/index.js`.'))], nextCursor: null } };
  assert.deepEqual(await readCodexFileScope(recent, { launch: launchHistory({ pages }) }), { cwd: null, paths: [], attachments: [] });
  const cwd = path.resolve('selected-workspace');
  const thread = { id: recent, source: 'vscode', historyMode: 'paginated', cwd };
  assert.deepEqual(await readCodexFileScope(recent, { launch: launchHistory({ thread, pages }) }), { cwd, paths: [path.join('src', 'index.js')], attachments: [] });
});

test('selected file scope can resolve final-answer links and completed structured reads of project files', async () => {
  const { readCodexFileScope } = await import('../src/codex-chats.js');
  const cwd = path.resolve('selected-workspace');
  const absoluteLink = path.join(cwd, 'docs', 'guide with spaces.md');
  const thread = { id: recent, source: 'vscode', historyMode: 'paginated', cwd };
  const data = [turn(
    { type: 'commandExecution', status: 'completed', exitCode: 0, cwd: path.join(cwd, 'src'),
      command: 'cat ignored-command.md', aggregatedOutput: 'read ignored-output.md',
      commandActions: [{ type: 'read', path: 'read-file.md' }, { type: 'search', path: 'ignored-search.md' }] },
    { type: 'commandExecution', status: 'failed', exitCode: 1, cwd,
      commandActions: [{ type: 'read', path: 'failed-file.md' }] },
    answer('Ignoring [a progress link](./progress.md).', 'commentary'),
    answer('Ignoring [a hidden link](./hidden.md).', 'final_answer', { moderation: { display: { mode: 'hide' } } }),
    answer(`See [the guide](<${absoluteLink}:14>), [notes](./notes.md:3), and [an external file](../outside.md).`)
  )];
  const launch = launchHistory({ thread, pages: { first: { data, nextCursor: null } } });
  assert.deepEqual(await readCodexFileScope(recent, { launch }), { cwd, paths: [
    path.join('docs', 'guide with spaces.md'), 'notes.md', path.join('src', 'read-file.md')
  ], attachments: [] });
});

test('selected file scope can restrict a Stop lookup to the exact recorded turn', async () => {
  const { readCodexFileScope } = await import('../src/codex-chats.js');
  const cwd = path.resolve('selected-workspace');
  const thread = { id: recent, source: 'vscode', historyMode: 'paginated', cwd };
  const data = [
    { ...turn(user('Read `sibling.md`.')), id: 'unrelated-turn' },
    { ...turn({ type: 'fileChange', changes: [{ path: './docs/selected.md' }] }), id: 'selected-turn' }
  ];
  const launch = launchHistory({ thread, pages: { first: { data, nextCursor: null } } });
  assert.deepEqual(await readCodexFileScope(recent, { launch, turnId: 'selected-turn' }), {
    cwd, paths: [path.join('docs', 'selected.md')], attachments: []
  });
  assert.deepEqual(await readCodexFileScope(recent, { launch, turnId: 'unavailable-turn' }), { cwd, paths: [], attachments: [] });
});
