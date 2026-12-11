import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { crc32 } from 'node:zlib';
import { readReviewFiles } from '../src/review-files.js';

async function workspace(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'yo-po-format-test-'));
  t.after(() => rm(root, {recursive:true, force:true, maxRetries:3}));
  return root;
}

function pdf(text) {
  const stream = `BT /F1 12 Tf 72 720 Td (${text}) Tj ET\n`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}endstream`
  ];
  let content = '%PDF-1.4\n';
  const offsets = objects.map((object, i) => {
    const offset = Buffer.byteLength(content);
    content += `${i + 1} 0 obj\n${object}\nendobj\n`;
    return offset.toString().padStart(10, '0') + ' 00000 n \n';
  });
  const xref = Buffer.byteLength(content);
  return Buffer.from(content + `xref\n0 6\n0000000000 65535 f \n${offsets.join('')}` +
    `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
}

function docx(paragraphs) {
  const entries = {
    '[Content_Types].xml': '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    '_rels/.rels': '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    'word/document.xml': '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
      paragraphs.map(text => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`).join('') + '</w:body></w:document>'
  };
  const local = [], central = [];
  let offset = 0;
  for (const [name, text] of Object.entries(entries)) {
    const filename = Buffer.from(name), data = Buffer.from(text);
    const header = Buffer.alloc(30), directoryRow = Buffer.alloc(46);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt32LE(crc32(data), 14);
    header.writeUInt32LE(data.length, 18);
    header.writeUInt32LE(data.length, 22);
    header.writeUInt16LE(filename.length, 26);
    directoryRow.writeUInt32LE(0x02014b50, 0);
    directoryRow.writeUInt16LE(20, 4);
    header.copy(directoryRow, 6, 4, 30);
    directoryRow.writeUInt32LE(offset, 42);
    local.push(header, filename, data);
    central.push(directoryRow, filename);
    offset += header.length + filename.length + data.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(central.length / 2, 8);
  end.writeUInt16LE(central.length / 2, 10);
  end.writeUInt32LE(central.reduce((size, chunk) => size + chunk.length, 0), 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, ...central, end]);
}

test('review attachments extract text from a real PDF document', async t => {
  const windowsTool = process.platform === 'win32' && path.join(process.env.ProgramFiles || 'C:/Program Files', 'Git', 'mingw64', 'bin', 'pdftotext.exe');
  const tool = windowsTool && existsSync(windowsTool) ? windowsTool : 'pdftotext';
  if (spawnSync(tool, ['-v'], {stdio:'ignore', windowsHide:true, timeout:3000}).error?.code === 'ENOENT') {
    return t.skip('This runtime has no pdftotext executable.');
  }
  const cwd = await workspace(t);
  await writeFile(path.join(cwd, 'fixture.pdf'), pdf('Synthetic PDF acceptance check 503.'));
  const result = await readReviewFiles({cwd, paths:['fixture.pdf']});
  assert.deepEqual(result, {files:[{name:'fixture.pdf', text:'Synthetic PDF acceptance check 503.', truncated:false}], images:[], omitted:[]});
});

test('review attachments extract UTF-8 paragraphs from a real Word document', {
  skip:process.platform === 'win32' ? false : 'This DOCX reader uses Windows PowerShell.'
}, async t => {
  const cwd = await workspace(t);
  const first = '虚构 Word 验收条件 917。';
  const second = 'Compare distinct paragraphs.';
  await writeFile(path.join(cwd, 'fixture.docx'), docx([first, second]));
  const result = await readReviewFiles({cwd, paths:['fixture.docx']});
  assert.deepEqual(result, {files:[{name:'fixture.docx', text:first + os.EOL + second, truncated:false}], images:[], omitted:[]});
});
