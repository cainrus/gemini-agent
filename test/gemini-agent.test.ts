// What agy is launched with and how its result is judged. No network: a fake agy script stands
// in for the binary (GEMINI_AGENT_AGY), and worktree tests use a scratch git repo.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { main, type Io } from '../gemini-agent.ts';
import {
  agyBinary, buildAgyArgs, DENIED_EXIT, HEADLESS_CONTRACT, judge, modelId, parseAgyOutput, parseArgs,
  parseTimeoutMinutes, permissionsFor, READ_ONLY_ALLOW, runWithDeadline, TIMEOUT_EXIT, type Opts,
} from '../gemini-agent.ts';

const valueAfter = (args: string[], flag: string): string | undefined => args[args.indexOf(flag) + 1];

function opts(argv: string[]): Opts {
  const r = parseArgs(argv);
  assert.ok(r.ok, JSON.stringify(r));
  return r.opts;
}

test('modelId: variants map to the family, raw gemini ids pass, others refused', () => {
  assert.equal(modelId('low'), 'gemini-4-hydrogen-low');
  assert.equal(modelId('xhigh'), 'gemini-4-hydrogen-xhigh');
  assert.equal(modelId('gemini-3-flash'), 'gemini-3-flash');
  assert.equal(modelId('sol'), null);
});

test('parseArgs: default model high, flags only before the prompt', () => {
  const o = opts(['explain', '--json', 'output']);
  assert.equal(o.model, 'gemini-4-hydrogen-high');
  assert.equal(o.json, false);
  assert.equal(o.prompt, 'explain --json output');
  assert.deepEqual(opts(['--allow', 'command(npm test)', '--allow', 'command(ls)', 'p']).allow, ['command(npm test)', 'command(ls)']);
});

test('parseArgs: usage errors and help', () => {
  for (const argv of [['--bogus', 'p'], ['-m', 'sol', 'p'], ['--mode', 'yolo', 'p'], ['--read-only', '--mode', 'auto', 'p'], ['--timeout', 'x', 'p']]) {
    const r = parseArgs(argv);
    assert.ok(!r.ok && !r.help, argv.join(' '));
  }
  const h = parseArgs(['-h']);
  assert.ok(!h.ok && h.help);
});

test('--add-file becomes an absolute read_file rule, --add-dir an absolute agy --add-dir', () => {
  const r = parseArgs(['--add-file', 'a.m4a', '--add-file', '/x/b.mp4', '--add-dir', 'media', 'p'], '/home/u');
  assert.ok(r.ok);
  assert.deepEqual(r.opts.allow, ['read_file(/home/u/a.m4a)', 'read_file(/x/b.mp4)']);
  const args = buildAgyArgs(r.opts, { mode: 'plan', skipPermissions: false });
  assert.equal(valueAfter(args, '--add-dir'), '/home/u/media');
  assert.ok(JSON.parse(valueAfter(args, '--settings')!).permissions.allow.includes('read_file(/home/u/a.m4a)'));
});

test('parseTimeoutMinutes: default, explicit, 0 = no limit, junk rejected', () => {
  assert.equal(parseTimeoutMinutes(undefined), 60);
  assert.equal(parseTimeoutMinutes('0'), 0);
  assert.equal(parseTimeoutMinutes('2.5'), 2.5);
  for (const bad of ['', 'abc', '-1', 'Infinity']) assert.equal(parseTimeoutMinutes(bad), null, bad);
});

test('permissionsFor: read-only is plan; worktree approves all; --here only edits', () => {
  assert.deepEqual(permissionsFor({ readOnly: true }, true), { mode: 'plan', skipPermissions: false });
  assert.deepEqual(permissionsFor({ readOnly: false }, true), { mode: 'accept-edits', skipPermissions: true });
  assert.deepEqual(permissionsFor({ readOnly: false }, false), { mode: 'accept-edits', skipPermissions: false });
  assert.deepEqual(permissionsFor({ readOnly: false, mode: 'auto' }, false), { mode: 'auto', skipPermissions: false });
  assert.deepEqual(permissionsFor({ readOnly: false, mode: 'plan' }, true), { mode: 'plan', skipPermissions: false });
});

test('buildAgyArgs: contract before the prompt, json output, resume wins over continue, allow -> settings', () => {
  const o = opts(['--resume', 'abc', '-c', '--allow', 'command(npm test)', '--effort', 'low', 'do it']);
  const args = buildAgyArgs(o, { mode: 'accept-edits', skipPermissions: false });
  assert.equal(valueAfter(args, '--print'), `${HEADLESS_CONTRACT}\n\ndo it`);
  assert.equal(valueAfter(args, '--output-format'), 'json');
  assert.equal(valueAfter(args, '--conversation'), 'abc');
  assert.ok(!args.includes('--continue'));
  assert.deepEqual(JSON.parse(valueAfter(args, '--settings')!), { permissions: { allow: ['command(npm test)'] } });
  assert.equal(valueAfter(args, '--effort'), 'low');
  assert.ok(!args.includes('--dangerously-skip-permissions'));
  assert.ok(buildAgyArgs(opts(['p']), { mode: 'auto', skipPermissions: true }).includes('--dangerously-skip-permissions'));
});

test('buildAgyArgs: plan mode approves the read-only commands plus --allow, and nothing that writes', () => {
  const args = buildAgyArgs(opts(['--allow', 'command(cat)', '--allow', 'command(jq)', 'p']), { mode: 'plan', skipPermissions: false });
  const allow: string[] = JSON.parse(valueAfter(args, '--settings')!).permissions.allow;
  assert.deepEqual(allow, [...READ_ONLY_ALLOW, 'command(jq)']);
  for (const rule of READ_ONLY_ALLOW) assert.doesNotMatch(rule, /^command\((sed|find|rm|mv|git (commit|push|reset|checkout))/);
});

test('parseAgyOutput: last JSON line wins over a notice before it; junk is null', () => {
  const out = 'jetski: no output produced - a tool required...\n{"status":"SUCCESS","response":"x"}\n';
  assert.equal(parseAgyOutput(out)?.response, 'x');
  assert.equal(parseAgyOutput('plain text'), null);
  assert.equal(parseAgyOutput('[1,2]'), null);
});

test('judge: success, failure, denied with no answer, no JSON', () => {
  assert.equal(judge({ status: 'SUCCESS', response: 'ok' }, '').exit, 0);
  assert.equal(judge({ status: 'ERROR', response: '' }, '').exit, 1);
  const denied = judge({ status: 'SUCCESS', response: '', denied_actions: [{ action: 'command', display_name: 'Bash' }] }, '');
  assert.equal(denied.exit, DENIED_EXIT);
  assert.match(denied.notes.join(' '), /denied tools: Bash/);
  assert.equal(judge({ status: 'SUCCESS', response: 'partial', denied_actions: [{ action: 'command' }] }, '').exit, 0);
  assert.equal(judge(null, 'boom').exit, 1);
});

test('agyBinary: env override, then ~/.gemini/bin/agy, then PATH', () => {
  assert.equal(agyBinary({ GEMINI_AGENT_AGY: '/x/agy', HOME: '/h' }), '/x/agy');
  assert.equal(agyBinary({ HOME: '/h' }, () => true), '/h/.gemini/bin/agy');
  assert.equal(agyBinary({ HOME: '/h' }, () => false), 'agy');
});

test('runWithDeadline: collects stdout; a hung child is killed and reported as TIMEOUT', async () => {
  const ok = await runWithDeadline('sh', ['-c', 'echo hi; exit 3'], {}, 5000, 200);
  assert.deepEqual(ok, { code: 3, timedOut: false, stdout: 'hi\n' });
  const t0 = Date.now();
  const hung = await runWithDeadline('sleep', ['30'], {}, 300, 200);
  assert.equal(hung.code, TIMEOUT_EXIT);
  assert.ok(Date.now() - t0 < 5000);
});

// --- main() against a fake agy -------------------------------------------------------------

function scratch(): string {
  return fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'gemini-agent-test-'));
}

/** A fake agy: records its argv and cwd, optionally writes a file, prints a canned JSON line. */
function fakeAgy(dir: string, json: string, touch = false): string {
  const bin = path.join(dir, 'agy');
  const log = path.join(dir, 'argv.json');
  const body = [
    '#!/usr/bin/env node',
    `require('fs').writeFileSync(${JSON.stringify(log)}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }));`,
    touch ? "require('fs').writeFileSync('made-by-agent.txt', 'x');" : '',
    `console.log(${JSON.stringify(json)});`,
  ].join('\n');
  fs.writeFileSync(bin, body, { mode: 0o755 });
  return bin;
}

function io(argv: string[], cwd: string, bin: string): Io & { stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    argv, cwd, env: { ...process.env, GEMINI_AGENT_AGY: bin }, stdin: () => null,
    out: (s) => stdout.push(s), err: (s) => stderr.push(s), stdout, stderr,
  };
}

function gitRepo(): string {
  const repo = path.join(scratch(), 'proj');
  fs.mkdirSync(repo);
  const g = (...a: string[]) => execFileSync('git', a, { cwd: repo, stdio: 'ignore' });
  g('init', '-q');
  g('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init');
  return repo;
}

test('main --here: prints the answer, summary on stderr, exit 0', async () => {
  const dir = scratch();
  const bin = fakeAgy(dir, JSON.stringify({ conversation_id: 'c1', status: 'SUCCESS', response: 'ANSWER', num_turns: 2, usage: { input_tokens: 5 } }));
  const r = io(['--here', '--read-only', 'q'], dir, bin);
  assert.equal(await main(r), 0);
  assert.equal(r.stdout.join(''), 'ANSWER\n');
  assert.match(r.stderr.join(''), /conversation=c1 status=SUCCESS turns=2/);
  const seen = JSON.parse(fs.readFileSync(path.join(dir, 'argv.json'), 'utf8'));
  assert.equal(valueAfter(seen.argv, '--mode'), 'plan');
});

test('main --json prints the raw result', async () => {
  const dir = scratch();
  const bin = fakeAgy(dir, JSON.stringify({ status: 'SUCCESS', response: 'A' }));
  const r = io(['--here', '--json', 'q'], dir, bin);
  assert.equal(await main(r), 0);
  assert.deepEqual(JSON.parse(r.stdout.join('')), { status: 'SUCCESS', response: 'A' });
});

test('main: default worktree is removed when the agent changed nothing', async () => {
  const repo = gitRepo();
  const bin = fakeAgy(path.dirname(repo), JSON.stringify({ status: 'SUCCESS', response: 'A' }));
  const r = io(['look around'], repo, bin);
  assert.equal(await main(r), 0);
  const seen = JSON.parse(fs.readFileSync(path.join(path.dirname(repo), 'argv.json'), 'utf8'));
  assert.notEqual(seen.cwd, repo);
  assert.ok(seen.argv.includes('--dangerously-skip-permissions'));
  assert.ok(!fs.existsSync(seen.cwd), 'clean worktree must be removed');
  assert.match(r.stderr.join(''), /worktree removed/);
});

test('main: a worktree with changes is kept', async () => {
  const repo = gitRepo();
  const bin = fakeAgy(path.dirname(repo), JSON.stringify({ status: 'SUCCESS', response: 'A' }), true);
  const r = io(['edit things'], repo, bin);
  assert.equal(await main(r), 0);
  const seen = JSON.parse(fs.readFileSync(path.join(path.dirname(repo), 'argv.json'), 'utf8'));
  assert.ok(fs.existsSync(path.join(seen.cwd, 'made-by-agent.txt')));
  assert.match(r.stderr.join(''), /worktree kept: .*\(has changes\)/);
  execFileSync('git', ['worktree', 'remove', '--force', seen.cwd], { cwd: repo });
});

test('main: --resume implies --here; denied tool with no answer exits 3', async () => {
  const repo = gitRepo();
  const bin = fakeAgy(path.dirname(repo), JSON.stringify({ status: 'SUCCESS', response: '', denied_actions: [{ action: 'command', display_name: 'Bash' }] }));
  const r = io(['--resume', 'c9', 'go on'], repo, bin);
  assert.equal(await main(r), DENIED_EXIT);
  const seen = JSON.parse(fs.readFileSync(path.join(path.dirname(repo), 'argv.json'), 'utf8'));
  assert.equal(fs.realpathSync(seen.cwd), fs.realpathSync(repo));
  assert.equal(valueAfter(seen.argv, '--conversation'), 'c9');
});

test('main: usage error exits 2, --help exits 0 on stdout', async () => {
  const dir = scratch();
  const r = io(['--nope', 'q'], dir, '/bin/false');
  assert.equal(await main(r), 2);
  const h = io(['--help'], dir, '/bin/false');
  assert.equal(await main(h), 0);
  assert.match(h.stdout.join(''), /usage: gemini-agent/);
});
