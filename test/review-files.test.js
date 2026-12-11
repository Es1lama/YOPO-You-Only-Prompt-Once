import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { readReviewFiles } from '../src/review-files.js';

test('Windows attachments accept actual 8.3 names and still reject junctions and private files', {skip:process.platform!=='win32'}, async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'yo-po long attachment fixture '));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const original=path.join(root,'public attachment.txt');
  const privateFile=path.join(root,'credentials.json');
  await fs.writeFile(original,'selected fixture');
  await fs.writeFile(privateFile,'private fixture');
  const script=[
    "$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'",
    '$fso=New-Object -ComObject Scripting.FileSystemObject',
    '[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)',
    "foreach ($n in 'public attachment.txt','credentials.json') { [Console]::WriteLine($fso.GetFile([IO.Path]::Combine($env:YOPO_SHORT_FIXTURE,$n)).ShortPath) }"
  ].join('\n');
  const shell=path.join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe');
  const [shortFile,shortPrivate]=execFileSync(shell,['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')],{
    encoding:'utf8',windowsHide:true,env:{...process.env,YOPO_SHORT_FIXTURE:root}
  }).trim().split(/\r?\n/);
  if (path.relative(shortFile,await fs.realpath(original))==='') return t.skip('8.3 names are disabled on the temporary volume');
  const viaAlias=await readReviewFiles({selectedFiles:[shortFile,shortPrivate]});
  assert.deepEqual(viaAlias.files.map(f=>f.text),['selected fixture'],JSON.stringify(viaAlias.omitted));
  assert.equal(viaAlias.omitted.length,1);
  assert.doesNotMatch(JSON.stringify(viaAlias),/private fixture/);

  const junction=path.join(root,'LINK~1');
  const target=path.join(root,'destination');
  await fs.mkdir(target);
  await fs.writeFile(path.join(target,'report.txt'),'redirected fixture');
  await fs.symlink(target,junction,'junction');
  const redirected=await readReviewFiles({selectedFiles:[path.join(path.dirname(shortFile),'LINK~1','report.txt')]});
  assert.deepEqual(redirected.files,[]);
  assert.match(redirected.omitted[0].reason,/文件链接/);
});

test('review files read actual named, attached and changed contents without scanning other files', async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'yo-po-files-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const cwd=path.join(root,'project');
  await fs.mkdir(cwd);
  const outside=path.join(root,'portrait.txt');
  for (const [name,body] of [['方案 v2.md','only in file'],['main.js','return 42'],['private.txt','UNRELATED'],['.env','PRIVATE'],['.renamed','password="do not forward me"']]) await fs.writeFile(path.join(cwd,name),body);
  await fs.writeFile(outside,'attached note');
  const got=await readReviewFiles({cwd,paths:['main.js','../portrait.txt','.env','.renamed'],requestedText:'请看 `方案 v2.md`',selectedFiles:[outside]});
  assert.deepEqual(got.files.map(f=>f.text),['attached note','only in file','return 42','password="[REDACTED]"']);
  assert.equal(got.files.find(f=>f.name==='portrait.txt')?.text,'attached note');
  assert.equal(got.omitted.some(f=>f.name==='.env'),true);
  assert.doesNotMatch(JSON.stringify(got),/UNRELATED|do not forward me/);
  const outsideChat=await readReviewFiles({cwd,paths:[outside]});
  assert.equal(outsideChat.files.length,0);
  const attachedChat=await readReviewFiles({cwd,attachments:[outside]});
  assert.equal(attachedChat.files[0].text,'attached note');
  if (process.platform!=='win32') {
    const symlink=path.join(root,'alias.txt');
    await fs.symlink(outside,symlink);
    const viaLink=await readReviewFiles({cwd,selectedFiles:[symlink]});
    assert.deepEqual(viaLink.files,[]);
    assert.match(viaLink.omitted[0].reason,/文件链接/);
  }
});

test('binary attachments stay separate from text and missing/large files have truthful status',async t=>{
  const cwd=await fs.mkdtemp(path.join(os.tmpdir(),'yo-po-review-files-'));
  t.after(()=>fs.rm(cwd,{recursive:true,force:true}));
  const image=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/n3kAAAAASUVORK5CYII=','base64');
  await fs.writeFile(path.join(cwd,'test.png'),image);
  await fs.writeFile(path.join(cwd,'big.txt'),'z'.repeat(80000));
  const got=await readReviewFiles({cwd,paths:['test.png','big.txt','missing.txt']});
  assert.deepEqual(got.images,[{name:'test.png',mimeType:'image/png',data:image.toString('base64')}]);
  assert.equal(got.files.length,1);
  assert.equal(got.files[0].truncated,true);
  assert.equal(got.omitted[0].name,'missing.txt');
});
