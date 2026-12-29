import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { completionScript, COMMANDS, FLAGS } from '../src/completion.mjs';

const CLI = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });

test('completion scripts cover every subcommand and flag', () => {
  for (const shell of ['bash', 'zsh', 'fish']) {
    const script = completionScript(shell);
    for (const [name] of COMMANDS) assert.ok(script.includes(name), `${shell} missing ${name}`);
    for (const [long] of FLAGS) assert.ok(script.includes(long), `${shell} missing --${long}`);
  }
  assert.match(completionScript('bash'), /complete -F _downloader_cli downloader-cli/);
  assert.match(completionScript('zsh'), /^#compdef downloader-cli/);
  assert.match(completionScript('fish'), /complete -c downloader-cli/);
});

test('completion command prints the script and rejects bad input', () => {
  for (const shell of ['bash', 'zsh', 'fish']) {
    const result = run('completion', shell);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), completionScript(shell).trim());
  }
  const json = run('completion', 'bash', '--json');
  assert.equal(JSON.parse(json.stdout).shell, 'bash');
  for (const args of [['completion'], ['completion', 'powershell'], ['completion', 'bash', 'zsh']]) {
    const result = run(...args);
    assert.equal(result.status, 1, args.join(' '));
    assert.match(result.stderr, /completion <bash\|zsh\|fish>|Unknown shell/);
  }
  assert.match(run('--help').stdout, /completion bash\|zsh\|fish/);
});
