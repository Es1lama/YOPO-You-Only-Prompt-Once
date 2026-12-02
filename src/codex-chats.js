import os from 'node:os';
import path from 'node:path';
import { connect } from './codex.js';
import { redact } from './evidence.js';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const sources = ['cli', 'vscode'];
const contextLimits = { turns: 12, pages: 3, messages: 32, characters: 24_000, messageCharacters: 6_000 };

function toChat(thread, archived) {
  if (typeof thread?.id !== 'string' || !uuid.test(thread.id) || thread.ephemeral) return;
  if (thread.source != null && !sources.includes(thread.source)) return;
  const seconds = Number.isFinite(thread.updatedAt) ? thread.updatedAt : thread.createdAt;
  const updatedAt = new Date(Number.isFinite(seconds) ? seconds * 1000 : NaN);
  if (!Number.isFinite(updatedAt.getTime())) throw Error('Invalid Codex chat timestamp.');
  return {
    id: thread.id,
    title: typeof thread.name === 'string' && thread.name.trim() ? thread.name : '未命名 Codex 聊天',
    updatedAt: updatedAt.toISOString(),
    archived
  };
}

async function fetchDirectory(client) {
  await client.initialize();
  const chats = new Map();
  for (const archived of [false, true]) {
    const seenCursors = new Set();
    let cursor = null;
    do {
      const page = await client.call('thread/list', {
        cursor, archived, limit: 100, sortKey: 'updated_at', sourceKinds: sources,
        modelProviders: [], useStateDbOnly: true
      });
      if (!Array.isArray(page?.data)) throw Error('Invalid Codex chat page.');
      for (const thread of page.data) {
        const chat = toChat(thread, archived);
        if (!chat) continue;
        const key = chat.id.toLowerCase();
        const previous = chats.get(key);
        if (!previous || chat.updatedAt > previous.updatedAt) chats.set(key, chat);
      }
      cursor = page.nextCursor;
      if (cursor == null) break;
      if (typeof cursor !== 'string' || !cursor || seenCursors.has(cursor)) throw Error('Invalid Codex chat cursor.');
      seenCursors.add(cursor);
    } while (cursor);
  }
  return [...chats.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
}

async function withAppServer({ env = process.env, launch, timeoutMs = 15_000, signal }, lookup, failure, read) {
  const cancelled = lookup + ' was cancelled.';
  if (signal?.aborted) throw Error(cancelled);

  let client;
  let stopReason;
  const { promise: stopped, reject: stop } = Promise.withResolvers();
  function interrupt(reason) {
    stopReason = reason;
    stop(Error(reason));
  }
  const abort = () => interrupt(cancelled);
  const timer = setTimeout(() => interrupt(lookup + ' timed out.'), timeoutMs);
  signal?.addEventListener('abort', abort, { once: true });
  try {
    client = connect(env, launch);
    return await Promise.race([read(client), stopped]);
  } catch {
    throw Error(stopReason || failure);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
    client?.close();
  }
}

export function listCodexChats(options = {}) {
  return withAppServer(options, 'Codex chat directory lookup', 'Could not read the local Codex chat directory.', fetchDirectory);
}

const privateEnvelope = /<(?<tag>INSTRUCTIONS|user_instructions|environment_context|system-reminder|system_instructions|hook_context|hook_prompt|hook_instructions|user_shell_command|tool_output|tool_result|oai-mem-citation)\b[^>]*>[\s\S]*?(?:<\/\k<tag>\s*>|$)/gi;
const secretAssignment = /(\b[\w.-]{0,128}(?:password|passwd|api[_-]?key|(?:access|refresh|auth|session)[_-]?token|private[_-]?key|secret)["']?[ \t]*[:=][ \t]*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|[^\s"',;}]+)/gi;
const declaredFiles = /^# Files mentioned by the user:[ \t]*\r?\n([\s\S]*?)\r?\n## My request(?: for Codex)?:[ \t]*(?:\r?\n|$)/i;
const markdownLink = /\[([^\]\r\n]+)\]\((<[^>\r\n]+>|[^)\r\n]+)\)/g;
const localAbsolute = process.platform === 'win32' ? /^[a-z]:[\\/](?![\\/])/i : /^\/(?!\/)/;

function withoutPrivateEnvelopes(value) {
  return value
    .replace(/^[ \t]*# AGENTS\.md instructions for [^\r\n]*(?:\r?\n[ \t]*)+(?=<(?:INSTRUCTIONS|user_instructions)\b)/gim, '')
    .replace(privateEnvelope, '')
    .trim();
}

function fileReference(value) {
  return value.trim().replace(/^<([^>]+)>$/, '$1').replace(/(?::\d+(?::\d+)?|\s+\(lines?\s+\d+(?:-\d+)?\))$/i, '').trim();
}

function visibleText(value) {
  const text = withoutPrivateEnvelopes(value).replace(declaredFiles, '').trim();
  if (text.startsWith('Yo-po review guidance. Follow the original user request and permissions;')) return '';
  return redact(text
    .replace(markdownLink, (link, label, destination) => path.isAbsolute(fileReference(destination)) ? label + ' [local file]' : link)
    .replace(secretAssignment, (match, label) => {
      const quote = /^["'`]/.exec(match.slice(label.length))?.[0] ?? '';
      return label + quote + '[REDACTED]' + quote;
    })
    .replace(/(^[ \t]*(?:Cookie|Set-Cookie|Authorization):[ \t]*)[^\r\n]+/gim, '$1[REDACTED]')
    .replace(/(\b[a-z][\w+.-]*:\/\/)[^\s/:@]+:[^\s/@]+@/gi, '$1[REDACTED]@')
    .replace(/([?&](?:token|api[_-]?key|access[_-]?token|signature|password|secret)=)[^&#\s"'<>]+/gi, '$1[REDACTED]')
    .replace(/\b(?:xox[baprs]-[\w-]{12,}|(?:AKIA|ASIA)[A-Z0-9]{16}|eyJ[\w-]+\.[\w-]+\.[\w-]+)\b/g, '[REDACTED TOKEN]')
    .replace(/(?:[A-Z]:[\\/](?:Users|Documents and Settings)[\\/]|\/(?:Users|home)\/)[^\\/\s"']+/gi, '[home]'));
}

function isVisibleAnswer(item) {
  return item?.type === 'agentMessage' && typeof item.text === 'string' &&
    (item.phase == null || item.phase === 'final_answer' || item.phase === 'partial_answer') &&
    (item.moderation?.display == null || item.moderation.display.mode === 'show');
}

function contextMessage(item) {
  if (item?.type === 'userMessage' && Array.isArray(item.content)) {
    const text = item.content.filter(part => part?.type === 'text' && typeof part.text === 'string')
      .map(part => visibleText(part.text)).filter(Boolean).join('\n');
    if (text) return { role: 'user', text };
  }
  if (isVisibleAnswer(item)) {
    const text = visibleText(item.text);
    if (text) return { role: 'assistant', text };
  }
}

function shorten(text, limit) {
  const marker = '\n[Text omitted]\n';
  const head = Math.floor((limit - marker.length) / 2);
  return (text.slice(0, head) + marker + text.slice(-(limit - head - marker.length))).toWellFormed();
}

function collectFileReferences(items, scope) {
  const paths = new Set(scope.paths);
  const attachments = new Set(scope.attachments);

  function addPath(value, keepOutside = false, base = scope.cwd) {
    if (typeof value !== 'string' || !value || value.length > 1024 || /[\0\r\n]/.test(value)) return;
    if (!localAbsolute.test(value) && (/^[a-z][\w+.-]*:/i.test(value) || path.isAbsolute(value))) return;
    const absolute = path.resolve(base, value);
    const relative = path.relative(scope.cwd, absolute);
    if (!relative || paths.size >= 24) return;
    const outside = relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative);
    if (!outside) paths.add(relative);
    else if (keepOutside && localAbsolute.test(value)) paths.add(absolute);
  }

  function addAttachment(value) {
    if (typeof value === 'string' && value.length <= 1024 && localAbsolute.test(value) && !/[\0\r\n]/.test(value) &&
        /\.(?:png|jpe?g|webp)$/i.test(value) && attachments.size < 12) {
      attachments.add(path.normalize(value));
    }
  }

  function addListedFile(value) {
    const absolute = path.normalize(value);
    const clipboardId = /^codex-clipboard-([\da-f-]+)\.png$/i.exec(path.basename(absolute))?.[1];
    if (localAbsolute.test(value) && clipboardId && uuid.test(clipboardId) && path.relative(os.tmpdir(), path.dirname(absolute)) === '') {
      addAttachment(absolute);
    } else {
      // A text-only declaration cannot authorize reading outside the working directory.
      addPath(value, true);
    }
  }

  function collectUserText(value) {
    let text = withoutPrivateEnvelopes(value);
    if (text.startsWith('Yo-po review guidance. Follow the original user request and permissions;')) return;
    text = text.replace(declaredFiles, (_header, lines) => {
      for (const [, filename] of lines.matchAll(/^## [^:\r\n]+:[ \t]+([^\r\n]+)$/gm)) addListedFile(fileReference(filename));
      return '';
    }).replace(/(?:\x60{3}|~{3})[\s\S]*?(?:\x60{3}|~{3}|$)/g, ' ');

    text = text.replace(markdownLink, (_link, _label, destination) => {
      addPath(fileReference(destination));
      return ' ';
    }).replace(/\x60([^\x60\r\n]{1,1024})\x60/g, (_inline, value) => {
      const candidate = fileReference(value);
      if (/[/\\]|\.[\p{L}\p{N}_-]{1,12}$/u.test(candidate)) addPath(candidate);
      return ' ';
    });
    const plainPath = /(?:^|[\s([,])((?:[a-z]:[\\/]|\.{1,2}[\\/]|\/)?(?:[\p{L}\p{N}_.-]+[\\/])*[\p{L}\p{N}_-][\p{L}\p{N}_.-]*\.[\p{L}\p{N}_-]{1,12})(?=$|[\s),.;!?，。])/giu;
    for (const [, filename] of text.matchAll(plainPath)) addPath(filename);
  }

  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index];
    if (item?.type === 'fileChange' && Array.isArray(item.changes)) {
      for (const change of item.changes) addPath(change?.path);
    }
    if (item?.type === 'commandExecution' && item.status === 'completed' && (item.exitCode == null || item.exitCode === 0) && Array.isArray(item.commandActions)) {
      const base = typeof item.cwd === 'string' && localAbsolute.test(item.cwd) ? item.cwd : scope.cwd;
      for (const action of item.commandActions) if (action?.type === 'read') addPath(action.path, false, base);
    }
    if (isVisibleAnswer(item) && item.phase !== 'partial_answer') {
      for (const [, , destination] of withoutPrivateEnvelopes(item.text).matchAll(markdownLink)) addPath(fileReference(destination));
    }
    if (item?.type === 'userMessage' && Array.isArray(item.content)) {
      for (const part of item.content) {
        if (part?.type === 'text' && typeof part.text === 'string') collectUserText(part.text);
        if (part?.type === 'mention') addPath(part.path);
        if (part?.type === 'localImage') addAttachment(part.path);
      }
    }
  }
  scope.paths = [...paths];
  scope.attachments = [...attachments];
}

async function readSelectedHistory(client, threadId, { includeMessages, includeFileScope, turnId }) {
  function verifyThread(thread) {
    if (thread?.id !== threadId || thread.ephemeral || thread.parentThreadId ||
        (thread.source != null && !sources.includes(thread.source))) throw Error('Unexpected Codex chat identity.');
    return thread;
  }

  await client.initialize();
  const { thread } = await client.call('thread/read', { threadId, includeTurns: false });
  const selected = verifyThread(thread);
  const cwd = typeof selected.cwd === 'string' && localAbsolute.test(selected.cwd) && !/[\0\r\n]/.test(selected.cwd) ? selected.cwd : null;
  const fileScope = includeFileScope ? { cwd, paths: [], attachments: [] } : undefined;
  const messages = [];
  let remaining = contextLimits.characters;
  let turnsRead = 0;
  let scopeTurnsRead = 0;
  let needFiles = Boolean(fileScope?.cwd);
  let needMessages = includeMessages;
  let truncated = false;

  function collectMessages(items) {
    let counted = false;
    for (let index = items.length - 1; index >= 0; index--) {
      const message = contextMessage(items[index]);
      if (!message) continue;
      if (!counted) turnsRead++;
      counted = true;
      if (turnsRead > contextLimits.turns || messages.length >= contextLimits.messages || remaining === 0) return false;
      const limit = Math.min(contextLimits.messageCharacters, remaining);
      if (message.text.length > limit) {
        if (limit < 256) return false;
        truncated = true;
        message.text = shorten(message.text, limit);
      }
      remaining -= message.text.length;
      messages.push(message);
    }
    return true;
  }

  function collect(turns) {
    for (const turn of turns) {
      if (!Array.isArray(turn?.items) || (turn.itemsView != null && turn.itemsView !== 'full') ||
          (turn.threadId != null && turn.threadId !== threadId)) throw Error('Invalid Codex chat turn.');
      if (needFiles && (turnId == null || turn.id === turnId)) {
        collectFileReferences(turn.items, fileScope);
        if (++scopeTurnsRead >= contextLimits.turns || turnId != null) needFiles = false;
      }
      if (needMessages && !collectMessages(turn.items)) {
        needMessages = false;
        truncated = true;
      }
      if (!needMessages && !needFiles) return false;
    }
    return true;
  }

  if (!needMessages && !needFiles) return { fileScope };
  if (selected.historyMode === 'paginated') {
    const cursors = new Set();
    let cursor = null;
    for (let index = 0; index < contextLimits.pages; index++) {
      const page = await client.call('thread/turns/list', {
        threadId, cursor, limit: contextLimits.turns, sortDirection: 'desc', itemsView: 'full'
      });
      if (!Array.isArray(page?.data) || (page.threadId != null && page.threadId !== threadId)) throw Error('Invalid Codex chat history page.');
      if (!collect(page.data)) break;
      cursor = page.nextCursor;
      if (cursor == null) break;
      if (typeof cursor !== 'string' || !cursor || cursors.has(cursor)) throw Error('Invalid Codex chat history cursor.');
      cursors.add(cursor);
      if (needMessages && index + 1 === contextLimits.pages) truncated = true;
    }
  } else {
    const { thread: hydrated } = await client.call('thread/read', { threadId, includeTurns: true });
    const { turns } = verifyThread(hydrated);
    if (!Array.isArray(turns)) throw Error('Invalid Codex chat history.');
    collect([...turns].reverse());
  }

  return { messages: messages.reverse(), truncated, ...(fileScope && { fileScope }) };
}

async function readCodexHistory(chatId, options, contents) {
  if (typeof chatId !== 'string' || !uuid.test(chatId)) throw Error('Invalid Codex chat ID.');
  return withAppServer(options, 'Codex chat context lookup', 'Could not read the selected Codex chat context.',
    client => readSelectedHistory(client, chatId.toLowerCase(), contents));
}

export function readCodexChatContext(chatId, options = {}) {
  return readCodexHistory(chatId, options, { includeMessages: true, includeFileScope: options.includeFileScope === true });
}

export async function readCodexFileScope(chatId, options = {}) {
  const { fileScope } = await readCodexHistory(chatId, options, { includeFileScope: true, turnId: options.turnId });
  return fileScope;
}
