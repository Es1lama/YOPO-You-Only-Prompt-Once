import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { install } from '../src/install-hooks.js';
import { handle } from '../src/native.js';
import { storeProvider } from '../src/provider.js';
import { hash } from '../src/storage.js';

test('dedicated Antigravity window sends to ACP even without a profile or with a different saved reviewer',async t=>{
  const {createReviewChannel}=await import('../src/windows-review-chat.js');
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'yopo-shortcut-'));
  t.after(()=>fs.rmSync(tmp,{recursive:true,force:true,maxRetries:5}));
  for (const configured of [false,true]) {
    const home=path.join(tmp,configured ? 'configured' : 'fresh');
    if (configured) {
      storeProvider(home,{format:'codex',model:'fixture-codex',effort:'high'});
      fs.writeFileSync(path.join(home,'execution-review.json'),'{"format":"default"}');
    }
    const before=configured ? fs.readFileSync(path.join(home,'provider.json'),'utf8') : null;
    const target={chatId:'fixture-chat'};
    let prompts=0;
    const channel=createReviewChannel({home,forceAntigravity:true,
      loadChats:async()=>[{id:target.chatId,title:'Fixture',updatedAt:'2026-01-01T00:00:00Z'}],
      readChatContext:async()=>({messages:[],truncated:false}),
      antigravityReview:async({payload,sessionKey})=>{
        prompts++;
        assert.equal(sessionKey,hash(target.chatId));
        assert.deepEqual(payload.messages,[{role:'user',text:'Fixture question.'}]);
        return {reply:'Fixture ACP answer.'};
      }});
    t.after(()=>channel.close());
    const info=await channel.request({type:'list'});
    assert.equal(info.sharesSelectedChat,true);
    assert.match(info.model,/Antigravity/);
    await channel.request({type:'select',target});
    assert.equal(prompts,0);
    assert.equal(fs.existsSync(home),configured);
    const result=await channel.request({type:'message',target,text:'Fixture question.'});
    assert.equal(result.reply,'Fixture ACP answer.');
    assert.equal(prompts,1);
    assert.equal(configured ? fs.readFileSync(path.join(home,'provider.json'),'utf8') : null,before);
    assert.equal(fs.existsSync(path.join(home,'execution-review.json')),configured);
    if (configured) assert.equal(fs.readFileSync(path.join(home,'execution-review.json'),'utf8'),'{"format":"default"}');
  }
});

test('installed hooks stay in their own profile; real window protocol uses that saved reviewer without sending Codex material',async t=>{
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'yopo-window-')),home=path.join(tmp,'isolated'), wrong=path.join(tmp,'must-not-use');
  t.after(()=>fs.rmSync(tmp,{recursive:true,force:true,maxRetries:5}));
  const requests=[];
  const server=http.createServer(async(req,res)=>{
    let bytes='';for await(const b of req)bytes+=b;
    const body=JSON.parse(bytes);requests.push(body);
    assert.equal(body.model,'preview-fixture');assert.equal(req.headers.authorization,'Bearer FAKE-local');
    const p=JSON.parse(body.messages[1].content);
    const result=p.messages ? {reply:'先看证据。',draft:'测试模型草案。'} :
      p.evidence ? {verdict:'pass',reason:'verified',gaps:[],evidence:[p.evidence.at(-1).id],nextPrompt:''} :
      {tasks:[{title:'Do it',acceptance:'written answer',proof:'answer'}],prompt:'Respond.'};
    res.end(JSON.stringify({choices:[{finish_reason:'stop',message:{content:JSON.stringify(result)}}]}));
  });
  server.listen(0,'127.0.0.1'); await once(server,'listening');
  t.after(()=>{server.closeAllConnections();return new Promise(r=>server.close(r));});
  storeProvider(home,{key:'FAKE-local',model:'preview-fixture',format:'openai',base:'http://127.0.0.1:'+server.address().port+'/v1'});
  install({home,codex:path.join(tmp,'codex')});
  const runtime=path.join(home,'runtime'),hook=path.join(runtime,fs.readdirSync(runtime)[0],'bin','codex-hook.js');
  async function invoke(kind,extra){
    const disabledEnv=Object.fromEntries(Object.entries(process.env).filter(([k])=>!/^(YOPO_|GEMINI_|GOOGLE_API_KEY$)/i.test(k)));
    const profile=path.join(tmp,'fake-os-profile');
    const child=spawn(process.execPath,[hook],{env:{...disabledEnv,HOME:profile,USERPROFILE:profile,YOPO_HOME:wrong},windowsHide:true,stdio:['pipe','pipe','pipe']});
    const end=once(child,'close');child.stdout.setEncoding('utf8');let out='';child.stdout.on('data',s=>out+=s);
    child.stdin.end(JSON.stringify({hook_event_name:kind,session_id:'invisible-id',turn_id:'1',...extra}));
    assert.equal((await end)[0],0);return JSON.parse(out);
  }
  const dispatch=await invoke('UserPromptSubmit',{prompt:'Chinese goal 绝不能自动发到旁聊。'});
  assert.ok(dispatch.hookSpecificOutput,'the copied hook must find the preview provider, not fall back to home');
  const {createReviewChannel}=await import('../src/windows-review-chat.js');
  const channel=createReviewChannel({home,loadChats:async()=>[]});
  const list=await channel.request({type:'list'});
  assert.equal(list.tasks.length,1);assert.match(list.model,/preview-fixture/);const target=list.tasks[0];
  await channel.request({type:'select',target,view:2});
  const answer=await channel.request({type:'message',target,view:2,text:'消息甲'});assert.equal(answer.draft,'测试模型草案。');
  assert.equal(answer.view,2);assert.equal(requests.length,2);
  assert.doesNotMatch(JSON.stringify(requests[1]),/绝不能自动发到旁聊|invisible-id|FAKE-local/);
  const applied=await channel.request({type:'apply',target,view:2,text:'亲自编辑：核对断行。'});assert.equal(applied.revision,1);assert.equal(requests.length,2);
  const stop=await invoke('Stop',{last_assistant_message:'你好。'});assert.match(stop.systemMessage,/通过/);
  const last=JSON.parse(requests.at(-1).messages[1].content);assert.equal(last.taskReviewRule.text,'亲自编辑：核对断行。');
  assert.doesNotMatch(JSON.stringify(last),/消息甲|测试模型草案/);
  assert.deepEqual(fs.existsSync(wrong)?fs.readdirSync(wrong):[],[],'unexpected writes in the ambient profile');
  channel.close();
});

test('an explicit window provider keeps the normal task catalog and sends chat through the separate provider',async t=>{
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'yopo-window-provider-'));
  const home=path.join(tmp,'normal'),providerHome=path.join(tmp,'reviewer');
  t.after(()=>fs.rmSync(tmp,{recursive:true,force:true,maxRetries:5}));
  const requests=[];
  const server=http.createServer(async(req,res)=>{
    let bytes='';
    for await(const chunk of req) bytes+=chunk;
    requests.push({model:JSON.parse(bytes).model,authorization:req.headers.authorization});
    res.end(JSON.stringify({choices:[{finish_reason:'stop',message:{content:JSON.stringify({reply:'Reply from the loopback reviewer.'})}}]}));
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.closeAllConnections();return new Promise(resolve=>server.close(resolve));});
  const base='http://127.0.0.1:'+server.address().port+'/v1';
  storeProvider(home,{key:'FAKE-normal',model:'normal-model',format:'openai',base});
  storeProvider(providerHome,{key:'FAKE-window',model:'window-model',format:'openai',base});
  await handle({hook_event_name:'UserPromptSubmit',session_id:'normal-task',turn_id:'1',prompt:'Review this normal task.'},{
    home,ask:async()=>({tasks:[{title:'Do it',acceptance:'written answer',proof:'answer'}],prompt:'Respond.'})
  });

  const {createReviewChannel}=await import('../src/windows-review-chat.js');
  const channel=createReviewChannel({home,providerHome,loadChats:async()=>[]});
  t.after(()=>channel.close());
  const list=await channel.request({type:'list'});
  assert.equal(list.tasks.length,1);
  const [target]=list.tasks;
  assert.equal((await channel.request({type:'select',target})).canApply,true);
  const reply=await channel.request({type:'message',target,text:'Check the acceptance criteria.'});
  assert.equal(reply.reply,'Reply from the loopback reviewer.');
  assert.deepEqual(requests,[{model:'window-model',authorization:'Bearer FAKE-window'}]);
  assert.match(list.model,/^window-model · /);
});

test('refresh discovers a new window and keeps the previous catalog usable after a lookup error',async t=>{
  const {createReviewChannel}=await import('../src/windows-review-chat.js');
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'yopo-chat-catalog-'));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const old={id:'0171fbb8-42fb-701c-89be-22e15450548c',title:'Earlier chat',updatedAt:'2026-01-01T00:00:00Z',archived:true};
  const fresh={id:'0171fbb8-4381-7498-8edb-5af91dcad373',title:'New window',updatedAt:'2026-01-02T00:00:00Z',archived:false};
  let calls=0;
  const channel=createReviewChannel({home,loadChats:async()=>{
    calls++;
    if(calls===1)return [old];
    if(calls===2)return [fresh,old];
    throw Error('Fixture lookup error');
  }});
  t.after(()=>channel.close());
  const list=()=>channel.request({type:'list'});
  assert.deepEqual((await list()).tasks.map(r=>r.chatId),[old.id]);
  const [a,b]=await Promise.all([list(),list()]);
  assert.deepEqual(a.tasks.map(r=>r.chatId),[fresh.id,old.id]);
  assert.deepEqual(b.tasks,a.tasks);
  const unavailable=await list();
  assert.ok(unavailable.notice);
  assert.deepEqual(unavailable.tasks,a.tasks);
  const selection=await channel.request({type:'select',target:{chatId:fresh.id},view:2});
  assert.equal(selection.type,'selected');
  assert.equal(selection.canApply,false);
});

test('the ACP review-chat window discusses several turns and applies only the edited rule to its selected live run',async t=>{
  const {createReviewChannel}=await import('../src/windows-review-chat.js');
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'yopo-window-acp-'));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true,maxRetries:5}));
  storeProvider(home,{format:'openai',key:'FAKE-fallback',model:'fixture-fallback',base:'http://127.0.0.1:1/v1'});
  fs.writeFileSync(path.join(home,'execution-review.json'),JSON.stringify({format:'antigravity-acp'}));
  const active={id:'0171fbb8-42fb-701c-89be-22e15450548c',title:'PRIVATE_ACTIVE_TITLE',updatedAt:'2026-01-01T00:00:00Z'};
  const ordinary={id:'0171fbb8-4381-7498-8edb-5af91dcad373',title:'PRIVATE_OTHER_TITLE',updatedAt:'2026-01-02T00:00:00Z'};
  const event={session_id:active.id,turn_id:'1'};
  await handle({...event,hook_event_name:'UserPromptSubmit',prompt:'PRIVATE_TASK_GOAL'},{home,
    ask:async()=>({tasks:[{title:'Do it',acceptance:'written answer',proof:'answer'}],prompt:'Respond.'})});

  const calls=[], reads=[];
  const activeContext={messages:[{role:'user',text:'对照文档核对厘米和英寸。'},{role:'assistant',text:'拟逐项检查尺寸。'}],truncated:true,
    fileScope:{cwd:home,paths:['measurements.md']}};
  fs.writeFileSync(path.join(home,'measurements.md'),'1 in = 2.54 cm');
  const screenshot=path.join(home,'sample.png');
  const otherScreenshot=path.join(home,'first.png');
  const imageData='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jP1sAAAAASUVORK5CYII=';
  const otherImageData='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/n3kAAAAASUVORK5CYII=';
  fs.writeFileSync(screenshot,Buffer.from(imageData,'base64'));
  fs.writeFileSync(otherScreenshot,Buffer.from(otherImageData,'base64'));
  const ordinaryContext={messages:[{role:'user',text:'先讨论桌面工具的方案。'}],truncated:false};
  const antigravityReview=async request=>{
    calls.push(request);
    return request.payload.mode==='draft' ? {reply:'可以核对换算。',draft:'建议核对文中单位。'} : {reply:'需要哪些证据？',draft:null};
  };
  const channel=createReviewChannel({home,antigravityReview,loadChats:async()=>[active,ordinary],
    readChatContext:async (id,{signal,includeFileScope})=>{
      reads.push(id);
      assert.ok(signal instanceof AbortSignal);
      assert.equal(includeFileScope,true);
      return id===active.id ? activeContext : ordinaryContext;
    }});
  t.after(()=>channel.close());
  const directory=await channel.request({type:'list'});
  assert.match(directory.model,/Gemini.*Antigravity/);
  assert.doesNotMatch(directory.model,/Codex|Astra|fixture-fallback/);
  assert.equal(directory.sharesSelectedChat,true);
  const task=directory.tasks.find(row=>row.chatId===active.id);
  const plain=directory.tasks.find(row=>row.chatId===ordinary.id);
  assert.ok(task?.run && plain);

  const forgedTask={...task,chatId:ordinary.id};
  assert.equal((await channel.request({type:'select',target:forgedTask})).canApply,true);
  assert.deepEqual(reads,[],'listing and selecting must not read chat text');
  const message=(target,text,mode,selectedFiles)=>channel.request({type:'message',target,text,mode,selectedFiles});
  assert.equal((await message(forgedTask,'这次核对哪个单位？')).reply,'需要哪些证据？');
  const draft=await message(task,'根据前面谈的单位整理成草案。','draft',[screenshot,otherScreenshot]);
  assert.equal(draft.draft,'建议核对文中单位。');
  assert.deepEqual(calls[1].payload,{mode:'draft',codexContext:{status:'truncated',messages:activeContext.messages},
    workspaceFiles:{files:[{name:'measurements.md',text:'1 in = 2.54 cm',truncated:false}],omitted:[],images:[
      {name:'sample.png',mimeType:'image/png',position:1},{name:'first.png',mimeType:'image/png',position:2}
    ]},messages:[
    {role:'user',text:'根据前面谈的单位整理成草案。'}
  ]});
  assert.deepEqual(calls[1].images,[{name:'sample.png',mimeType:'image/png',data:imageData},
    {name:'first.png',mimeType:'image/png',data:otherImageData}]);
  assert.deepEqual(draft.workspaceFileStatus,{textCount:1,imageCount:2,truncated:[],omitted:[]});
  assert.match(calls[1].instructions,/"reply".*"draft"/);
  assert.ok(calls[1].signal instanceof AbortSignal);
  assert.equal(draft.codexContextStatus,'truncated');
  assert.equal(calls[0].home,home);
  assert.equal(calls[0].sessionKey,hash(active.id));
  assert.equal(calls[1].sessionKey,calls[0].sessionKey);
  const rule=path.join(home,'sessions',task.session,task.run,'review-rule.json');
  assert.equal(fs.existsSync(rule),false);
  const applied=await channel.request({type:'apply',target:task,text:'我确认：核对厘米换英寸。'});
  assert.equal(applied.revision,1);
  assert.equal(JSON.parse(fs.readFileSync(rule,'utf8')).text,'我确认：核对厘米换英寸。');
  assert.equal(calls.length,2);

  assert.equal((await channel.request({type:'select',target:plain})).canApply,false);
  const plainReply=await message(plain,'普通聊天里的问题。');
  assert.equal(plainReply.reply,'需要哪些证据？');
  assert.equal(plainReply.codexContextStatus,'included');
  assert.deepEqual(calls[2].payload,{mode:'chat',codexContext:{status:'included',messages:ordinaryContext.messages},
    workspaceFiles:{files:[],omitted:[],images:[]},messages:[{role:'user',text:'普通聊天里的问题。'}]});
  assert.equal(calls[2].sessionKey,hash(ordinary.id));
  assert.deepEqual(reads,[active.id,active.id,ordinary.id]);
  assert.equal((await channel.request({type:'apply',target:plain,text:'不可写回'})).code,'CHAT_ONLY');
  for (const {payload} of calls) assert.doesNotMatch(JSON.stringify(payload),/PRIVATE_|0171fbb8|我确认/);

  let reviewed;
  const stopped=await handle({...event,hook_event_name:'Stop',last_assistant_message:'已写出结果。'},{home,
    ask:async()=>assert.fail('ACP review must not fall back to Codex'),
    antigravityReview:async ({home:stopHome,sessionKey,payload})=>{
      assert.equal(stopHome,calls[0].home);
      assert.equal(sessionKey,calls[0].sessionKey);
      reviewed=payload;
      return {verdict:'pass',reason:'verified',gaps:[],evidence:[payload.evidence.at(-1).id],nextPrompt:''};
    }});
  assert.match(stopped.systemMessage,/通过/);
  assert.equal(reviewed.taskReviewRule.text,'我确认：核对厘米换英寸。');
  assert.doesNotMatch(JSON.stringify(reviewed),/建议核对文中单位|普通聊天里的问题/);
});

test('changing the selected chat aborts its ACP turn and ACP errors do not use the saved provider',async t=>{
  const {createReviewChannel}=await import('../src/windows-review-chat.js');
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'yopo-window-acp-abort-'));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true,maxRetries:5}));
  storeProvider(home,{format:'openai',key:'FAKE-fallback',model:'fixture-fallback',base:'http://127.0.0.1:1/v1'});
  fs.writeFileSync(path.join(home,'execution-review.json'),JSON.stringify({format:'antigravity-acp'}));
  const a={chatId:'a'},b={chatId:'b'}, started=Promise.withResolvers();
  const received=[];
  const channel=createReviewChannel({home,loadChats:async()=>[a,b].map(({chatId})=>({id:chatId,updatedAt:'2026-01-01T00:00:00Z'})),
    readChatContext:async()=>({messages:[],truncated:false}),
    antigravityReview:({payload,signal})=>{
      received.push(payload);
      if (received.length===1) return new Promise((_resolve,reject)=>{
        signal.addEventListener('abort',()=>reject(Error('Cancelled ACP fixture.')),{once:true});
        started.resolve(signal);
      });
      throw Error('ACP has no model available.');
    }});
  t.after(()=>channel.close());
  await channel.request({type:'list'});
  await channel.request({type:'select',target:a,view:1});
  const previous=channel.request({type:'message',target:a,view:1,text:'First selection.'});
  const signal=await Promise.race([started.promise,previous.then(result=>assert.fail(result.text))]);
  await channel.request({type:'select',target:b,view:2});
  assert.equal(signal.aborted,true);
  assert.deepEqual(await previous,{type:'error',operation:'message',view:1,code:'',text:'Cancelled ACP fixture.'});
  const failure=await channel.request({type:'message',target:b,view:2,text:'Second selection.'});
  assert.equal(failure.text,'ACP has no model available.');
  assert.deepEqual(received[1].messages,[{role:'user',text:'Second selection.'}]);
});

test('only ACP can load selected context, and unavailable context cannot silently start an ACP review',async t=>{
  const {createReviewChannel}=await import('../src/windows-review-chat.js');
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'yopo-window-context-'));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  fs.writeFileSync(path.join(home,'execution-review.json'),JSON.stringify({format:'antigravity-acp'}));
  const chatId='0171fbb8-4381-7498-8edb-5af91dcad373', localId='task-not-listed-by-codex';
  await handle({session_id:localId,turn_id:'1',hook_event_name:'UserPromptSubmit',prompt:'LOCAL_TASK_PRIVATE_GOAL'},{home,
    ask:async()=>({tasks:[{title:'Do it',acceptance:'written answer',proof:'answer'}],prompt:'Respond.'})});
  const directory=[{id:chatId,title:'Listed chat',updatedAt:'2026-01-02T00:00:00Z'}];
  const reads=[], requests=[];
  let fail=true;
  const channel=createReviewChannel({home,loadChats:async()=>directory,
    readChatContext:async id=>{
      reads.push(id);
      if (fail) throw Error('LOCAL_PATH_PRIVATE');
      return {messages:[],truncated:false};
    },antigravityReview:async request=>{
      requests.push(request);
      return {reply:'继续讨论。'};
    }});
  t.after(()=>channel.close());
  const {tasks:[unlinked,known]}=await channel.request({type:'list'});
  await channel.request({type:'select',target:known});
  const send=target=>channel.request({type:'message',target,text:'讨论这个方案。'});
  const failed=await send(known);
  assert.equal(failed.code,'CONTEXT_UNAVAILABLE');
  assert.doesNotMatch(failed.text,/LOCAL_PATH_PRIVATE/);
  assert.equal(requests.length,0);
  fail=false;
  assert.equal((await send(known)).codexContextStatus,'empty');
  assert.deepEqual(requests.at(-1).payload.codexContext,{status:'empty',messages:[]});
  const forged={...unlinked,chatId};
  await channel.request({type:'select',target:forged});
  assert.equal((await send(forged)).codexContextStatus,'unlinked');
  assert.deepEqual(requests.at(-1).payload.codexContext,{status:'unlinked',messages:[]});
  assert.equal(requests.at(-1).sessionKey,hash(localId));
  assert.deepEqual(reads,[chatId,chatId]);
  assert.doesNotMatch(JSON.stringify(requests.map(r=>r.payload)),/LOCAL_TASK_PRIVATE_GOAL/);

  const alternate=createReviewChannel({home,loadChats:async()=>directory,
    readChatContext:async()=>assert.fail('Alternate provider must not read Codex context'),
    ask:async(_kind,_guide,payload)=>{
      assert.deepEqual(payload,{mode:'chat',messages:[{role:'user',text:'仅发送本窗口文字。'}]});
      return {reply:'本机模拟。'};
    }});
  t.after(()=>alternate.close());
  assert.equal((await alternate.request({type:'list'})).sharesSelectedChat,false);
  await alternate.request({type:'select',target:known});
  assert.equal((await alternate.request({type:'message',target:known,text:'仅发送本窗口文字。',selectedFiles:[path.join(home,'private.md')]})).reply,'本机模拟。');
});

test('selection cancels a context lookup before it can invoke ACP',async t=>{
  const {createReviewChannel}=await import('../src/windows-review-chat.js');
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'yopo-context-switch-'));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  fs.writeFileSync(path.join(home,'execution-review.json'),JSON.stringify({format:'antigravity-acp'}));
  const ids=['0171fbb8-42fb-701c-89be-22e15450548c','0171fbb8-4381-7498-8edb-5af91dcad373'];
  const began=Promise.withResolvers(), finish=Promise.withResolvers();
  const channel=createReviewChannel({home,loadChats:async()=>ids.map(id=>({id,updatedAt:'2026-01-01T00:00:00Z'})),
    readChatContext:async(id,{signal})=>{
      began.resolve({id,signal});
      return finish.promise;
    },antigravityReview:async()=>assert.fail('Cancelled context must never reach the reviewer')});
  t.after(()=>channel.close());
  await channel.request({type:'list'});
  await channel.request({type:'select',view:1,target:{chatId:ids[0]}});
  const turn=channel.request({type:'message',view:1,target:{chatId:ids[0]},text:'First chat only'});
  const {id,signal}=await Promise.race([began.promise,turn.then(()=>assert.fail('No selected context lookup'))]);
  assert.equal(id,ids[0]);
  await channel.request({type:'select',view:2,target:{chatId:ids[1]}});
  assert.equal(signal.aborted,true);
  await channel.request({type:'select',view:3,target:{chatId:ids[0]}});
  const staleFrame=await channel.request({type:'message',view:1,target:{chatId:ids[0]},text:'Old window request'});
  assert.equal(staleFrame.code,'STALE_VIEW');
  finish.resolve({messages:[{role:'user',text:'Previous chat only'}],truncated:false});
  assert.equal((await turn).code,'STALE_CHAT');
});

test('the paused chat window reads the selected Codex RPC history before sending its text to ACP',async t=>{
  const {createReviewChannel}=await import('../src/windows-review-chat.js');
  const {listCodexChats,readCodexChatContext}=await import('../src/codex-chats.js');
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'yopo-window-rpc-history-'));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true,maxRetries:5}));
  fs.writeFileSync(path.join(home,'execution-review.json'),JSON.stringify({format:'antigravity-acp'}));
  const events=path.join(home,'fixture-rpc.jsonl');
  const chosen='0171fbb8-42fb-701c-89be-22e15450548c', foreign='0171fbb8-4381-7498-8edb-5af91dcad373';
  await handle({session_id:chosen,turn_id:'1',hook_event_name:'UserPromptSubmit',prompt:'Yo-po 暂停'},{home});
  const launch=[process.execPath,['-e',`
    const fs = require('node:fs');
    const input = require('node:readline').createInterface({input: process.stdin});
    input.on('line', line => {
      const {id,method,params}=JSON.parse(line);
      const reply=result=>process.stdout.write(JSON.stringify({id,result})+'\\n');
      const threads=${JSON.stringify([chosen,foreign].map(id=>({id,source:'vscode',updatedAt:1730831111,historyMode:'paginated'})))};
      fs.appendFileSync(${JSON.stringify(events)},JSON.stringify({method,threadId:params?.threadId})+'\\n');
      if (method==='initialize') return reply({});
      if (method==='initialized') return;
      if (method==='thread/list') return reply({data:params.archived?[]:threads,nextCursor:null});
      if (params.threadId!==threads[0].id) return process.exit(42);
      if (method==='thread/read' && params.includeTurns===false) return reply({thread:threads[0]});
      if (method==='thread/turns/list') return reply({data:[{itemsView:'full',items:[
        {type:'userMessage',content:[{type:'text',text:'想比较两种桌面布局。'}]},
        {type:'commandExecution',command:'DO_NOT_FORWARD_LOCAL_TOOL'},
        {type:'agentMessage',phase:'final_answer',text:'第一种布局是左右分栏。'}
      ]}],nextCursor:null});
      process.exit(43);
    });
  `,'--']];
  const rpcRequests=()=>fs.readFileSync(events,'utf8').trim().split('\n').map(line=>JSON.parse(line));
  const channel=createReviewChannel({home,loadChats:options=>listCodexChats({...options,launch}),
    readChatContext:(id,options)=>readCodexChatContext(id,{...options,launch}),
    antigravityReview:async ({sessionKey,payload})=>{
      assert.equal(sessionKey,hash(chosen));
      assert.deepEqual(payload.codexContext,{status:'included',messages:[
        {role:'user',text:'想比较两种桌面布局。'},
        {role:'assistant',text:'第一种布局是左右分栏。'}
      ]});
      return {reply:'我们可以讨论左右分栏的优点。'};
    }});
  t.after(()=>channel.close());
  const list=await channel.request({type:'list'});
  const target=list.tasks.find(row=>row.chatId===chosen);
  assert.ok(target && list.tasks.some(row=>row.chatId===foreign));
  assert.equal((await channel.request({type:'select',target})).canApply,false);
  assert.deepEqual(rpcRequests().filter(r=>r.threadId),[]);
  const result=await channel.request({type:'message',target,text:'先说第一种布局的优点。'});
  assert.equal(result.reply,'我们可以讨论左右分栏的优点。');
  assert.deepEqual(rpcRequests().filter(r=>r.threadId),[
    {method:'thread/read',threadId:chosen},{method:'thread/turns/list',threadId:chosen}
  ]);
});
