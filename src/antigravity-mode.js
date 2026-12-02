import fs from 'node:fs';
import path from 'node:path';
import { read } from './storage.js';

// Both native execution review and the manual review chat read this profile switch.
export function executionReviewProfile(home) {
  const file=path.join(home,'execution-review.json');
  try {
    const stat=fs.lstatSync(file,{throwIfNoEntry:false});
    if (!stat) return {format:'default'};
    if (!stat.isFile() || stat.size>4096) throw Error();
    const {format,fallback}=JSON.parse(read(file).replace(/^\uFEFF/,''));
    if (fallback!==undefined && (format!=='antigravity-acp' || fallback!=='codex-astra-max')) throw Error();
    if (format==='antigravity-acp' || format==='default') return {format,fallback};
  } catch {
    throw Error('execution-review.json 无法读取或格式有误。');
  }
  throw Error('execution-review.json 的 format 不受支持。');
}

export function useAntigravity(home) {
  return executionReviewProfile(home).format==='antigravity-acp';
}
