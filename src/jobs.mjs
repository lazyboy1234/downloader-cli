import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, uptime } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { downloadHttp } from './http.mjs';
import { downloadTorrent } from './torrent.mjs';
import { sanitize } from './search.mjs';

const home = resolve(process.env.DOWNLOADER_HOME || join(homedir(), '.downloader-cli'));
const idPattern = /^[a-f0-9]{12}$/;
function file(id, ext = 'json') {
  if (!idPattern.test(id)) throw new Error('Invalid job ID');
  return join(home, id + '.' + ext);
}
function save(job) {
  const tmp = file(job.id, randomUUID());
  job.updated = new Date().toISOString();
  writeFileSync(tmp, JSON.stringify(job), { mode: 0o600, flag: 'wx' });
  renameSync(tmp, file(job.id));
}
function alive(pid, since) {
  if (since && since < Date.now() - (uptime() + 10) * 1000) return false;
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}
function load(id) {
  const path = file(id);
  if (!existsSync(path)) throw new Error('No job with ID ' + id);
  const job = JSON.parse(readFileSync(path, 'utf8'));
  if (job.id !== id) throw new Error('Damaged job record');
  if (job.status === 'running' && !alive(job.pid, Date.parse(job.updated))) job.status = 'interrupted';
  return job;
}
function visible({ url, pid, ...job }) {
  return job;
}
export const status = (id) => visible(load(id));
export function list() {
  if (!existsSync(home)) return [];
  return readdirSync(home)
    .filter((f) => f.endsWith('.json') && idPattern.test(f.slice(0, -5)))
    .map((f) => {
      const id = f.slice(0, -5);
      try {
        return status(id);
      } catch {
        return { id, status: 'unreadable', updated: '' };
      }
    })
    .sort((a, b) => b.updated.localeCompare(a.updated));
}

export function createJob(source, dir, name, sha256) {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const id = randomUUID().replaceAll('-', '').slice(0, 12);
  const target = source.hash ? join(dir, 'download-' + id) : dir;
  const job = {
    id,
    ...source,
    dir: target,
    name,
    ...(sha256 ? { sha256 } : {}),
    received: 0,
    total: source.size || null,
    status: 'queued',
  };
  save(job);
  return id;
}

export function safeError(err) {
  return sanitize(String(err.message || err).replace(/https?:\/\/\S+/gi, '[URL]'), 300);
}

export async function run(id, { onUpdate, background } = {}) {
  const job = load(id);
  if (!['paused', 'queued', 'interrupted', 'failed'].includes(job.status))
    throw new Error('Job is ' + job.status);
  if (background) {
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), id], {
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, DOWNLOADER_HOME: home },
    });
    child.unref();
    for (let n = 0; n < 100; n++) {
      await sleep(50);
      const next = load(id);
      if (next.pid === child.pid || next.updated !== job.updated) {
        if (next.status === 'failed') throw new Error(next.error + ' (job ' + id + ')');
        return visible(next);
      }
      if (!alive(child.pid)) break;
    }
    throw new Error('Worker did not start. Check status for ' + id);
  }

  const lock = file(id, 'lock');
  if (existsSync(lock)) {
    const [pid, since] = readFileSync(lock, 'utf8').split(' ').map(Number);
    if (!pid || alive(pid, since)) throw new Error('Worker already running');
    rmSync(lock, { force: true });
  }
  writeFileSync(lock, process.pid + ' ' + Date.now(), { flag: 'wx', mode: 0o600 });
  const controller = new AbortController();
  const pause = () => controller.abort();
  const control = file(id, 'pause');
  let last = 0;
  const timer = setInterval(() => {
    if (existsSync(control)) pause();
  }, 150);
  process.once('SIGINT', pause);
  process.once('SIGTERM', pause);
  try {
    rmSync(control, { force: true });
    delete job.error;
    job.status = 'running';
    job.pid = process.pid;
    save(job);
    const onProgress = ({ received, total }) => {
      job.received = received;
      job.total = total;
      if (Date.now() - last < 400) return;
      last = Date.now();
      save(job);
      onUpdate?.(visible(job));
    };
    const options = { dir: job.dir, name: job.name, sha256: job.sha256, signal: controller.signal, onProgress };
    const result = job.hash
      ? await downloadTorrent(job.hash, options)
      : await downloadHttp(job.url, options);
    Object.assign(job, result, { received: result.bytes, total: result.bytes, status: 'completed' });
    delete job.url;
  } catch (err) {
    job.status = controller.signal.aborted ? 'paused' : 'failed';
    if (job.status === 'failed') job.error = safeError(err);
  } finally {
    clearInterval(timer);
    process.off('SIGINT', pause);
    process.off('SIGTERM', pause);
    try {
      save(job);
    } finally {
      rmSync(control, { force: true });
      rmSync(lock, { force: true });
    }
  }
  if (job.error) throw new Error(job.error + ' (job ' + id + ')');
  return visible(job);
}

// Ask the worker to stop itself. Never signal a PID copied from a state file.
export async function pauseJob(id) {
  const job = status(id);
  if (job.status === 'paused') return job;
  if (job.status !== 'running') throw new Error('Job is ' + job.status);
  const marker = file(id, 'pause');
  if (!existsSync(marker)) writeFileSync(marker, '', { mode: 0o600, flag: 'wx' });
  for (let n = 0; n < 100; n++) {
    await sleep(100);
    const current = status(id);
    if (current.status !== 'running' && !existsSync(file(id, 'lock'))) return current;
  }
  throw new Error('Pause still pending. Check status for ' + id);
}
export function prune({ dryRun = false } = {}) {
  const ids = [];
  const finished = (job) => job.status === 'completed' || job.status === 'failed';
  for (const job of list()) {
    if (!finished(job)) continue;
    const { id } = job;
    const lock = file(id, 'lock');
    if (dryRun) {
      if (!existsSync(lock)) ids.push(id);
      continue;
    }
    // A failed job can be resumed between listing and removal. Take the same
    // lock as the worker and check its current status before unlinking it.
    try {
      writeFileSync(lock, process.pid + ' ' + Date.now(), { flag: 'wx', mode: 0o600 });
    } catch (err) {
      if (err.code === 'EEXIST') continue;
      throw err;
    }
    try {
      if (existsSync(file(id)) && finished(status(id))) {
        rmSync(file(id));
        ids.push(id);
      }
    } finally {
      rmSync(lock, { force: true });
    }
  }
  return ids;
}

export function forget(id) {
  const job = status(id);
  if (job.status === 'running') throw new Error('Pause the job before removing it');
  rmSync(file(id));
  return { id, status: 'removed' };
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  run(process.argv[2]).catch(() => {
    process.exitCode = 1;
  });
}
