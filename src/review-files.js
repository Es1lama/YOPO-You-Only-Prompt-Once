import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { inside } from './storage.js';
import { redact } from './evidence.js';

const MiB=1024*1024;
const imageTypes={'.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.webp':'image/webp'};
const protectedPath=/(?:^|[\\/])(?:\.git|\.ssh|\.gnupg|\.aws|\.kube|\.codex|\.yo-po|\.gemini|\.azure|\.gnupg|\.docker|\.npmrc|\.pypirc|\.env(?:\.[^\\/]*)?|\.netrc|_netrc|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|(?:credentials?|secrets?|auth|cookies?|login data)(?:\.[^\\/]*)?|[^\\/]+\.(?:pem|key|pfx|p12|kdbx|keystore))(?:[\\/]|$)/i;
const notLocal=value=>/^[/\\]{2}|^[A-Za-z][A-Za-z0-9+.-]*:\/\/|[\x00-\x1f]/.test(value) ||
  (process.platform==='win32' && (/^[A-Za-z]:(?![\\/])/.test(value) || value.replace(/^[A-Za-z]:[\\/]/,'').includes(':') || /(?:^|[\\/])(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|[\\/]|$)/i.test(value)));

// References typed into the current question. Never enumerate the workspace.
function inQuestion(text) {
  if (typeof text!=='string') return [];
  const refs=[];
  const take=(value)=>{ if (value && value.length<1024 && !notLocal(value) &&
    /(?:^|[\\/])[^\\/]+\.[\w-]{1,12}$/.test(value)) refs.push(value); };
  for (const match of text.matchAll(/(?:\x60([^\x60\r\n]+)\x60|"([^"\r\n]+)"|“([^”\r\n]+)”|《([^》\r\n]+)》|[\[(]<([^<>\r\n]+)>[\])])/g))
    take(match.slice(1).find(Boolean));
  const plain=text.replace(/https?:\/\/[^\s"'<>]+/gi,' ').replace(/(?:请(?:读取|看一下|看看|看|读)|读取|文件(?:是|为)?)\s*/g,' ');
  for (const match of plain.matchAll(/(?:^|[\s([{，。：；、])((?:[A-Za-z]:[\\/])?[\w.\-/\\\p{L}]+\.[A-Za-z0-9]{1,10})(?=$|[\s?.,!;:，。！？；、）)\]}]|[\u4e00-\u9fff])/gu))
    take(match[1]);
  return [...new Set(refs)];
}

function safeText(value) {
  return redact(value
    .replace(/((?:password|passwd|api[_-]?key|(?:access|refresh|auth|session)[_-]?token|secret)["']?\s*[:=]\s*)(["'])(?:\\.|(?!\2)[^\r\n])*\2/gi,'$1$2[REDACTED]$2')
    .replace(/((?:Cookie|Set-Cookie|Authorization)\s*:\s*)[^\r\n]+/gi,'$1[REDACTED]')
    .replace(/(\b[a-z][\w+.-]*:\/\/)[^\s/@]+:[^\s/@]+@/gi,'$1[REDACTED]@')
    .replace(/((?:\?|&)(?:token|api[_-]?key|access[_-]?token|signature|password|secret)=)[^\s&#"']+/gi,'$1[REDACTED]'));
}

const docxReader=[
  "$ErrorActionPreference='Stop'",
  "Add-Type -AssemblyName System.IO.Compression",
  "$ms=New-Object IO.MemoryStream; [Console]::OpenStandardInput().CopyTo($ms); $ms.Position=0",
  "$zip=[IO.Compression.ZipArchive]::new($ms); $entry=$zip.GetEntry('word/document.xml'); if (!$entry -or $entry.Length -gt 16000000) {throw 'size'}",
  "$settings=[Xml.XmlReaderSettings]::new(); $settings.DtdProcessing=[Xml.DtdProcessing]::Prohibit; $settings.XmlResolver=$null; $settings.MaxCharactersInDocument=16000000",
  "$xml=[Xml.XmlReader]::Create($entry.Open(),$settings); [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)",
  "while($xml.Read()){if($xml.NodeType -eq 'Element' -and $xml.LocalName -eq 't'){[Console]::Write($xml.ReadString())} elseif($xml.NodeType -eq 'EndElement' -and $xml.LocalName -eq 'p'){[Console]::WriteLine()} elseif($xml.NodeType -eq 'Element' -and $xml.LocalName -in 'br','tab'){[Console]::Write(' ')}}"
].join('\n');

async function documentText(ext,data,signal) {
  let cmd,args,tempPdf;
  if (ext==='.pdf') {
    const gitTool=process.platform==='win32' && path.join(process.env.ProgramFiles || 'C:/Program Files','Git','mingw64','bin','pdftotext.exe');
    cmd=gitTool && existsSync(gitTool) ? gitTool : 'pdftotext';
    // Xpdf shipped by Git for Windows accepts output on stdout but requires a file input.
    tempPdf=await fs.mkdtemp(path.join(os.tmpdir(),'yo-po-read-pdf-'));
    const input=path.join(tempPdf,'source.pdf');
    args=['-enc','UTF-8',input,'-'];
  } else {
    if (process.platform!=='win32') throw Error('本机缺少 Word 正文读取器');
    const systemRoot=process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
    cmd=path.join(systemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
    args=['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(docxReader,'utf16le').toString('base64')];
  }
  try {
    if (tempPdf) await fs.writeFile(args[2],data,{flag:'wx',mode:0o600});
    return await new Promise((resolve,reject)=>{
      const proc=spawn(cmd,args,{stdio:['pipe','pipe','ignore'],windowsHide:true,signal});
      const timer=setTimeout(()=>proc.kill(),12000);
      const chunks=[];
      let size=0, failed=false;
      proc.stdout.on('data',chunk=>{
        size+=chunk.length;
        if (size<=4*MiB) chunks.push(chunk);
        else proc.kill();
      });
      proc.stdin.on('error',()=>{});
      proc.on('error',()=>{failed=true;});
      proc.on('close',code=>{
        clearTimeout(timer);
        if (failed) reject(Error('本机文档读取器不可用'));
        else if (code!==0 || size>4*MiB) reject(Error('文档无法提取文字或内容过大'));
        else resolve(Buffer.concat(chunks).toString('utf8').trim());
      });
      proc.stdin.end(tempPdf ? undefined : data);
    });
  } finally {
    if (tempPdf) {
      await fs.rm(tempPdf,{recursive:true,force:true,maxRetries:3}).catch(()=>{});
    }
  }
}

function decodeText(bytes) {
  const encoding=bytes[0]===255 && bytes[1]===254 ? 'utf-16le' : bytes[0]===254 && bytes[1]===255 ? 'utf-16be' : 'utf-8';
  try {
    const text=new TextDecoder(encoding,{fatal:true}).decode(bytes);
    if (/[\x00-\x08\x0b\x0e-\x1a]/.test(text)) throw Error();
    return text;
  } catch { throw Error('该文件不是可读取的文本或支持的图片、文档'); }
}

async function matchesSelectedPath(selected,real) {
  if (path.relative(selected,real)==='') return true;
  if (process.platform==='darwin' && /^\/(?:var|tmp)(?:\/|$)/.test(selected)) {
    // macOS exposes /var and /tmp as system symlinks to /private/var and /private/tmp.
    if (path.relative('/private'+selected,real)==='') return true;
  }
  if (process.platform!=='win32') return false;
  // realpath expands Windows short names and follows links. Accept a spelling
  // difference only within one directory entry, with no link in the changed path.
  while (path.relative(selected,real)!=='') {
    const parent=path.dirname(selected), realParent=path.dirname(real);
    if (parent===selected || realParent===real) return false;
    const name=path.basename(selected);
    if (name.toLowerCase()!==path.basename(real).toLowerCase() &&
        !/^[^\s.]{1,8}(?:\.[^\s.]{1,3})?$/.test(name)) return false;
    if ((await fs.lstat(selected)).isSymbolicLink()) return false;
    selected=parent;
    real=realParent;
  }
  return true;
}

export async function readReviewFiles({cwd,paths=[],attachments=[],requestedText='',selectedFiles=[],signal}={}) {
  const files=[], images=[], omitted=[];
  const pending=new Map();
  const root=typeof cwd==='string' && path.isAbsolute(cwd) && !notLocal(cwd) ? await fs.realpath(cwd).catch(()=>null) : null;
  function enqueue(list,explicit) {
    if (!Array.isArray(list)) return;
    for (const raw of list.slice(0,64)) {
      if (typeof raw!=='string' || raw.length>2048 || !raw.trim() || notLocal(raw)) continue;
      if (explicit && !path.isAbsolute(raw)) continue;
      const absolute=path.isAbsolute(raw) ? path.normalize(raw) : root && path.resolve(root,raw);
      if (!absolute) continue;
      const key=process.platform==='win32' ? absolute.toLowerCase() : absolute;
      if (!pending.has(key) || (explicit && !pending.get(key).explicit)) {
        const label=root && inside(root,absolute) ? path.relative(root,absolute).split(path.sep).join('/') : path.basename(absolute);
        pending.set(key,{absolute,explicit,name:safeText(label)});
      }
    }
  }
  enqueue(selectedFiles,true); enqueue(inQuestion(requestedText),false); enqueue(attachments,true); enqueue(paths,false);
  let remaining=48_000, imageBytes=0;
  for (const {absolute,explicit,name} of pending.values()) {
    signal?.throwIfAborted();
    let handle;
    try {
      if (files.length+images.length>=8) throw Error('本次最多附上 8 个文件');
      if (!explicit && (!root || !inside(root,absolute))) throw Error('工作区外文件请用“添加文件”选取');
      if (protectedPath.test(absolute)) throw Error('凭据或应用私有文件');
      const real=await fs.realpath(absolute);
      if (protectedPath.test(real) || (!explicit && !inside(root,real)) || (explicit && !await matchesSelectedPath(absolute,real))) throw Error('文件链接超出所选范围');
      const stat=await fs.stat(real);
      if (!explicit && stat.nlink>1) throw Error('硬链接文件请用“添加文件”选取');
      const ext=path.extname(real).toLowerCase();
      const image=imageTypes[ext], document=ext==='.pdf' || ext==='.docx';
      const limit=(image ? 5 : document ? 8 : 2)*MiB;
      if (!stat.isFile() || stat.size>limit) throw Error('文件过大或不是普通文件');
      handle=await fs.open(real,'r');
      const opened=await handle.stat();
      if (!opened.isFile() || stat.dev!==opened.dev || stat.ino!==opened.ino || opened.size>limit) throw Error('文件在读取时发生变化');
      const data=Buffer.alloc(opened.size);
      let offset=0;
      while(offset<data.length) {
        const {bytesRead}=await handle.read(data,offset,data.length-offset,offset);
        if(!bytesRead) throw Error('文件在读取时发生变化');
        offset+=bytesRead;
      }
      const after=await handle.stat();
      if (after.size!==opened.size || after.mtimeMs!==opened.mtimeMs || await fs.realpath(absolute)!==real) throw Error('文件在读取时发生变化');
      if (image) {
        if (images.length>=3 || imageBytes+data.length>10*MiB) throw Error('本次图片超过 3 张或总大小超过 10 MiB');
        const valid=image==='image/png' ? data.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex')) :
          image==='image/jpeg' ? data[0]===255 && data[1]===216 && data[2]===255 :
          data.toString('ascii',0,4)==='RIFF' && data.toString('ascii',8,12)==='WEBP';
        if (!valid) throw Error('图片格式与文件内容不符');
        images.push({name,mimeType:image,data:data.toString('base64')});
        imageBytes+=data.length;
      } else {
        if (remaining<=0) throw Error('本次文件文字已达到长度上限');
        let content=safeText(document ? await documentText(ext,data,signal) : decodeText(data));
        if (document && !content.trim()) throw Error('未提取到文字，扫描件可用截图');
        const max=Math.min(remaining,16000), truncated=content.length>max;
        if (truncated) {
          const marker='\n[…中间部分已省略…]\n', edge=Math.floor((max-marker.length)/2);
          if(edge<=0) throw Error('本次文件文字已达到长度上限');
          content=content.slice(0,edge)+marker+content.slice(-edge);
        }
        files.push({name,text:content.toWellFormed(),truncated});
        remaining-=content.length;
      }
    } catch (err) {
      signal?.throwIfAborted();
      const reason=err.code==='ENOENT' ? '文件不存在' : err.code || !/[\u4e00-\u9fff]/.test(err.message) ? '无法读取文件' : err.message;
      omitted.push({name,reason});
    } finally { await handle?.close(); }
  }
  signal?.throwIfAborted();
  return {files,images,omitted};
}
