import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { install } from '../src/install-hooks.js';
import { handle } from '../src/native.js';
import { hash } from '../src/storage.js';

const task = { title:'Write a greeting', acceptance:'A written greeting', proof:'answer' };
const pass = packet => ({verdict:'pass', reason:'Answer checked.', gaps:[], evidence:[packet.evidence.at(-1).id], nextPrompt:''});

function fixture(t, { format='antigravity-acp', tasks=[task], review=pass, readFileScope, codexReview }={}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(),'yo-po-acp-native-'));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true,maxRetries:5}));
  const profile = path.join(home,'execution-review.json');
  if (format !== null) fs.writeFileSync(profile,JSON.stringify({format}));
  const legacyCalls = [], acpCalls = [];
  const ask = async (kind,_instructions,packet) => {
    legacyCalls.push(kind);
    if (kind==='dispatch') return {tasks,prompt:'Write the first greeting.'};
    if (kind==='brief') return {prompt:'Write the second greeting.'};
    assert.equal(kind,'review');
    return pass(packet);
  };
  const signal = new AbortController().signal;
  const antigravityReview = async (request, options) => {
    acpCalls.push(request);
    return await review(request.payload, options);
  };
  const emit = (kind, extra={}, sessionId='fixture-session') => handle({
    hook_event_name:kind, session_id:sessionId, turn_id:'turn-1',
    transcript_path:'NOT_A_REAL_TRANSCRIPT.jsonl', ...extra
  },{home,ask,antigravityReview,codexReview,readFileScope,signal,rules:'Fixture review instructions.'});
  return {home,profile,signal,emit,legacyCalls,acpCalls};
}

const unavailable = () => Object.assign(Error('Service unavailable.'),{code:'ANTIGRAVITY_UNAVAILABLE'});
const enableFallback = f => fs.writeFileSync(f.profile,JSON.stringify({format:'antigravity-acp',fallback:'codex-astra-max'}));

test('an opted-in Stop hands the same evidence to Astra max exactly once when ACP is unavailable', async t=>{
  const calls=[];
  const f=fixture(t,{review:(_packet,opts)=>{assert.equal(opts.inactivityMs,30000);throw unavailable();},
    codexReview:async request=>{calls.push(request);return pass(request.payload);}});
  enableFallback(f);
  await f.emit('UserPromptSubmit',{prompt:'Write a public greeting.'});
  assert.match((await f.emit('Stop',{last_assistant_message:'Hello!'})).systemMessage,/审查通过/);
  assert.deepEqual(await f.emit('Stop',{}),{});
  assert.equal(calls.length,1);
  assert.deepEqual([calls[0].model,calls[0].effort],['gpt-6-astra','max']);
  for(const key of ['payload','images','instructions','signal']) assert.equal(calls[0][key],f.acpCalls[0][key]);
  assert.deepEqual(f.legacyCalls,['dispatch']);
  const state=JSON.parse(fs.readFileSync(path.join(f.home,'sessions',hash('fixture-session'),'active.json')));
  assert.equal(state.history[0].reviewer,'codex:gpt-6-astra/max');
});

test('a primary verdict, cancellation, obsolete turn, or an unconfigured fallback never starts Codex',async t=>{
  for(const kind of ['blocked','cancelled','interrupted','malformed','not-enabled']){
    const f=fixture(t,{review:async()=>{
      if(kind==='blocked') return {verdict:'blocked',reason:'Needs input.',gaps:['Missing input.'],nextPrompt:'Supply input.',evidence:[]};
      if(kind==='interrupted') await f.emit('Interrupt');
      if(kind==='malformed') return {verdict:'unknown'};
      if(kind==='cancelled') throw Error('Cancelled.');
      throw unavailable();
    },codexReview:()=>{assert.fail('unexpected fallback');}});
    if(kind!=='not-enabled')enableFallback(f);
    await f.emit('UserPromptSubmit',{prompt:'Write a public greeting.'});
    const out=await f.emit('Stop',{last_assistant_message:'Hello!'});
    if(kind==='interrupted') assert.deepEqual(out,{});
    else if(kind==='blocked') assert.match(out.systemMessage,/等待补充/);
    else assert.match(out.systemMessage,/尚未通过审查/);
    assert.doesNotMatch(out.systemMessage??'',/unexpected fallback/);
  }
});

test('the first unavailable ACP review switches later rounds and tasks in that chat to Astra max', async t => {
  const codexCalls = [];
  const f = fixture(t, {
    review: packet => {
      if (f.acpCalls.length === 1) throw unavailable();
      return pass(packet);
    },
    codexReview: request => {
      codexCalls.push(request);
      if (codexCalls.length === 1) return {
        verdict:'revise', reason:'Add the name.', gaps:['Missing name.'],
        nextPrompt:'Address the greeting to Ada.', evidence:[]
      };
      return pass(request.payload);
    }
  });
  enableFallback(f);
  const submit = (turn, prompt, session) => f.emit('UserPromptSubmit', {turn_id:turn, prompt}, session);
  const stop = (turn, answer, session) => f.emit('Stop', {turn_id:turn, last_assistant_message:answer}, session);

  await submit('turn-1', 'Write a greeting.');
  const revision = await stop('turn-1', 'Hello!');
  assert.equal(revision.decision, 'block');
  await submit('turn-2', revision.reason);
  assert.match((await stop('turn-2', 'Hello, Ada!')).systemMessage, /审查通过/);
  await submit('turn-3', 'Write a farewell.');
  assert.match((await stop('turn-3', 'Goodbye!')).systemMessage, /审查通过/);

  await submit('turn-4', 'Yo-po暂停');
  await submit('turn-5', 'Skip this greeting.');
  assert.deepEqual(await stop('turn-5', 'While paused.'), {});
  await submit('turn-6', 'Yo-po恢复');
  await submit('turn-7', 'Write a welcome.');
  assert.match((await stop('turn-7', 'Welcome!')).systemMessage, /审查通过/);
  await submit('turn-8', 'Write a toast.', 'other-chat');
  assert.match((await stop('turn-8', 'Cheers!', 'other-chat')).systemMessage, /审查通过/);

  assert.deepEqual(f.acpCalls.map(request => request.sessionKey), [hash('fixture-session'), hash('other-chat')]);
  assert.deepEqual(codexCalls.map(request => request.payload.evidence.at(-1).detail),
    ['Hello!', 'Hello, Ada!', 'Goodbye!', 'Welcome!']);
  for (const request of codexCalls) assert.deepEqual([request.model, request.effort], ['gpt-6-astra','max']);
  assert.deepEqual(f.legacyCalls, ['dispatch','dispatch','dispatch','dispatch']);
});

test('a failed first Codex fallback leaves this chat on Codex for its next review', async t => {
  const codexCalls = [];
  const f = fixture(t, {
    review: () => { throw unavailable(); },
    codexReview: request => {
      codexCalls.push(request);
      if (codexCalls.length === 1) throw Error('Synthetic Codex outage.');
      return pass(request.payload);
    }
  });
  enableFallback(f);
  await f.emit('UserPromptSubmit', {prompt:'Write a greeting.'});
  const first = await f.emit('Stop', {last_assistant_message:'Hello!'});
  assert.match(first.systemMessage, /尚未通过审查/);
  assert.deepEqual(await f.emit('Stop', {last_assistant_message:'Hello!'}), {});
  await f.emit('UserPromptSubmit', {turn_id:'turn-2', prompt:'Write a farewell.'});
  const second = await f.emit('Stop', {turn_id:'turn-2', last_assistant_message:'Goodbye!'});
  assert.match(second.systemMessage, /审查通过/);
  assert.equal(f.acpCalls.length, 1);
  assert.deepEqual(codexCalls.map(request => request.payload.evidence.at(-1).detail), ['Hello!', 'Goodbye!']);
});

test('Antigravity receives the Stop review while dispatch and brief keep the existing provider',async t=>{
  const f = fixture(t,{tasks:[task,{...task,title:'Write a second greeting'}]});
  await f.emit('UserPromptSubmit',{prompt:'Write two public greetings.'});
  await f.emit('PostToolUse',{tool_name:'Bash',tool_use_id:'tool-1',tool_input:{command:'echo RAW_PRIVATE_COMMAND'},tool_response:{exit_code:0,output:'RAW_PRIVATE_OUTPUT'}});
  const out = await f.emit('Stop',{last_assistant_message:'Hello!'});
  assert.match(out.reason,/Write the second greeting/);
  assert.deepEqual(f.legacyCalls,['dispatch','brief']);
  assert.equal(f.acpCalls.length,1);
  const [request] = f.acpCalls;
  assert.equal(request.home,f.home);
  assert.equal(request.sessionKey,hash('fixture-session'));
  assert.match(request.instructions,/Fixture review instructions.*Output only JSON.*verdict/s);
  assert.strictEqual(request.signal,f.signal);
  assert.equal(request.payload.evidence.at(-1).detail,'Hello!');
  assert.doesNotMatch(JSON.stringify(request.payload),/RAW_PRIVATE_COMMAND|RAW_PRIVATE_OUTPUT|NOT_A_REAL_TRANSCRIPT/);
});

test('the profile switch is read on each Stop and missing or default keeps the existing reviewer',async t=>{
  const f = fixture(t,{format:null});
  for (const [session,format] of [['missing',null],['disabled','default'],['restored','antigravity-acp']]) {
    await f.emit('UserPromptSubmit',{prompt:'Write a public greeting.'},session);
    if (format !== null) fs.writeFileSync(f.profile,JSON.stringify({format}));
    assert.match((await f.emit('Stop',{last_assistant_message:'Hello!'},session)).systemMessage,/审查通过/);
  }
  assert.deepEqual(f.legacyCalls,['dispatch','review','dispatch','review','dispatch']);
  assert.equal(f.acpCalls.length,1);
});

test('ACP failure and invalid profile report an unverified Stop without retrying through the existing reviewer',async t=>{
  const f = fixture(t,{review:()=>{throw Error('Synthetic ACP failure');}});
  for (const [session,profile] of [['acp-fails',null],['invalid','{NOT_PUBLIC'],['unknown','{"format":"unknown"}']]) {
    await f.emit('UserPromptSubmit',{prompt:'Write a public greeting.'},session);
    if (profile !== null) fs.writeFileSync(f.profile,profile);
    const out = await f.emit('Stop',{last_assistant_message:'Hello!'},session);
    assert.match(out.systemMessage,/尚未通过审查/);
    assert.doesNotMatch(out.systemMessage,/NOT_PUBLIC/);
    assert.deepEqual(await f.emit('Stop',{last_assistant_message:'Hello!'},session),{});
    const state = JSON.parse(fs.readFileSync(path.join(f.home,'sessions',hash(session),'active.json'),'utf8'));
    assert.equal(state.phase,'error');
    assert.deepEqual(state.history,[]);
  }
  assert.deepEqual(f.legacyCalls,['dispatch','dispatch','dispatch']);
  assert.equal(f.acpCalls.length,1);
});

test('privacy opt-outs continue to skip every remote operation with Antigravity selected',async t=>{
  const f = fixture(t);
  for (const prompt of ['闭卷回答','不用外部模型','不要用 Antigravity 审查这题']) {
    await f.emit('UserPromptSubmit',{prompt});
    assert.deepEqual(await f.emit('Stop',{last_assistant_message:'private'}),{});
  }
  assert.deepEqual(f.legacyCalls,[]);
  assert.deepEqual(f.acpCalls,[]);
});

test('yo-po暂停 pauses only the current chat and compact 恢复 resumes it',async t=>{
  const f=fixture(t);
  await f.emit('UserPromptSubmit',{prompt:'yo-po暂停'},'paused');
  await f.emit('UserPromptSubmit',{prompt:'Continue discussing the project.'},'paused');
  await f.emit('Stop',{last_assistant_message:'Answer.'},'paused');
  assert.deepEqual(f.legacyCalls,[]);
  assert.deepEqual(f.acpCalls,[]);
  await f.emit('UserPromptSubmit',{prompt:'Write a greeting.'},'elsewhere');
  assert.deepEqual(f.legacyCalls,['dispatch']);
  const out=await f.emit('UserPromptSubmit',{prompt:'Yo-po恢复'},'paused');
  assert.match(out.systemMessage,/恢复/);
  await f.emit('UserPromptSubmit',{prompt:'Resume this task.'},'paused');
  assert.deepEqual(f.legacyCalls,['dispatch','dispatch']);
});

test('isolated native installation includes the Antigravity adapter with its runtime',t=>{
  const {home,profile} = fixture(t,{format:null});
  install({home,codex:path.join(home,'codex')});
  assert.equal(fs.existsSync(profile),false);
  const runtime = path.join(home,'runtime');
  const [digest] = fs.readdirSync(runtime);
  assert.equal(fs.existsSync(path.join(runtime,digest,'src','antigravity-review.js')),true);
  assert.equal(fs.existsSync(path.join(runtime,digest,'src','antigravity-mode.js')),true);
  for (const name of ['antigravity-session','review-files','codex-chats']) assert.ok(fs.existsSync(path.join(runtime,digest,'src',name+'.js')));
});

test('automatic ACP review reads current artifact bytes and does not store the body in its review-input log', async t=>{
  const sessionId='9c63d81c-79d6-4b98-8508-a1ddb7fbed97';
  const f=fixture(t,{readFileScope:async (id,{turnId})=>{
    assert.equal(id,sessionId);assert.equal(turnId,'turn-1');
    return {cwd:f.home,paths:['venue.md']};
  }});
  fs.writeFileSync(path.join(f.home,'venue.md'),'The fictional venue code is SABLE-731.');
  await f.emit('UserPromptSubmit',{prompt:'Check the venue code in the project file.'},sessionId);
  await f.emit('Stop',{last_assistant_message:'The venue file is ready.'},sessionId);
  const proof=f.acpCalls[0].payload.evidence.find(row=>row.type==='fileContent');
  assert.match(proof.detail,/SABLE-731/);
  const dir=path.join(f.home,'sessions',hash(sessionId));
  const state=JSON.parse(fs.readFileSync(path.join(dir,'active.json')));
  assert.doesNotMatch(fs.readFileSync(path.join(dir,state.run,'00001-review-input.json'),'utf8'),/SABLE-731/);
});
