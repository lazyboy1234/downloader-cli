#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import { searchMovies, sanitize, parseQuery, normTitle } from './search.mjs';
import { parseDownloadUrl, validateName, validateSha256 } from './http.mjs';
import { infoHash } from './torrent.mjs';
import { available, inspect } from './media.mjs';
import { createJob, status, list, run, pauseJob, forget, safeError } from './jobs.mjs';

const version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url))).version;
const help = `downloader-cli ${version}   Search, download and inspect media

  search TITLE               Ranked matches with stable IDs
  download TITLE --top       Get the first result (default)
  download TITLE --pick 3    Get a specific rank, starting at 1
  download URL|MAGNET|HASH   Use a direct link or a search result ID
  list                       List jobs, newest first
  status ID                  See current progress and output path
  pause ID / resume ID       Keep partial files between runs
  forget ID                  Remove an inactive record, keep its files
  inspect FILE               Read duration and streams with ffprobe
  doctor                     Check installed tools

  -q, --quality 1080p        Filter by 480p, 720p, 1080p, 2160p or 4K
  -y, --year 1968            Match a release year
  -l, --limit 10             Show up to 50 results
  -d, --dir PATH             Save under this folder (default ~/Downloads)
  -n, --name FILE            Name a direct HTTP download
  -b, --background           Start a detached job and return its ID
      --sha256 HEX           Verify a direct HTTP download against this SHA-256 digest
      --retries N            Direct HTTP retries, 0 to 10 (default 3)
      --timeout SEC          Direct HTTP inactivity timeout, 1 to 300 seconds (default 30)
      --dry-run              Preview the selected result without downloading
      --json                 Emit a single JSON value for an agent or script
      --ndjson               Emit one JSON record per line (NDJSON)
  -h, --help                 Show help
  -v, --version              Print version

Examples
  downloader-cli search "Night of the Living Dead" --year 1968 --json
  downloader-cli download "Night of the Living Dead" --top --dry-run
  downloader-cli download https://example.org/file.mp4 -d ./media --background
  downloader-cli inspect ./media/file.mp4 --json`;

const string = (short) => ({ type: 'string', short });
const bool = (short) => (short ? { type: 'boolean', short } : { type: 'boolean' });
const flags = {
  quality: string('q'),
  year: string('y'),
  limit: string('l'),
  dir: string('d'),
  name: string('n'),
  pick: string('p'),
  top: bool(),
  background: bool('b'),
  sha256: { type: 'string' },
  retries: { type: 'string' },
  timeout: { type: 'string' },
  'dry-run': bool(),
  json: bool(),
  ndjson: bool(),
  help: bool('h'),
  version: bool('v'),
};

function number(raw, def) {
  if (raw === undefined) return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 50) throw new Error('Choose a number from 1 to 50');
  return n;
}
function httpInteger(flag, raw, min, max) {
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || value < min || value > max)
    throw new Error(`${flag} must be an integer from ${min} to ${max}`);
  return value;
}
function size(n) {
  if (!n) return '0 B';
  const i = Math.min(Math.floor(Math.log2(n) / 10), 4);
  return (n / 1024 ** i).toFixed(i ? 1 : 0) + ' ' + ['B', 'KiB', 'MiB', 'GiB', 'TiB'][i];
}
function summary(j) {
  const pct = j.total ? '  ' + Math.floor((100 * j.received) / j.total) + '%' : '';
  return [j.id, j.status + pct, sanitize(j.path || j.title, 1000), j.error].filter(Boolean).join('   ');
}
function emit(value, text) {
  if (ndjson) {
    if (Array.isArray(value)) {
      for (const item of value) console.log(JSON.stringify(item));
      } else {
      console.log(JSON.stringify(value));
    }
    return;
  }
  console.log(json ? JSON.stringify(value) : text);
}
function displayMatch(r) {
  return [
    String(r.rank).padStart(2) + '.',
    r.title + ' (' + r.year + ')',
    r.quality,
    r.codec,
    size(r.size),
    r.seeds + ' seeds',
  ].join('  ');
}

async function main() {
  const {
    values: o,
    positionals: [command, ...args],
  } = parseArgs({ options: flags, allowPositionals: true });
  if (o.json && o.ndjson) throw new Error('Use either --json or --ndjson');
  if (o.version) return emit({ version }, version);
  if (!command || o.help || command === 'help') return emit({ help }, help);
  const input = args.join(' ').trim();
  const directHttp = ['download', 'get', 'add'].includes(command) && /^https?:/i.test(input);
  if (!directHttp && (o.retries !== undefined || o.timeout !== undefined))
    throw new Error('--retries and --timeout are only available for direct HTTP downloads');
  if (
    args.length > 1 &&
    (command === 'inspect' || args.some((arg) => /^(https?:|magnet:|[a-f0-9]{40}$)/i.test(arg)))
  ) {
    throw new Error('Pass only one URL, file, magnet or result ID at a time');
  }
  if (command === 'doctor') {
    const report = {
      version,
      node: process.versions.node,
      aria2c: available('aria2c'),
      ffprobe: available('ffprobe'),
    };
    return emit(
      report,
      'downloader-cli ' +
        version +
        '   Node ' +
        report.node +
        '\nMagnets    ' +
        (report.aria2c ? 'ready' : 'install aria2') +
        '\nInspect    ' +
        (report.ffprobe ? 'ready' : 'install FFmpeg'),
    );
  }
  if (command === 'list') {
    const jobs = list();
    return emit(jobs, jobs.map(summary).join('\n') || 'No jobs yet.');
  }
  if (!input) throw new Error('Missing input. See downloader-cli --help');
  if (command === 'inspect') {
    const media = inspect(input);
    return emit(
      media,
      [
        media.path,
        size(media.bytes),
        media.duration + ' s',
        ...media.streams.map((s) => s.codec_type + ' ' + s.codec_name),
      ].join('  '),
    );
  }
  if (['status', 'pause', 'forget'].includes(command)) {
    const job = await { status, pause: pauseJob, forget }[command](input);
    return emit(job, summary(job));
  }
  if (!['search', 'download', 'get', 'add', 'resume'].includes(command))
    throw new Error('Unknown command. See downloader-cli --help');
  if (o.top && o.pick !== undefined) throw new Error('Use either --top or --pick');
  const sha256 = validateSha256(o.sha256);
  const rank = number(o.pick, 1);
  const limit = number(o.limit, Math.max(10, rank));
  if (rank > limit) throw new Error('--pick exceeds --limit');
  const dir = resolve(o.dir || join(homedir(), 'Downloads'));
  let id;
  if (command === 'resume') {
    if (o['dry-run']) throw new Error('Use status ID to inspect a paused job');
    id = input;
  } else {
    let source;
    if (directHttp) {
      const url = parseDownloadUrl(input);
      if (o.name !== undefined) o.name = validateName(o.name);
      source = {
        url: url.href,
        title: sanitize(o.name || url.pathname.split('/').pop() || url.hostname),
      };
      if (o.retries !== undefined) source.retries = httpInteger('--retries', o.retries, 0, 10);
      if (o.timeout !== undefined) source.timeoutMs = httpInteger('--timeout', o.timeout, 1, 300) * 1000;
    } else if (command !== 'search' && /^(magnet:|[a-f0-9]{40}$)/i.test(input)) {
      const hash = infoHash(input);
      source = { hash, title: 'Magnet ' + hash.slice(0, 12) };
    } else {
      if (/^[a-z][\w+.-]*:\/\//i.test(input)) throw new Error('Unsupported URL scheme');
      const results = (await searchMovies(input, { quality: o.quality, year: o.year, limit })).map(
        ({ magnet, ...row }, i) => ({ rank: i + 1, ...row }),
      );
      const parsed = parseQuery(input);
      const titles = [parsed.title, parsed.title + ' ' + (parsed.year || '')].map(normTitle);
      for (const row of results) row.exact = titles.includes(normTitle(row.title));
      if (command === 'search') {
        return emit(results, results.map(displayMatch).join('\n') || 'No matches.');
      }
      source = results[rank - 1];
      if (!source)
        throw new Error(
          'No match at rank ' + rank + ' (' + results.length + ' results). Nothing downloaded.',
        );
      if (!source.exact && o.pick === undefined && !o.top && !o['dry-run']) {
        throw new Error('No exact title match. Check search results, then specify --top or --pick N.');
      }
    }
    if (source.hash && o.name !== undefined)
      throw new Error('--name is only available for direct links');
    if (sha256 && !source.url)
      throw new Error('--sha256 is only available for direct HTTP downloads');
    if (o['dry-run']) {
      const { url, ...preview } = source;
      return emit(
        { ...preview, dir, dryRun: true },
        source.rank ? displayMatch(source) : source.title + ' → ' + dir,
      );
    }
    if (source.hash && !available('aria2c'))
      throw new Error('Install aria2 for movie and magnet downloads');
    id = createJob(source, dir, o.name, sha256);
  }
  const interactive = !json && !ndjson && !o.background && process.stderr.isTTY;
  if (interactive) process.stderr.write('Job ' + id + '   Ctrl+C to pause\n');
  const onUpdate = interactive
    ? (job) =>
        process.stderr.write(
          '\r' + size(job.received) + ' / ' + (job.total ? size(job.total) : '?') + '    ',
        )
    : undefined;
  const job = await run(id, { background: o.background, onUpdate });
  if (interactive) process.stderr.write('\n');
  emit(job, summary(job));
  if (!o.background && job.status !== 'completed') process.exitCode = 2;
}
const json = process.argv.slice(2).includes('--json');
const ndjson = process.argv.slice(2).includes('--ndjson');
main().catch((err) => {
  const error = safeError(err);
  console.error(json || ndjson ? JSON.stringify({ error }) : 'downloader-cli: ' + error);
  process.exitCode = 1;
});
