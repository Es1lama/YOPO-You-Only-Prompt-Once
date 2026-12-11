import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import * as transport from '../src/antigravity-review.js';
import { hash } from '../src/storage.js';

const request = {
  instructions: 'Judge the supplied evidence.',
  payload: { evidence: 'Confidential review fixture 证据' }
};
const unavailable = 'ANTIGRAVITY_UNAVAILABLE';

function fixture(scenario, options = {}) {
  const source = `
    const { createInterface } = require('node:readline');
    const { readFileSync, writeFileSync } = require('node:fs');
    const path = require('node:path');
    const scenario = ${JSON.stringify(scenario)};
    const sessionId = 'fixture-session';
    const args = process.argv.slice(1);
    const envKeys = Object.keys(process.env).filter(key => /(?:API_KEY|MODEL_PROVIDER|AGY_ADC)/i.test(key));
    const emit = value => process.stdout.write(JSON.stringify({ jsonrpc:'2.0', ...value }) + '\\r\\n');
    const update = value => emit({method:'session/update', params:{sessionId, update:value}});
    const configOptions = [{
      type:'select', id:'model', category:'model',
      currentValue:scenario === 'select-gemini' ? 'claude-sonnet' : 'gemini-new',
      options:scenario === 'no-gemini' ? [{value:'claude-sonnet'}] : [{value:'claude-sonnet'},{value:'gemini-new'}]
    }];
    const model = configOptions[0];
    const logFile = args[args.indexOf('--log-file') + 1];
    if (scenario !== 'missing-diagnostics') {
      const log = scenario === 'fallback-agent' ? 'Agent "yo-po-review" not found, falling back to default' : 'ACP startup';
      writeFileSync(logFile, log);
    }
    let handshake;
    let workspace;
    let selected;
    let promptRequest;
    createInterface({input:process.stdin}).on('line', line => {
      const msg = JSON.parse(line);
      const result = value => emit({id:msg.id,result:value});
      const answer = (text, stopReason = 'end_turn') => {
        const event = {jsonrpc:'2.0',method:'session/update',params:{sessionId, update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text}}}};
        const bytes = Buffer.from(JSON.stringify(event) + '\\r\\n');
        const split = bytes.indexOf(Buffer.from('审'));
        if (split >= 0) {
          process.stdout.write(bytes.subarray(0, split + 1));
          process.stdout.write(bytes.subarray(split + 1));
        } else {
          process.stdout.write(bytes);
        }
        emit({id:promptRequest.id, result:{stopReason}});
      };
      if (msg.method === 'initialize') {
        if (scenario === 'stuck') return;
        handshake = msg.params;
        return result({protocolVersion:1, agentInfo:{name:'Antigravity ACP Server',version:'1.5.16'}, agentCapabilities:{
          sessionCapabilities:{close:{}}, ...(scenario === 'image' ? {promptCapabilities:{image:true}} : {})
        }});
      }
      if (msg.method === 'session/new') {
        workspace = msg.params;
        if (scenario === 'auth-error') return emit({id:msg.id,error:{code:-32000,message:'private auth detail'}});
        if (scenario === 'no-gemini') model.currentValue = 'claude-sonnet';
        return result({sessionId,configOptions});
      }
      if (msg.method === 'session/set_config_option') {
        selected = msg.params;
        model.currentValue = msg.params.value;
        return result({configOptions});
      }
      if (msg.method === 'session/prompt') {
        promptRequest = msg;
        if (scenario === 'tool') {
          return update({sessionUpdate:'tool_call',kind:'execute',toolCallId:'fixture',title:'private tool details'});
        }
        if (scenario === 'permission') {
          return emit({id:'server-permission',method:'session/request_permission',params:{sessionId,options:[{optionId:'allow',kind:'allow_once'},{optionId:'deny',kind:'reject_once'}]}});
        }
        if (scenario === 'client-read') return emit({id:'server-file',method:'fs/read_text_file',params:{sessionId,path:'private file name'}});
        if (scenario === 'malformed') return process.stdout.write('private protocol content\\n');
        if (scenario === 'invalid-params') return emit({id:msg.id,error:{code:-32602,message:'private invalid params'}});
        if (scenario === 'request-rejected') return emit({id:msg.id,error:{code:-32004,message:'Service rejected the request. private details'}});
        if (scenario === 'quota-error') return emit({id:msg.id,error:{code:-32003,message:'private quota details'}});
        if (scenario === 'policy-rejection') return emit({id:msg.id,error:{code:-32004,message:'Request rejected by safety policy.'}});
        if (scenario === 'permission-denied') return emit({id:msg.id,error:{code:-32004,message:'Request rejected: PERMISSION_DENIED.'}});
        if (scenario === 'remote-cancel') return emit({id:msg.id,error:{code:-32004,message:'Request rejected: cancelled by the client.'}});
        if (scenario === 'early-exit') return process.exit(0);
        if (scenario === 'bad-json') return answer('["wrong shape"]');
        if (scenario === 'unfinished') return answer('{"partial":true}', 'max_tokens');
        if (scenario === 'refusal') return answer('private refusal', 'refusal');
        if (scenario === 'cancelled') return result({stopReason:'cancelled'});
        if (scenario === 'bad-stop-reason') return result({stopReason:'unknown'});
        if (scenario === 'no-message') return result({stopReason:'end_turn'});
        if (scenario === 'blank-message') return answer('   ');
        if (scenario === 'heartbeat') {
          const heartbeat = setInterval(() => update({sessionUpdate:'usage_update'}), 20);
          process.stdin.once('end', () => clearInterval(heartbeat));
          return;
        }
        if (scenario === 'thinking') {
          let remaining = 8;
          const progress = setInterval(() => {
            update({sessionUpdate:'agent_thought_chunk', content:{type:'text', text:'progress'}});
            if (--remaining) return;
            clearInterval(progress);
            answer('{"verdict":"done"}');
          }, 40);
          return;
        }
        let profile;
        try {
          profile = readFileSync(path.join(process.cwd(),'.agents','agents','yo-po-review.md'),'utf8');
        } catch (error) {
          profile = error.code;
        }
        update({sessionUpdate:'agent_thought_chunk',content:{type:'text',text:'ignored private trace'}});
        return answer(JSON.stringify({verdict:'审查完成', envKeys, args, handshake, workspace, selected, profile, prompt:msg.params.prompt}));
      }
      if (msg.id === 'server-permission' && msg.result?.outcome?.optionId === 'deny') {
        return answer('{"verdict":"ignored even when complete"}');
      }
      if (msg.method === 'session/close') {
        if (scenario === 'bad-close') return process.exit(27);
        if (scenario === 'stalled-close') return;
        return result({});
      }
    });
    if (scenario === 'stuck') setInterval(() => {}, 1000);
  `;
  return {launch:[process.execPath,['-e',source,'--']], ...options};
}

test('Antigravity connects over ACP and returns a JSON verdict from an independent restricted session', async () => {
  assert.equal(typeof transport.runAntigravityReview, 'function');
  const env = { ...process.env, GEMINI_API_KEY:'secret', GOOGLE_API_KEY:'secret', AGY_ADC_AUTH:'secret', MODEL_PROVIDER:'secret' };
  const result = await transport.runAntigravityReview(request, fixture('success', { env }));
  assert.equal(result.verdict, '审查完成');
  assert.deepEqual(result.envKeys, []);
  assert.equal(result.handshake.protocolVersion, 1);
  assert.deepEqual(result.handshake.clientCapabilities, {});
  assert.equal(result.args[0], 'acp');
  assert.ok(result.args.includes('--disable-telemetry'));
  assert.ok(!result.args.includes('--dangerously-skip-permissions'));
  assert.ok(result.args.includes('yo-po-review'));
  assert.match(result.profile, /^tools:\s*\[send_message\]$/m);
  assert.match(result.profile, /^commandExecutionPolicy: off$/m);
  assert.match(result.profile, /^inheritMcp: false$/m);
  assert.match(result.profile, /^inheritCustomizations: false$/m);
  assert.deepEqual(result.workspace.mcpServers, []);
  assert.notEqual(result.workspace.cwd, process.cwd());
  assert.equal(existsSync(result.workspace.cwd), false);
  assert.match(result.prompt[0].text, /Judge the supplied evidence/);
  assert.ok(result.prompt[0].text.includes(JSON.stringify(request.payload)));
  assert.ok(!result.args.join(' ').includes(request.payload.evidence));
  assert.equal(result.selected, undefined);
});

test('Antigravity explicitly selects an advertised Gemini when the default is a different provider', async () => {
  const result = await transport.runAntigravityReview(request, fixture('select-gemini'));
  assert.deepEqual(result.selected, {sessionId:'fixture-session',configId:'model',value:'gemini-new'});
});

test('Antigravity sends verified screenshots in ACP image blocks only to an image-capable agent', async () => {
  const png = {mimeType:'image/png',data:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aC8sAAAAASUVORK5CYII='};
  const result = await transport.runAntigravityReview({...request, images:[png]}, fixture('image'));
  assert.deepEqual(result.prompt.slice(1), [{type:'image', ...png}]);
  assert.ok(!result.prompt[0].text.includes(png.data));
  assert.ok(!result.args.join(' ').includes(png.data));
  await assert.rejects(transport.runAntigravityReview({...request,images:[png]}, fixture('success')), /support.*image/i);
  for (const images of [[{...png,data:'invalid base64'}], [{...png,mimeType:'image/jpeg'}],
    Array(5).fill(png), [{...png,data:'a'.repeat(8 * 1024 * 1024)}]]) {
    await assert.rejects(transport.runAntigravityReview({...request,images}, fixture('image')), /image/i);
  }
});

test('Antigravity distinguishes unavailable reviews from errors that must fail closed', async t => {
  const cases = [
    ['no Gemini', 'no-gemini', /Gemini/i],
    ['restricted profile fallback', 'fallback-agent', /restricted.*agent/i],
    ['missing local diagnostic evidence', 'missing-diagnostics', /verify.*agent/i],
    ['permission request', 'permission', /permission/i],
    ['file access', 'client-read', /tool|request/i],
    ['unexpected tool', 'tool', /tool/i],
    ['auth failure', 'auth-error', /sign in|login|authentication/i, unavailable],
    ['service rejects prompt', 'request-rejected', /request failed/i, unavailable],
    ['service has no quota', 'quota-error', /quota/i, unavailable],
    ['restricted prompt', 'policy-rejection', /request failed/i],
    ['permission denied by service', 'permission-denied', /request failed/i],
    ['cancelled request', 'remote-cancel', /request failed/i],
    ['invalid parameters', 'invalid-params', /request failed/i],
    ['malformed JSON-RPC', 'malformed', /protocol/i],
    ['array answer', 'bad-json', /JSON object/i],
    ['truncated turn', 'unfinished', /incomplete/i, unavailable],
    ['no assistant message', 'no-message', /incomplete/i, unavailable],
    ['blank assistant message', 'blank-message', /incomplete/i, unavailable],
    ['exit before result', 'early-exit', /failed|incomplete/i, unavailable],
    ['refusal', 'refusal', /refus/i],
    ['cancelled turn', 'cancelled', /cancel/i],
    ['invalid stop reason', 'bad-stop-reason', /invalid/i],
    ['unexpected close', 'bad-close', /failed|incomplete/i]
  ];
  for (const [label, scenario, pattern, code] of cases) {
    await t.test(label, () => assert.rejects(transport.runAntigravityReview(request, fixture(scenario)),
      error => error.code === code && pattern.test(error.message) && !/private|Confidential/.test(error.message)));
  }
});

test('Antigravity stops a stalled child on timeout or explicit cancellation', async t => {
  await t.test('timeout', () => assert.rejects(transport.runAntigravityReview(request,
    fixture('stuck', {timeoutMs:100})), {code:unavailable, message:/timed out/i}));
  await t.test('abort', async () => {
    const controller = new AbortController();
    const pending = transport.runAntigravityReview({...request, signal:controller.signal}, fixture('stuck'));
    setTimeout(() => controller.abort(new Error('private reason')), 100);
    await assert.rejects(pending, error => !error.code && /cancel/i.test(error.message) && !/private/.test(error.message));
  });
});

test('Antigravity classifies unavailable launch separately from protocol and review failures', async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'yo-po-acp-missing-test-'));
  t.after(() => rmSync(dir, {recursive:true, force:true, maxRetries:3}));
  await assert.rejects(transport.runAntigravityReview(request,
    {env:{USERPROFILE:dir, HOME:dir, LOCALAPPDATA:dir}}), {code:unavailable, message:/not found/i});
  await assert.rejects(transport.runAntigravityReview(request,
    {launch:[path.join(dir, 'missing-executable'), []]}), {code:unavailable, message:/launch/i});
});

test('Antigravity detects inactivity during handshake and ignores heartbeats during a review', async t => {
  for (const scenario of ['stuck','heartbeat']) {
    await t.test(scenario, () => assert.rejects(transport.runAntigravityReview(request,
      fixture(scenario, {inactivityMs:180, timeoutMs:1500})), {code:unavailable, message:/no progress/i}));
  }
  assert.deepEqual(await transport.runAntigravityReview(request,
    fixture('thinking', {inactivityMs:180, timeoutMs:1500})), {verdict:'done'});
  await assert.rejects(transport.runAntigravityReview(request,
    fixture('thinking', {inactivityMs:180, timeoutMs:270})), {code:unavailable, message:/timed out/i});
  await assert.rejects(transport.runAntigravityReview(request,
    fixture('stalled-close', {inactivityMs:400, timeoutMs:1500})),
    error => !error.code && /no progress/i.test(error.message));
});

function persistentFixture(t) {
  const home = mkdtempSync(path.join(os.tmpdir(), 'yo-po-acp-state-test-'));
  t.after(() => rmSync(home, { recursive:true, force:true, maxRetries:3 }));
  const chat = {home, sessionKey:hash('fixture-chat')};
  const trace = path.join(home, 'fixture-trace.jsonl');
  const readTrace = () => existsSync(trace) ? readFileSync(trace, 'utf8').trim().split('\n').map(JSON.parse) : [];
  const launch = (scenario = 'resume') => fixture(scenario, {launch:[process.execPath,['-e',`
    const { appendFileSync, writeFileSync } = require('node:fs');
    const { randomUUID } = require('node:crypto');
    const { createInterface } = require('node:readline');
    const trace = ${JSON.stringify(trace)};
    const scenario = ${JSON.stringify(scenario)};
    const args = process.argv.slice(1);
    const logFile = args[args.indexOf('--log-file') + 1];
    writeFileSync(logFile, 'ACP startup');
    const emit = value => process.stdout.write(JSON.stringify({jsonrpc:'2.0', ...value}) + '\\n');
    let sessionId;
    const configOptions = [
      {type:'select', id:'mode', category:'mode', currentValue:scenario === 'unsafe-mode' ? 'auto' : 'default', options:[{value:'auto'}]},
      {type:'select', id:'model', category:'model', currentValue:'gemini-fixture'}
    ];
    const update = text => emit({method:'session/update',params:{sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text}}}});
    createInterface({input:process.stdin}).on('line', line => {
      const {id, method, params} = JSON.parse(line);
      const reply = result => emit({id,result});
      appendFileSync(trace, JSON.stringify({pid:process.pid,method,sessionId:params.sessionId,cwd:params.cwd}) + '\\n');
      switch (method) {
        case 'initialize':
          return reply({protocolVersion:1,agentInfo:{name:'Antigravity ACP Server'},agentCapabilities:{loadSession:true,sessionCapabilities:{
            close:{}, ...(scenario === 'load' ? {} : {resume:{}})
          }}});
        case 'session/new':
          sessionId = randomUUID();
          return reply({sessionId,configOptions});
        case 'session/load':
          sessionId = params.sessionId;
          update('{"replayed":true}');
          return reply({configOptions});
        case 'session/resume':
          if (scenario === 'failed-resume') return emit({id,error:{code:-32001,message:'private fixture details'}});
          sessionId = scenario === 'wrong-session' ? randomUUID() : params.sessionId;
          return reply({sessionId,configOptions});
        case 'session/prompt': {
          if (scenario === 'dropped') return process.exit(1);
          if (scenario === 'mode-changed' || scenario === 'model-changed') {
            emit({method:'session/update',params:{sessionId,update:scenario === 'mode-changed' ?
              {sessionUpdate:'current_mode_update',currentModeId:'auto'} :
              {sessionUpdate:'config_option_update',configOptions:[configOptions[0], {...configOptions[1], currentValue:'claude'}]}
            }});
          }
          const respond = () => { update(JSON.stringify({sessionId})); reply({stopReason:'end_turn'}); };
          return scenario === 'slow' ? setTimeout(respond, 450) : respond();
        }
        case 'session/close':
          return reply({});
      }
    });
  `,'--']]});
  return {chat, home, launch, readTrace};
}

test('a first ACP discussion creates a private workspace when Yo-po has never been configured', async t => {
  const {home,chat,launch} = persistentFixture(t);
  const fresh = path.join(home, 'fresh');
  const reply = await transport.runAntigravityReview({...request, ...chat, home:fresh}, launch());
  assert.ok(reply.sessionId);
  assert.deepEqual(readdirSync(fresh), ['antigravity-sessions']);
});

test('Antigravity resumes the same restricted ACP session across child processes and isolates other Codex chats', async t => {
  const {chat, home, launch, readTrace} = persistentFixture(t);
  const first = await transport.runAntigravityReview({...request, ...chat}, launch());
  const next = await transport.runAntigravityReview({...request, ...chat}, launch());
  const separate = await transport.runAntigravityReview({...request, home, sessionKey:hash('another-chat')}, launch());
  assert.equal(next.sessionId, first.sessionId);
  assert.notEqual(separate.sessionId, first.sessionId);
  const trace = readTrace();
  const opens = trace.filter(call => ['session/new','session/resume'].includes(call.method));
  assert.deepEqual(opens.map(call => call.method), ['session/new','session/resume','session/new']);
  assert.notEqual(opens[0].pid, opens[1].pid);
  assert.equal(opens[0].cwd, opens[1].cwd);
  assert.notEqual(opens[1].cwd, opens[2].cwd);
  assert.equal(opens[1].sessionId, first.sessionId);
  assert.deepEqual(readdirSync(opens[0].cwd), ['.agents']);
  assert.ok(trace.every(call => call.sessionId !== request.payload.evidence));
});

test('Antigravity ignores replay during ACP load and refuses to replace a session after resume errors', async t => {
  const {chat, launch, readTrace} = persistentFixture(t);
  const invoke = scenario => transport.runAntigravityReview({...request, ...chat}, launch(scenario));
  const first = await invoke('load');
  assert.deepEqual(await invoke('load'), first);
  await assert.rejects(invoke('wrong-session'), /session/i);
  await assert.rejects(invoke('failed-resume'), error => /Antigravity/.test(error.message) && !/private/.test(error.message));
  await assert.rejects(invoke('dropped'), {code:unavailable, message:/failed|incomplete/i});
  assert.deepEqual(await invoke('resume'), first);
  const trace = readTrace();
  assert.equal(trace.filter(call => call.method === 'session/new').length, 1);
  assert.equal(trace.filter(call => call.method === 'session/load').length, 1);
  assert.equal(trace.filter(call => call.method === 'session/prompt').length, 4);
});

test('Antigravity rejects a mid-turn switch outside the verified Gemini configuration', async t => {
  const {chat, launch, readTrace} = persistentFixture(t);
  const invoke = scenario => transport.runAntigravityReview({...request, ...chat}, launch(scenario));
  await assert.rejects(invoke('mode-changed'), /permission mode/i);
  await assert.rejects(invoke('model-changed'), /Gemini model/i);
  assert.equal(readTrace().filter(call => call.method === 'session/new').length, 1);
});

test('Antigravity serializes a Codex chat and cancels a wait without another prompt', async t => {
  const {chat, launch, readTrace} = persistentFixture(t);
  const first = transport.runAntigravityReview({...request, ...chat}, launch('slow'));
  const controller = new AbortController();
  const expires = Date.now() + 2000;
  while (!readTrace().some(call => call.method === 'session/prompt') && Date.now() < expires) await delay(20);
  assert.ok(readTrace().some(call => call.method === 'session/prompt'));
  const pending = transport.runAntigravityReview({...request, ...chat, signal:controller.signal}, launch());
  const rejected = assert.rejects(pending, error => !error.code && /cancel/i.test(error.message));
  await assert.rejects(transport.runAntigravityReview({...request, ...chat}, {...launch(), timeoutMs:75}),
    {code:'ANTIGRAVITY_CONVERSATION_BUSY', message:/waiting for this conversation/i});
  const later = transport.runAntigravityReview({...request, ...chat}, launch());
  controller.abort();
  await rejected;
  assert.deepEqual(await first, await later);
  assert.deepEqual(readTrace().map(call => call.method), [
    'initialize','session/new','session/prompt','session/close',
    'initialize','session/resume','session/prompt','session/close'
  ]);
});

test('Antigravity fails closed for invalid keys, unknown workspaces and unconfirmed session configuration', async t => {
  const {chat, home, launch, readTrace} = persistentFixture(t);
  const invoke = (scenario, scope = chat) => transport.runAntigravityReview({...request, ...scope}, launch(scenario));
  await assert.rejects(invoke('resume', {home, sessionKey:'../outside'}), /session|profile/i);
  assert.deepEqual(readTrace(), []);
  await assert.rejects(invoke('unsafe-mode'), /permission mode/i);
  assert.ok(!readTrace().some(call => call.method === 'session/prompt'));
  await invoke('resume');
  const calls = readTrace();
  const current = calls.filter(call => call.method === 'session/new');
  assert.equal(current.length, 2);
  writeFileSync(path.join(current.at(-1).cwd, 'AGENTS.md'), 'foreign customization fixture');
  await assert.rejects(invoke('resume'), /workspace/i);
  assert.deepEqual(readTrace(), calls);
});

test('Antigravity never opens a durable workspace that inherits foreign repository customizations', async t => {
  const {home:repo, chat, launch, readTrace} = persistentFixture(t);
  writeFileSync(path.join(repo,'.git'), 'gitdir: repository-fixture');
  mkdirSync(path.join(repo,'.agents'));
  writeFileSync(path.join(repo,'.agents','hooks.json'), '{}');
  const home = path.join(repo, 'profile');
  mkdirSync(home);
  await assert.rejects(transport.runAntigravityReview({...request, ...chat, home}, launch()), /workspace/i);
  assert.deepEqual(readTrace(), []);
});
