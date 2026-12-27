// End-to-end tests for the downloader-cli command line (src/cli.mjs).
//
// Everything runs against a loopback HTTP server started in this process and
// temporary folders; nothing touches the Internet or Git. Each test gets its own
// DOWNLOADER_HOME (job state) and download folder, removed afterwards.
//
// CLI contracts under test:
//   download URL --dir DIR --json  -> one JSON object {id, status:'completed', path, bytes, ...}
//   add URL --dir DIR --background --json -> {id, ...} returned before the download finishes
//   status ID --json  -> job {id, status, ...}
//   list --json       -> array of jobs
//   pause ID --json   -> waits for the pause, returns the job with status 'paused'
//   resume ID --json  -> finishes in the foreground, returns status 'completed'

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = process.env.DOWNLOADER_CLI_UNDER_TEST ?? path.join(ROOT, 'src', 'cli.mjs');

const CMD_TIMEOUT_MS = 30_000;
const FAST_BODY = randomBytes(48 * 1024);
const FAST_ETAG = '"fast-v1"';

// Slow fixture: a fresh (non-Range) request gets a quick head start, then trickles
// so a pause always lands mid-transfer. Range requests (resume) are served promptly.
const SLOW_BODY = randomBytes(256 * 1024);
const SLOW_ETAG = '"slow-v1"';
const SLOW_HEAD_START = 8 * 1024;
const SLOW_CHUNK = 1024;
const SLOW_CHUNK_DELAY_MS = 60; // full trickle would take ~15 s, far longer than a pause needs

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

// ---------- loopback server fixture ----------

let server;
let base;
let tmpRoot;
/** Every request seen: { url, range, ifRange, sent, finished, aborted } */
let requests = [];

function parseRange(req, etag, size) {
  const ifRange = req.headers['if-range'];
  if (ifRange && ifRange !== etag) return null; // validator mismatch: send the whole body
  const m = /^bytes=(\d+)-$/.exec(req.headers.range ?? '');
  if (!m) return null;
  const start = Number(m[1]);
  return start < size ? start : -1;
}

function serve(req, res, body, etag, { slow }) {
  const record = {
    url: req.url,
    range: req.headers.range ?? null,
    ifRange: req.headers['if-range'] ?? null,
    sent: 0,
    finished: false,
    aborted: false,
  };
  requests.push(record);

  const start = parseRange(req, etag, body.length);
  if (start === -1) {
    res.writeHead(416, { 'content-range': `bytes */${body.length}` });
    res.end();
    return;
  }
  const from = start ?? 0;
  const headers = {
    'content-type': 'application/octet-stream',
    'accept-ranges': 'bytes',
    etag,
    'content-length': String(body.length - from),
  };
  if (start !== null) {
    headers['content-range'] = `bytes ${from}-${body.length - 1}/${body.length}`;
    res.writeHead(206, headers);
  } else {
    res.writeHead(200, headers);
  }
  if (req.method === 'HEAD') {
    res.end();
    return;
  }

  let offset = from;
  let timer = null;
  res.on('close', () => {
    clearTimeout(timer);
    if (!record.finished) record.aborted = true;
  });
  const write = (chunk) => {
    offset += chunk.length;
    record.sent += chunk.length;
    res.write(chunk);
  };
  const finish = () => {
    record.finished = true;
    res.end();
  };

  // Range requests and fast routes go out at once.
  if (!slow || start !== null) {
    write(body.subarray(offset));
    finish();
    return;
  }
  write(body.subarray(offset, offset + SLOW_HEAD_START));
  const tick = () => {
    if (res.destroyed) return;
    if (offset >= body.length) return finish();
    write(body.subarray(offset, offset + SLOW_CHUNK));
    timer = setTimeout(tick, SLOW_CHUNK_DELAY_MS);
  };
  timer = setTimeout(tick, SLOW_CHUNK_DELAY_MS);
}

before(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'downloader-cli-e2e-'));
  server = http.createServer((req, res) => {
    const { pathname } = new URL(req.url, 'http://127.0.0.1');
    if (pathname === '/fast.bin') return serve(req, res, FAST_BODY, FAST_ETAG, { slow: false });
    if (pathname === '/slow.bin') return serve(req, res, SLOW_BODY, SLOW_ETAG, { slow: true });
    requests.push({ url: req.url, range: null, ifRange: null, sent: 0, finished: true, aborted: false });
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  // Only the temporary data this file created.
  await rm(tmpRoot, { recursive: true, force: true });
});

// ---------- CLI runner ----------

function cleanEnv(home) {
  const env = { ...process.env, DOWNLOADER_HOME: home, NO_COLOR: '1' };
  for (const key of Object.keys(env)) {
    if (/^(https?|all|no)_proxy$/i.test(key) || key === 'NODE_USE_ENV_PROXY') delete env[key];
  }
  env.NO_PROXY = '127.0.0.1,localhost';
  return env;
}

/**
 * Run the CLI asynchronously (the fixture server lives in this process, so the
 * event loop must stay free). Resolves on process exit; if a detached background
 * worker inherited stdout, waits at most 1 s for the pipe to close.
 */
function runCli(args, { home, timeoutMs = CMD_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd: ROOT,
      env: cleanEnv(home),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let stdoutEnded = false;
    let settled = false;
    child.stdout.setEncoding('utf8').on('data', (d) => (stdout += d));
    child.stderr.setEncoding('utf8').on('data', (d) => (stderr += d));
    child.stdout.on('end', () => (stdoutEnded = true));

    const killer = setTimeout(() => {
      child.kill('SIGKILL');
      settle(
        new Error(
          `CLI timed out after ${timeoutMs} ms: ${args.join(' ')}\nstdout: ${stdout}\nstderr: ${stderr}`,
        ),
      );
    }, timeoutMs);

    function settle(err, value) {
      if (settled) return;
      settled = true;
      clearTimeout(killer);
      if (err) reject(err);
      else resolve(value);
    }

    child.on('error', (err) => settle(err));
    child.on('exit', async (code, signal) => {
      for (let waited = 0; !stdoutEnded && waited < 1000; waited += 20) await delay(20);
      child.stdout.destroy();
      child.stderr.destroy();
      settle(null, { code, signal, stdout, stderr });
    });
  });
}

/** Run a --json command, require exit 0 and exactly one JSON value on stdout. */
async function runJson(args, opts) {
  const r = await runCli(args, opts);
  assert.equal(
    r.code,
    0,
    `exit ${r.code} for "${args.join(' ')}"\nstdout: ${r.stdout}\nstderr: ${r.stderr}`,
  );
  let value;
  try {
    value = JSON.parse(r.stdout.trim());
  } catch (err) {
    assert.fail(`stdout of "${args.join(' ')}" is not a single JSON value: ${err.message}\n${r.stdout}`);
  }
  return value;
}

function assertJob(job, label) {
  assert.ok(
    job && typeof job === 'object' && !Array.isArray(job),
    `${label}: expected a job object, got ${JSON.stringify(job)}`,
  );
  assert.equal(typeof job.id, 'string', `${label}: job.id must be a string`);
  assert.ok(job.id.length > 0, `${label}: job.id must not be empty`);
  assert.equal(typeof job.status, 'string', `${label}: job.status must be a string`);
}

async function waitFor(predicate, { timeoutMs = 10_000, intervalMs = 25, what = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await delay(intervalMs);
  }
}

// ---------- per-test temp dirs ----------

let home;
let dir;

beforeEach(async () => {
  requests = [];
  home = await mkdtemp(path.join(tmpRoot, 'home-'));
  dir = await mkdtemp(path.join(tmpRoot, 'out-'));
});

afterEach(async () => {
  // Give any background worker a moment to notice it is done before its files go.
  await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

// ---------- tests ----------

describe('downloader-cli end to end', () => {
  test('prune previews and removes only finished records, keeping downloaded files', async () => {
    const job = await runJson(['download', `${base}/fast.bin`, '--dir', dir, '--json'], { home });
    const states = ['failed', 'paused', 'queued', 'running', 'interrupted', 'completed'];
    const ids = states.map((_, i) => String(i).padStart(12, '0'));
    for (const [i, status] of states.entries()) {
      const record = { ...job, id: ids[i], status, pid: process.pid };
      await writeFile(path.join(home, ids[i] + '.json'), JSON.stringify(record));
    }
    // A worker can still hold its lock just after writing the final status.
    await writeFile(path.join(home, ids[5] + '.lock'), String(process.pid));
    const before = await readdir(home);
    const expected = [job.id, ids[0]].sort();
    assert.deepEqual((await runJson(['prune', '--dry-run', '--json'], { home })).sort(), expected);
    assert.match((await runCli(['prune', '--dry-run'], { home })).stdout, /Would remove/);
    assert.equal((await runCli(['prune', job.id], { home })).code, 1);
    assert.deepEqual(await readdir(home), before);

    const result = await runCli(['prune', '--ndjson'], { home });
    assert.equal(result.code, 0);
    assert.deepEqual(result.stdout.trim().split('\n').map((line) => JSON.parse(line)).sort(), expected);
    const remaining = await runJson(['list', '--json'], { home });
    assert.deepEqual(remaining.map((j) => j.id).sort(), ids.slice(1));
    assert.deepEqual(await readFile(job.path), FAST_BODY);
    assert.deepEqual(await runJson(['prune', '--json'], { home }), []);
  });

  test('download --json saves the file in the foreground and reports one completed job', async () => {
    const url = `${base}/fast.bin`;
    const job = await runJson(['download', url, '--dir', dir, '--json'], { home });

    assertJob(job, 'download');
    assert.equal(job.status, 'completed');
    assert.equal(job.bytes, FAST_BODY.length);
    assert.equal(typeof job.path, 'string');
    assert.ok(path.isAbsolute(job.path), `path should be absolute: ${job.path}`);
    assert.equal(path.dirname(job.path), dir, 'file must land directly in --dir');

    const saved = await readFile(job.path);
    assert.equal(saved.length, FAST_BODY.length);
    assert.equal(sha256(saved), sha256(FAST_BODY), 'saved bytes must match the served body');
    assert.ok(
      requests.some((r) => r.url === '/fast.bin' && r.finished),
      'server must have served the file',
    );

    // The finished job is persisted under DOWNLOADER_HOME.
    const status = await runJson(['status', job.id, '--json'], { home });
    assertJob(status, 'status');
    assert.equal(status.id, job.id);
    assert.equal(status.status, 'completed');
    assert.equal(status.path, job.path);

    const list = await runJson(['list', '--json'], { home });
    assert.ok(Array.isArray(list), 'list --json must return an array');
    const listed = list.find((j) => j.id === job.id);
    assert.ok(listed, 'list must include the finished job');
    assert.equal(listed.status, 'completed');
  });

  test('a fresh DOWNLOADER_HOME lists no jobs', async () => {
    const list = await runJson(['list', '--json'], { home });
    assert.deepEqual(list, []);
  });

  test('download of a missing URL fails with a non-zero exit and no completed file', async () => {
    const r = await runCli(['download', `${base}/missing.bin`, '--dir', dir, '--json'], { home });
    assert.notEqual(r.code, 0, `expected failure, got exit 0\nstdout: ${r.stdout}`);
    await assert.rejects(stat(path.join(dir, 'missing.bin')), { code: 'ENOENT' });
  });

  test('download --sha256 verifies the file and reports sha256 in --json', async () => {
    const digest = sha256(FAST_BODY);
    const job = await runJson(
      ['download', `${base}/fast.bin`, '--dir', dir, '--sha256', digest, '--json'],
      { home },
    );
    assert.equal(job.status, 'completed');
    assert.equal(job.sha256, digest);
  });

  test('download --sha256 mismatch exits 1 with a clean error and no file', async () => {
    const wrong = sha256(Buffer.from('other'));
    const r = await runCli(
      ['download', `${base}/fast.bin`, '--dir', dir, '--sha256', wrong, '--json'],
      { home },
    );
    assert.equal(r.code, 1, `expected exit 1\nstdout: ${r.stdout}\nstderr: ${r.stderr}`);
    assert.match(r.stderr, /SHA-256 mismatch/);
    assert.deepEqual(await readdir(dir), []);
  });

  test('add --background, status, pause, status, resume finishes the same file with a Range request', async () => {
    const url = `${base}/slow.bin`;

    // 1. Background add returns before the download is done.
    const started = Date.now();
    const added = await runJson(['add', url, '--dir', dir, '--background', '--json'], {
      home,
      timeoutMs: 10_000,
    });
    const addMs = Date.now() - started;
    assertJob(added, 'add --background');
    assert.notEqual(added.status, 'completed', 'background add must return before completion');
    const fullTrickleMs = ((SLOW_BODY.length - SLOW_HEAD_START) / SLOW_CHUNK) * SLOW_CHUNK_DELAY_MS;
    assert.ok(addMs < fullTrickleMs, `add --background took ${addMs} ms, as long as the whole download`);
    const id = added.id;

    // 2. The worker really is downloading: the server is streaming the first request.
    const first = await waitFor(
      () => requests.find((r) => r.url === '/slow.bin' && r.range === null && r.sent > SLOW_HEAD_START),
      { what: 'the background worker to start downloading' },
    );
    assert.equal(first.finished, false, 'download should still be in progress');

    const running = await runJson(['status', id, '--json'], { home });
    assertJob(running, 'status while running');
    assert.equal(running.id, id);
    assert.ok(
      !['completed', 'paused', 'failed', 'error'].includes(running.status),
      `unexpected status while running: ${running.status}`,
    );

    const listed = await runJson(['list', '--json'], { home });
    assert.ok(Array.isArray(listed));
    assert.ok(
      listed.some((j) => j.id === id),
      'list must include the background job',
    );

    // 3. Pause waits until the worker has actually stopped.
    const paused = await runJson(['pause', id, '--json'], { home });
    assertJob(paused, 'pause');
    assert.equal(paused.id, id);
    assert.equal(paused.status, 'paused');

    // The server-side transfer was cut short, not completed.
    await waitFor(() => first.aborted, {
      timeoutMs: 5_000,
      what: 'the paused worker to close its connection',
    });
    assert.equal(first.finished, false);
    const sentAtPause = first.sent;
    assert.ok(sentAtPause < SLOW_BODY.length);

    // Nothing more is fetched while paused, and status agrees.
    await delay(300);
    assert.equal(first.sent, sentAtPause, 'no bytes may flow after pause returns');
    assert.equal(
      requests.filter((r) => r.url === '/slow.bin').length,
      1,
      'no new requests while paused',
    );
    const pausedStatus = await runJson(['status', id, '--json'], { home });
    assertJob(pausedStatus, 'status after pause');
    assert.equal(pausedStatus.status, 'paused');
    if (typeof pausedStatus.bytes === 'number') {
      assert.ok(
        pausedStatus.bytes > 0 && pausedStatus.bytes < SLOW_BODY.length,
        `paused bytes out of range: ${pausedStatus.bytes}`,
      );
    }

    // 4. Resume runs in the foreground to completion.
    const resumed = await runJson(['resume', id, '--json'], { home });
    assertJob(resumed, 'resume');
    assert.equal(resumed.id, id);
    assert.equal(resumed.status, 'completed');
    assert.equal(resumed.bytes, SLOW_BODY.length);
    assert.equal(typeof resumed.path, 'string');
    assert.equal(path.dirname(resumed.path), dir);

    const saved = await readFile(resumed.path);
    assert.equal(
      sha256(saved),
      sha256(SLOW_BODY),
      'resumed file must equal the served body byte for byte',
    );

    // It continued from the partial data with a validated Range request.
    const rangeReqs = requests.filter((r) => r.url === '/slow.bin' && r.range !== null);
    assert.ok(rangeReqs.length >= 1, 'resume must send a Range request');
    const resumeReq = rangeReqs.at(-1);
    const offset = Number(/^bytes=(\d+)-$/.exec(resumeReq.range)?.[1]);
    assert.ok(
      offset > 0 && offset < SLOW_BODY.length,
      `resume Range offset out of range: ${resumeReq.range}`,
    );
    assert.ok(
      offset <= sentAtPause,
      `resume offset ${offset} beyond bytes sent before pause (${sentAtPause})`,
    );
    assert.equal(
      resumeReq.ifRange,
      SLOW_ETAG,
      'resume must guard the Range with the saved ETag (If-Range)',
    );
    assert.equal(resumeReq.finished, true);

    const done = await runJson(['status', id, '--json'], { home });
    assert.equal(done.status, 'completed');
    assert.equal(done.path, resumed.path);

    // No stray partial files are left next to the result.
    assert.deepEqual(await readdir(dir), [path.basename(resumed.path)]);
  });
  
test('list --ndjson streams one JSON record per line and rejects --json --ndjson', async () => {
const empty = await runCli(['list', '--ndjson'], { home });
assert.equal(empty.code, 0, empty.stderr);
assert.equal(empty.stdout.trim(), '');

const downloaded = await runJson(
['download', `${base}/fast.bin`, '--dir', dir, '--json'],
{ home },
);
assertJob(downloaded, 'download before ndjson list');

const res = await runCli(['list', '--ndjson'], { home });
assert.equal(res.code, 0, res.stderr);
const lines = res.stdout.trim().split('\n');
assert.equal(lines.length, 1);
const record = JSON.parse(lines[0]);
assertJob(record, 'list --ndjson');
assert.equal(record.id, downloaded.id);

const conflict = await runCli(['list', '--json', '--ndjson'], { home });
assert.equal(conflict.code, 1);
assert.match(conflict.stderr, /Use either --json or --ndjson/);
});
});
