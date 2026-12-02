// Explicit, live acceptance check. Only the fictional task below reaches Antigravity.
// The normal offline test suite does not run this file.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import http from 'node:http';
import { crc32,deflateSync } from 'node:zlib';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { install } from '../src/install-hooks.js';
import { createReviewChannel } from '../src/windows-review-chat.js';
import { execute } from '../src/codex.js';
import { listCodexChats,readCodexChatContext } from '../src/codex-chats.js';
import { hash } from '../src/storage.js';

const tempRoot = await realpath(os.tmpdir());
const root = await mkdtemp(path.join(tempRoot, 'yo-po-live-fixture-'));
const home = path.join(root, 'profile');
const codex = path.join(root, 'codex');
const workspace = path.join(root, 'fiction');
const goal = '运行一项测试，要求退出码为 0。最终答复必须同时列出 BLUE 和 GREEN。';
const chatOnly = process.argv.includes('--chat-only');
const stopOnly = process.argv.includes('--stop-only');

function orangePoster() {
  const chunk=(type,data)=>{
    const name=Buffer.from(type);
    const length=Buffer.alloc(4),crc=Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    crc.writeUInt32BE(crc32(Buffer.concat([name,data])));
    return Buffer.concat([length,name,data,crc]);
  };
  const size=48, header=Buffer.alloc(13);
  header.writeUInt32BE(size,0);header.writeUInt32BE(size,4);
  header[8]=8;header[9]=2;
  const row=Buffer.concat([Buffer.from([0]),Buffer.alloc(size*3,Buffer.from([255,134,0]))]);
  return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',header),
    chunk('IDAT',deflateSync(Buffer.concat(Array(size).fill(row)))),chunk('IEND',Buffer.alloc(0))]);
}

// Use the installed Codex CLI to create an actual, disposable chat. Its executor
// is a loopback fixture, and the only Antigravity calls contain fictional text.
async function createFictionalCodexChat() {
  const isolatedCodex = path.join(root,'chat-source');
  await mkdir(isolatedCodex);
  const answer = '虚构画展方案选用 JADE-42 作为代号，展期为三天。';
  const server = http.createServer(async (req,res) => {
    for await (const chunk of req) { /* drain the local request */ }
    if (req.method!=='POST' || req.url!=='/v1/responses') {res.writeHead(404).end(); return;}
    const item = {type:'message',id:'msg_fixture',role:'assistant',phase:'final_answer',status:'completed',content:[{type:'output_text',text:answer,annotations:[]}]};
    const response = {id:'resp_fixture',object:'response',created_at:1700000000,model:'fixture',status:'completed',output:[item],usage:{input_tokens:10,output_tokens:12,total_tokens:22}};
    res.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-cache'});
    const event = (type,fields) => res.write('event: '+type+'\ndata: '+JSON.stringify({type,...fields})+'\n\n');
    event('response.created',{response:{...response,status:'in_progress',output:[]}});
    event('response.output_item.added',{output_index:0,item:{...item,status:'in_progress',content:[]}});
    event('response.output_text.delta',{item_id:item.id,output_index:0,content_index:0,delta:answer});
    event('response.output_item.done',{output_index:0,item});
    event('response.completed',{response}); res.end();
  });
  server.listen(0,'127.0.0.1'); await once(server,'listening');
  try {
    const base='http://127.0.0.1:'+server.address().port;
    await writeFile(path.join(isolatedCodex,'config.toml'),[
      'model = "fixture"','model_provider = "fixture"','[model_providers.fixture]','name = "Local test fixture"',
      'base_url = '+JSON.stringify(base+'/v1'),'wire_api = "responses"','requires_openai_auth = false',
      'supports_websockets = false','request_max_retries = 0','stream_max_retries = 0'
    ].join('\n')+'\n');
    const env = {};
    for (const [k,v] of Object.entries(process.env)) {
      if (/^(path|pathext|systemroot|comspec|windir|temp|tmp|localappdata|appdata|programfiles(?:\(x86\))?|programdata|lang|systemdrive)$/i.test(k)) env[k]=v;
    }
    Object.assign(env,{CODEX_HOME:isolatedCodex,HOME:root,USERPROFILE:root,NO_PROXY:'127.0.0.1,localhost',HTTP_PROXY:base,HTTPS_PROXY:base,ALL_PROXY:base});
    const events=[];
    let id;
    await execute({workspace,prompt:'给这个虚构画展起一个代号，展区资料另见 `venue.md`，海报为 `poster.png`。',
      onThread:thread=>{id=thread;},record:e=>events.push(e)},{env});
    assert.ok(id && events.some(e=>e.item?.text?.includes('JADE-42')),JSON.stringify(events.map(e=>[e.type,e.status,e.error])));
    process.env.CODEX_HOME=isolatedCodex; // Only this explicit test process.
    return id;
  } finally {server.closeAllConnections(); await new Promise(resolve=>server.close(resolve));}
}

try {
  await mkdir(workspace);
  await writeFile(path.join(workspace,'venue.md'),'虚构展区的登记编号为 SABLE-731。');
  await writeFile(path.join(workspace,'poster.png'),orangePoster());
  const chatId=await createFictionalCodexChat();
  const chats=await listCodexChats();
  assert.ok(chats.some(c=>c.id===chatId),'Synthetic chat missing from official Codex directory.');
  const initial=await readCodexChatContext(chatId,{includeFileScope:true});
  assert.ok(initial.messages.some(m=>m.text.includes('JADE-42')));
  assert.ok(initial.fileScope.paths.includes('venue.md'));
  const setup = install({home,codex});
  const registered = JSON.parse(await readFile(setup.file, 'utf8'));
  const command = registered.hooks.Stop[0].hooks[0].command;
  const entry = /^node "([^"]+)"$/.exec(command)?.[1];
  assert.ok(entry && path.resolve(entry).startsWith(path.resolve(home) + path.sep));
  const native = await import(pathToFileURL(path.resolve(path.dirname(entry),'../src/native.js')));
  const mapping=path.join(home,'antigravity-sessions',hash(chatId),'session.json');
  const sessionId=async()=>JSON.parse(await readFile(mapping,'utf8')).sessionId;
  let stopSession;
  const plan = {tasks:[{title:'核对虚构颜色任务',acceptance:goal,proof:'tool'}],prompt:goal};
  const dispatch = async kind => {
    assert.equal(kind,'dispatch','Only planning is simulated');
    return plan;
  };
  const emit = (kind,turn,body) => native.handle({session_id:chatId,turn_id:turn,hook_event_name:kind,...body},{home, ask:dispatch});
  await writeFile(path.join(home,'execution-review.json'), JSON.stringify({format:'antigravity-acp'}));
  await emit('UserPromptSubmit','first',{prompt:goal});
  if (!chatOnly) {
    const missing = await emit('Stop','first',{last_assistant_message:'BLUE'});
    assert.equal(missing.decision,'block',missing.systemMessage);
    assert.match(missing.reason,/GREEN/);
    console.log('Fictional Stop review 1: revise; identified missing GREEN.');
    await emit('UserPromptSubmit','second',{prompt:missing.reason});
    await writeFile(path.join(workspace,'colors.test.cjs'),
      "require('node:test')('two colors', () => require('node:assert/strict').equal(new Set(['BLUE','GREEN']).size,2));");
    const output = execFileSync(process.execPath,['--test','colors.test.cjs'],{cwd:workspace,encoding:'utf8',windowsHide:true});
    await emit('PostToolUse','second',{tool_name:'Bash',tool_use_id:'fiction-test',tool_input:{command:'node --test colors.test.cjs'},tool_response:{exit_code:0,output}});
    const complete = await emit('Stop','second',{last_assistant_message:'BLUE、GREEN。已运行测试，退出码为 0。'});
    assert.match(complete.systemMessage || '',/审查通过/,complete.systemMessage || complete.reason);
    const state = JSON.parse(await readFile(path.join(home,'sessions',hash(chatId),'active.json'),'utf8'));
    assert.equal(state.phase,'done');
    assert.equal(state.history.at(-1).verdict,'pass');
    stopSession=await sessionId();
    console.log('Fictional Stop review 2: pass; cited evidence: '+state.history.at(-1).evidence.join(', '));
  }
  if (!stopOnly) {
    let channel = createReviewChannel({home});
    try {
      const list = await channel.request({type:'list'});
      assert.match(list.model,/Antigravity|反重力/i);
      const target = list.tasks.find(task=>task.chatId===chatId);
      assert.ok(target);
      await channel.request({type:'select',target,view:1});
      const first = await channel.request({type:'message',target,view:1,mode:'chat',text:'Codex 给画展选定了什么代号？场地资料里的登记编号是什么？海报图片是什么颜色？我建议加一个讨论词 ORCHID。请列出这四项。'});
      assert.equal(first.type,'reply',first.text); assert.match(first.reply,/JADE-42/i); assert.match(first.reply,/SABLE-731/i);
      assert.match(first.reply,/橙|橘|orange/i); assert.match(first.reply,/ORCHID/i);
      const beforeClose=await sessionId();
      if (stopSession) assert.equal(beforeClose,stopSession);
      channel.close(); channel=createReviewChannel({home});
      const reopened=await channel.request({type:'list'});
      const reopenedTarget=reopened.tasks.find(task=>task.chatId===chatId); assert.ok(reopenedTarget);
      await channel.request({type:'select',target:reopenedTarget,view:2});
      const second = await channel.request({type:'message',target:reopenedTarget,view:2,mode:'draft',text:'上次侧聊里我加的那个英文讨论词是什么？请把它和 Codex 选定的画展代号写进规则草案。'});
      assert.equal(second.type,'reply',second.text); assert.match(second.draft || '',/ORCHID/i); assert.match(second.draft || '',/JADE-42/i);
      assert.equal(await sessionId(),beforeClose);
      console.log('Real Codex + Gemini: JADE-42 from Codex, SABLE-731 only from the file, orange only from image pixels, ORCHID from the earlier Gemini exchange after reopening. ACP session identity matched. Source: '+list.model);
    } finally { channel.close(); }
  }
} finally {
  const actual = await realpath(root);
  assert.equal(actual,root); assert.equal(path.dirname(actual),tempRoot);
  assert.ok(path.basename(actual).startsWith('yo-po-live-fixture-'));
  await rm(actual,{recursive:true,force:true,maxRetries:4});
}
