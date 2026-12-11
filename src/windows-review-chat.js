import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { createReviewDesk } from './review-chat.js';
import { listCodexChats } from './codex-chats.js';
import { savedProvider, userDir } from './provider.js';
import { envConnection } from './gemini.js';

function modelInfo(home, desk) {
  try {
    if (desk.usesAntigravity()) return {model:'Gemini · 官方 Antigravity（ACP）',sharesSelectedChat:true};
    const saved=savedProvider(home), env=envConnection(), cfg=saved || (env.key && env.model ? env : null);
    if (!cfg) return {model:'尚未配置审查接口',sharesSelectedChat:false};
    const model=cfg.format==='codex' ? cfg.model+' / '+cfg.effort+' · 本机 Codex' :
      cfg.model+' · '+(cfg.base?new URL(cfg.base).host:'generativelanguage.googleapis.com');
    return {model,sharesSelectedChat:false};
  } catch { return {model:'审查接口配置无法读取',sharesSelectedChat:false}; }
}

export function createReviewChannel({home=userDir(),providerHome=home,ask,forceAntigravity=false,antigravityReview,onDemoReview,
  loadChats=listCodexChats,readChatContext}={}) {
  const desk=createReviewDesk({home,providerHome,ask,forceAntigravity,antigravityReview,readChatContext});
  const lifetime=new AbortController();
  let chats=[], pendingList=null, selectedView;
  const validateView=view=>{
    if (view!==selectedView) throw Object.assign(Error('这个窗口选择已经变化。'),{code:'STALE_VIEW'});
  };
  async function list() {
    const result={type:'tasks',...modelInfo(providerHome,desk),demo:!!onDemoReview};
    if (onDemoReview) return {...result,tasks:desk.list()};
    try {
      chats=await loadChats({signal:lifetime.signal});
    } catch {
      result.notice='Codex 聊天列表暂时无法更新。请稍后点刷新。';
    }
    return {...result,tasks:desk.listChats(chats)};
  }
  return {
    close(){lifetime.abort();desk.select(null);},
    async request(frame) {
      const {type,target,view}=frame;
      try {
        switch(type) {
          case 'list':
            pendingList ??= list().finally(()=>{pendingList=null;});
            return await pendingList;
          case 'select':
            selectedView=view;
            return {type:'selected',view,...desk.select(target)};
          case 'message':
            validateView(view);
            return {type:'reply',view,...await desk.send(target,frame.text,frame.mode,frame.selectedFiles)};
          case 'apply':
            validateView(view);
            return {type:'applied',view,...desk.apply(target,frame.text)};
          case 'demoStop':
            if (onDemoReview) return {type:'demoResult',view,text:await onDemoReview(target)};
            break;
        }
        throw Error('未知的窗口操作。');
      } catch (e) {
        const message=e instanceof SyntaxError ? '本地数据格式异常，无法继续。' : e.message;
        return {type:'error',view,operation:type,code:e.code || '',text:message};
      }
    }
  };
}

export async function windowsReviewChat(options={}) {
  if (process.platform!=='win32') throw Error('审查对话窗口需要 Windows。');
  const channel=createReviewChannel(options);
  const executable=path.join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe');
  // PowerShell 5.1 treats BOM-less -File as ANSI. Load this trusted app script explicitly as UTF-8.
  const runner='. ([ScriptBlock]::Create([IO.File]::ReadAllText($env:YOPO_CHAT_WINDOW_SCRIPT,[Text.Encoding]::UTF8))); Start-ReviewChatWindow';
  const child=spawn(executable,['-NoProfile','-NonInteractive','-STA','-EncodedCommand',Buffer.from(runner,'utf16le').toString('base64')],{
    env:{...process.env,YOPO_ACP_DESKTOP_WINDOW:options.forceAntigravity?'1':'0',
      YOPO_CHAT_WINDOW_SCRIPT:fileURLToPath(new URL('../windows/review-chat.ps1',import.meta.url))},
    // On Windows, libuv's windowsHide can leave even the first WinForms window hidden.
    // Host all console I/O over pipes, but allow the GUI process to show its form.
    windowsHide:false,stdio:['pipe','pipe','pipe']
  });
  const lines=createInterface({input:child.stdout});let closing=false, ready=false, timedOut=false;
  const startup=setTimeout(()=>{
    if (!ready && !closing) {timedOut=true;child.kill();}
  },15000);
  const send=frame=>{if (!closing && !child.stdin.destroyed) child.stdin.write(JSON.stringify(frame)+'\n');};
  lines.on('line',line=>{
    let frame;
    try { frame=JSON.parse(line); } catch {return;}
    if (frame.type==='list') {ready=true;clearTimeout(startup);}
    channel.request(frame).then(send).catch(()=>send({type:'error',view:frame.view,text:'无法完成窗口操作。'}));
  });
  child.stdin.on('error',()=>{closing=true;channel.close();});child.stderr.resume();
  try {
    const code=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',resolve);});
    if (timedOut) throw Error('审查对话窗口启动超时。请确认 Windows PowerShell 可用后重试。');
    if (code!==0 || !ready) throw Error('无法打开审查对话窗口。请在有桌面的 Windows 上运行，并确认 Windows PowerShell 可用。');
  } finally {clearTimeout(startup);closing=true;channel.close();lines.close();child.stdin.end();}
}
