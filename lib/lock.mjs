import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

function* acquire(file, { timeoutMs = 1200, staleMs = 10_000, onTimeout } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const token = randomUUID();
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      fs.writeFileSync(file, JSON.stringify({ pid: process.pid, token, ts: Date.now() }), { flag: 'wx', mode: 0o600 });
      return token;
    } catch (error) { if (error.code !== 'EEXIST') throw error; }
    if (removeLock(file, null, staleMs)) continue;
    if (Date.now() >= deadline) throw onTimeout?.() ?? Object.assign(new Error('文件锁等待超时。'), { code: 'lock_timeout' });
    yield Math.min(15 + Math.random() * 20, deadline - Date.now());
  }
}

// Serialize release and stale cleanup for the same observed file, never its successor.
function removeLock(file, token, staleMs) {
  try {
    const seen = fs.lstatSync(file);
    if (!token && Date.now() - seen.mtimeMs <= staleMs) return false;
    const marker = `${file}.claim-${seen.dev}-${seen.ino}-${seen.mtimeMs}`;
    try { fs.writeFileSync(marker, '', { flag: 'wx', mode: 0o600 }); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      // Recover a claim left by a process killed inside this short critical section.
      if (Date.now() - fs.lstatSync(marker).mtimeMs > 10_000) removeLock(marker, null, 10_000);
      return false;
    }
    try {
      const now = fs.lstatSync(file);
      if (seen.dev !== now.dev || seen.ino !== now.ino || seen.mtimeMs !== now.mtimeMs) return false;
      if (token) {
        if (!now.isFile() || JSON.parse(fs.readFileSync(file, 'utf8'))?.token !== token) return false;
        fs.unlinkSync(file);
      } else {
        const stale = file + '.stale-' + randomUUID();
        fs.renameSync(file, stale);
        fs.rmSync(stale, { recursive: true, force: true });
      }
      return true;
    } finally { fs.rmSync(marker, { force: true }); }
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    return false;
  }
}

export async function withFileLock(lockPath, fn, options) {
  const lock = acquire(lockPath, options);
  let step = lock.next();
  while (!step.done) { await sleep(step.value); step = lock.next(); }
  try { return await fn(); } finally { removeLock(lockPath, step.value); }
}

const pause = new Int32Array(new SharedArrayBuffer(4));
export function withFileLockSync(lockPath, fn, options) {
  const lock = acquire(lockPath, options);
  let step = lock.next();
  while (!step.done) { Atomics.wait(pause, 0, 0, step.value); step = lock.next(); }
  try { return fn(); } finally { removeLock(lockPath, step.value); }
}
