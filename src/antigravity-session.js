import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { hash, save } from './storage.js';

const keyPattern = /^[0-9a-f]{64}$/;
const cancelled = 'Antigravity review was cancelled.';
const invalidWorkspace = 'Antigravity review workspace could not be verified.';
const invalidMapping = 'Antigravity review session mapping could not be verified.';
const customizationEntries = ['.agents', '.agent', '_agents', '_agent', 'AGENTS.md', 'GEMINI.md'];

export function validAntigravitySessionId(id) {
  return typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id);
}

function createDirectory(directory) {
  try {
    fs.mkdirSync(directory, {mode:0o700});
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  if (!fs.lstatSync(directory).isDirectory() || fs.realpathSync.native(directory) !== directory) throw Error();
}

function lockAddress(directory) {
  if (process.platform === 'win32') {
    return {path:'\\\\.\\pipe\\yo-po-acp-' + hash(directory.toLowerCase())};
  }
  const name = hash(directory);
  if (process.platform === 'linux') return {path:'\0yo-po-acp-' + name};
  // BSD/macOS Unix sockets leave a file after a crash. Use a local-only port so
  // the lock still releases when its owner exits. A collision only makes it wait.
  return {host:'127.0.0.1', port:49152 + (parseInt(name.slice(0, 4), 16) % 16384)};
}

async function acquire(directory, deadline, signal) {
  const address = lockAddress(directory);
  let busy = false;
  while (!signal?.aborted) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      if (busy) {
        throw Object.assign(Error('Antigravity review timed out waiting for this conversation.'),
          {code:'ANTIGRAVITY_CONVERSATION_BUSY'});
      }
      throw Object.assign(Error('Antigravity review timed out.'), {code:'ANTIGRAVITY_UNAVAILABLE'});
    }
    const server = net.createServer(socket => socket.destroy());
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen({...address, exclusive:true}, resolve);
      });
      return () => new Promise(resolve => server.close(resolve));
    } catch (error) {
      if (error.code !== 'EADDRINUSE') throw Error('Could not lock the Antigravity review conversation.');
      busy = true;
      await delay(Math.min(remaining, 75), undefined, {signal}).catch(() => { throw Error(cancelled); });
    }
  }
  throw Error(cancelled);
}

function readSession(file, sessionKey) {
  try {
    const stat = fs.lstatSync(file, {throwIfNoEntry:false});
    if (!stat) return undefined;
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 512) throw Error();
    const record = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (record?.version !== 1 || record.sessionKey !== sessionKey || !validAntigravitySessionId(record.sessionId)) throw Error();
    return record.sessionId;
  } catch {
    throw Error(invalidMapping);
  }
}

function inheritsProjectCustomizations(workspace) {
  // The CLI discovers project customizations above the workspace up to its Git root.
  let directory = path.dirname(workspace);
  let found = false;
  while (true) {
    found ||= customizationEntries.some(entry => fs.lstatSync(path.join(directory, entry), {throwIfNoEntry:false}));
    if (fs.lstatSync(path.join(directory, '.git'), {throwIfNoEntry:false})) return found;
    const parent = path.dirname(directory);
    if (parent === directory) return false;
    directory = parent;
  }
}

function verifyWorkspace(directory, agentName, profile) {
  try {
    if (inheritsProjectCustomizations(path.join(directory, 'workspace'))) throw Error();
    for (const name of ['workspace', '.agents', 'agents']) {
      directory = path.join(directory, name);
      createDirectory(directory);
      const child = name === 'workspace' ? '.agents' : name === '.agents' ? 'agents' : agentName + '.md';
      if (fs.readdirSync(directory).some(entry => entry !== child)) throw Error();
    }
    const file = path.join(directory, agentName + '.md');
    try {
      fs.writeFileSync(file, profile, {flag:'wx', mode:0o600});
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size !== Buffer.byteLength(profile) || fs.readFileSync(file, 'utf8') !== profile) throw Error();
  } catch {
    throw Error(invalidWorkspace);
  }
}

export async function withAntigravitySession({home, sessionKey, deadline, signal, agentName, profile}, run) {
  if (typeof home !== 'string' || !home.trim() || typeof sessionKey !== 'string' || !keyPattern.test(sessionKey)) {
    throw Error('Invalid Antigravity review session profile or key.');
  }

  let directory;
  try {
    fs.mkdirSync(home, {recursive:true, mode:0o700});
    const root = path.join(fs.realpathSync.native(home), 'antigravity-sessions');
    createDirectory(root);
    directory = path.join(root, sessionKey);
    createDirectory(directory);
  } catch {
    throw Error(invalidWorkspace);
  }

  const unlock = await acquire(directory, deadline, signal);
  try {
    if (signal?.aborted) throw Error(cancelled);
    const file = path.join(directory, 'session.json');
    const sessionId = readSession(file, sessionKey);
    verifyWorkspace(directory, agentName, profile);
    return await run({
      cwd:path.join(directory, 'workspace'),
      sessionId,
      remember(id) {
        try {
          save(file, {version:1, sessionKey, sessionId:id});
        } catch {
          throw Error('Could not save the Antigravity review session mapping.');
        }
      }
    });
  } finally {
    await unlock();
  }
}
