#!/usr/bin/env -S node --experimental-strip-types --disable-warning=ExperimentalWarning
// gemini-agent - hand one task to a headless Gemini agent: Google's Antigravity CLI (`agy -p`),
// logged in with your Google account, so a run spends that account's quota and no API money.
//
// Safety rails around `agy -p`: a fresh git worktree by default (removed when the agent changed
// nothing, kept when it edited or committed), --read-only (plan mode plus read commands only),
// --resume, a wall-clock deadline with exit 124, and exit 3 instead of a silent empty answer when
// headless mode denied a tool. One file, no dependencies, Node >= 22, no build step.
import { spawn, execFileSync, type SpawnOptions } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs as nodeParseArgs } from 'node:util';


/** Short names for the model ids `agy models` lists; a raw `gemini-*` id passes through. */
export const VARIANTS = ['low', 'medium', 'high', 'xhigh'] as const;
/** The model family behind the variants (06.12.2026: the only family `agy models` lists). */
export const MODEL_FAMILY = 'gemini-4-hydrogen';
export const DEFAULT_VARIANT = 'high';
export const MODES = ['plan', 'accept-edits', 'auto'] as const;
export type Mode = (typeof MODES)[number];

/** Wall-clock limit of a run, minutes. */
export const DEFAULT_TIMEOUT_MIN = 60;
/** Same code as timeout(1): the caller can tell TIMEOUT from a failure of the agent. */
export const TIMEOUT_EXIT = 124;
/** The agent ended without an answer because headless mode denied a tool it needed. */
export const DENIED_EXIT = 3;
export const USAGE_EXIT = 2;
const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * Prepended to every prompt: agy has no --append-system-prompt. In print mode the process ends
 * with the turn, so nothing can be waited for afterwards.
 */
export const HEADLESS_CONTRACT =
  'You run headless as a one-shot subagent. The process exits when your turn ends, and nothing reaches you after that. ' +
  'Never end by saying you are waiting for something. Your last message must be the complete final report the caller asked for; ' +
  'if part of the work could not be done, say so in that report.';

export type Opts = {
  /** Full model id passed to `agy --model`. */
  model: string;
  effort?: string;
  here: boolean;
  keep: boolean;
  cont: boolean;
  resume?: string;
  readOnly: boolean;
  mode?: Mode;
  /** Rules for agy's settings `permissions.allow`, e.g. `command(npm test)`. */
  allow: string[];
  /** Absolute directories added to the agent's workspace (`agy --add-dir`). */
  addDirs: string[];
  sandbox: boolean;
  json: boolean;
  schema?: string;
  /** Wall-clock limit, minutes; 0 = none. */
  timeoutMin: number;
  prompt: string;
};

export type ParseResult = { ok: true; opts: Opts } | { ok: false; help: true } | { ok: false; help: false; error: string };

export const USAGE = `gemini-agent - one task for a headless Gemini agent (Antigravity CLI, Google account quota)

usage: gemini-agent [-m low|medium|high|xhigh|gemini-*] [options] "<prompt>"

  -m, --model <v>       ${VARIANTS.join('|')} (${MODEL_FAMILY}-<v>) or a raw gemini-* id. default: ${DEFAULT_VARIANT}
      --effort <e>      agy --effort (low|medium|high|xhigh|max); unset = the model's own
      --here            run in the current directory instead of a fresh worktree
      --keep            keep the worktree even if the agent changed nothing
  -c, --continue        continue the last conversation in this dir (implies --here)
      --resume <id>     resume a conversation by id (printed after each run; implies --here)
      --read-only       plan mode: edits are refused, only read commands are approved (cat, grep,
                        rg, ls, git log/show/diff/grep/blame ...; READ_ONLY_ALLOW) plus --allow
      --mode <m>        ${MODES.join('|')}: default accept-edits. In a worktree every tool is
                        approved; with --here shell commands are denied unless --allow names
                        them. auto is refused by agy on some accounts (it then warns, runs default)
      --allow <rule>    add an agy permissions.allow rule, a command prefix: "command(npm test)"; repeatable
      --add-file <path> let the agent read one file outside its workspace (an audio or video
                        file, say); it becomes a read_file(<absolute path>) rule. Repeatable
      --add-dir <dir>   add a whole directory to the workspace (agy --add-dir). Repeatable
      --sandbox         agy --sandbox (terminal restrictions)
      --json            print agy's JSON result instead of the answer text
      --schema <s>      JSON schema (inline or a path) the final answer must follow
      --timeout <min>   wall-clock limit, default ${DEFAULT_TIMEOUT_MIN}; 0 = none. At the limit the agent is
                        killed and the exit code is ${TIMEOUT_EXIT} (TIMEOUT)
  -h, --help
  The prompt may also come on stdin.

The agent is Google's own (Antigravity), not Claude Code: it reads GEMINI.md, not CLAUDE.md. Put everything the task needs into the prompt.

stdout: the answer (or the JSON with --json). stderr: a line with the conversation id, turns and tokens.
Exit: 0 done, 1 the agent failed, ${USAGE_EXIT} usage, ${DENIED_EXIT} no answer because a tool was denied, ${TIMEOUT_EXIT} TIMEOUT.
Binary: GEMINI_AGENT_AGY, else ~/.gemini/bin/agy, else agy on PATH.`;

const OPTIONS = {
  model: { type: 'string', short: 'm' },
  effort: { type: 'string' },
  here: { type: 'boolean' },
  keep: { type: 'boolean' },
  continue: { type: 'boolean', short: 'c' },
  resume: { type: 'string' },
  'read-only': { type: 'boolean' },
  mode: { type: 'string' },
  allow: { type: 'string', multiple: true },
  'add-file': { type: 'string', multiple: true },
  'add-dir': { type: 'string', multiple: true },
  sandbox: { type: 'boolean' },
  json: { type: 'boolean' },
  schema: { type: 'string' },
  timeout: { type: 'string' },
  help: { type: 'boolean', short: 'h' },
} as const;

/** Minutes from --timeout; 0 means no limit; null for anything that is not a finite number >= 0. */
export function parseTimeoutMinutes(v: string | undefined): number | null {
  if (v === undefined) return DEFAULT_TIMEOUT_MIN;
  if (v.trim() === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/** A variant name to the full id; a raw `gemini-*` id unchanged; null for anything else. */
export function modelId(v: string): string | null {
  if ((VARIANTS as readonly string[]).includes(v)) return `${MODEL_FAMILY}-${v}`;
  return v.startsWith('gemini-') ? v : null;
}

/**
 * The prompt is free text joined from argv, so option parsing stops at the first positional:
 * `gemini-agent explain --json output` asks about "explain --json output". Only the head is
 * parsed strictly, which still catches a mistyped flag written before the prompt.
 */
export function parseArgs(argv: string[], cwd: string = process.cwd()): ParseResult {
  const { tokens } = nodeParseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: false, tokens: true });
  const first = tokens.find((t) => t.kind === 'positional');
  const cut = first ? first.index : argv.length;
  let values: Record<string, string | boolean | string[] | undefined>;
  try {
    ({ values } = nodeParseArgs({ args: argv.slice(0, cut), options: OPTIONS, allowPositionals: false, strict: true }));
  } catch (error) {
    return { ok: false, help: false, error: (error as Error).message };
  }
  if (values.help === true) return { ok: false, help: true };

  const rawModel = (values.model as string | undefined) ?? DEFAULT_VARIANT;
  const model = modelId(rawModel);
  if (model === null) return { ok: false, help: false, error: `unknown model: ${rawModel}` };
  const mode = values.mode as string | undefined;
  if (mode !== undefined && !(MODES as readonly string[]).includes(mode)) return { ok: false, help: false, error: `unknown mode: ${mode}` };
  if (mode !== undefined && mode !== 'plan' && values['read-only'] === true) {
    return { ok: false, help: false, error: `--read-only contradicts --mode ${mode}` };
  }
  const timeoutMin = parseTimeoutMinutes(values.timeout as string | undefined);
  if (timeoutMin === null) return { ok: false, help: false, error: `bad --timeout: ${String(values.timeout)} (minutes, >= 0)` };

  return {
    ok: true,
    opts: {
      model,
      effort: values.effort as string | undefined,
      here: values.here === true,
      keep: values.keep === true,
      cont: values.continue === true,
      resume: values.resume as string | undefined,
      readOnly: values['read-only'] === true,
      mode: mode as Mode | undefined,
      allow: [
        ...((values.allow as string[] | undefined) ?? []),
        ...((values['add-file'] as string[] | undefined) ?? []).map((f) => `read_file(${path.resolve(cwd, f)})`),
      ],
      addDirs: ((values['add-dir'] as string[] | undefined) ?? []).map((d) => path.resolve(cwd, d)),
      sandbox: values.sandbox === true,
      json: values.json === true,
      schema: values.schema as string | undefined,
      timeoutMin,
      prompt: argv.slice(cut).join(' ').trim(),
    },
  };
}

/**
 * The execution mode and whether every tool is approved. Headless agy cannot ask, so a tool
 * that needs approval is denied (`denied_actions` in the result). A worktree is disposable:
 * everything is approved there (a disposable tree is the safety boundary). In the caller's tree only
 * edits are, and commands need --allow. The default is accept-edits, not auto: agy refuses
 * `--mode auto` on some accounts ("not available for this account").
 */
export function permissionsFor(o: Pick<Opts, 'readOnly' | 'mode'>, inWorktree: boolean): { mode: Mode; skipPermissions: boolean } {
  if (o.readOnly || o.mode === 'plan') return { mode: 'plan', skipPermissions: false };
  return { mode: o.mode ?? 'accept-edits', skipPermissions: inWorktree };
}

/**
 * Shell commands approved in plan mode. agy reads files through its shell tool, and plan mode
 * alone denies every command, so a read-only run came back empty (06.12.2026). A rule is a
 * command PREFIX, `command(git log)`: the glob form `command(git log *)` matched nothing (agy
 * 1.5.10, measured). Only commands that cannot write: no sed (-i), no find (-delete), no git
 * command that moves a ref. Plan mode still refuses a write an approved command attempts.
 */
export const READ_ONLY_ALLOW = [
  'command(cat)', 'command(head)', 'command(tail)', 'command(ls)', 'command(wc)',
  'command(grep)', 'command(rg)',
  'command(git log)', 'command(git show)', 'command(git diff)', 'command(git status)',
  'command(git grep)', 'command(git blame)', 'command(git ls-files)',
];

/** argv for `agy`. The prompt goes last, after the headless contract. */
export function buildAgyArgs(o: Opts, perms: { mode: Mode; skipPermissions: boolean }): string[] {
  const args = ['--print', `${HEADLESS_CONTRACT}\n\n${o.prompt}`, '--output-format', 'json', '--model', o.model, '--mode', perms.mode];
  if (perms.skipPermissions) args.push('--dangerously-skip-permissions');
  if (o.effort) args.push('--effort', o.effort);
  if (o.resume) args.push('--conversation', o.resume);
  else if (o.cont) args.push('--continue');
  const allow = perms.mode === 'plan' ? [...new Set([...READ_ONLY_ALLOW, ...o.allow])] : o.allow;
  if (allow.length > 0) args.push('--settings', JSON.stringify({ permissions: { allow } }));
  for (const dir of o.addDirs) args.push('--add-dir', dir);
  if (o.sandbox) args.push('--sandbox');
  if (o.schema) args.push('--json-schema', o.schema);
  return args;
}

/** The fields of agy's `--output-format json` result that this tool reads. */
export type AgyResult = {
  conversation_id?: string;
  status?: string;
  response?: string;
  duration_seconds?: number;
  num_turns?: number;
  usage?: { input_tokens?: number; output_tokens?: number; thinking_tokens?: number; total_tokens?: number };
  denied_actions?: { action?: string; display_name?: string }[];
};

/**
 * agy prints its JSON as the last line of stdout; a diagnostic line may come before it (seen:
 * the "no output produced - a tool required the command permission" notice). null when no line
 * parses as an object.
 */
export function parseAgyOutput(stdout: string): AgyResult | null {
  const lines = stdout.split('\n').map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].startsWith('{')) continue;
    try {
      const value = JSON.parse(lines[i]) as unknown;
      if (value !== null && typeof value === 'object' && !Array.isArray(value)) return value as AgyResult;
    } catch {
      /* not this line */
    }
  }
  return null;
}

export type Outcome = { exit: number; answer: string; summary: string; notes: string[] };

/** What a finished run means for the caller: exit code, the answer, the stderr summary. */
export function judge(r: AgyResult | null, rawStdout: string): Outcome {
  if (r === null) {
    return { exit: 1, answer: '', summary: 'agy printed no JSON result', notes: rawStdout.trim() ? [rawStdout.trim().slice(0, 2000)] : [] };
  }
  const u = r.usage ?? {};
  const summary =
    `conversation=${r.conversation_id ?? '?'} status=${r.status ?? '?'} turns=${r.num_turns ?? '?'} ` +
    `tokens in=${u.input_tokens ?? '?'} out=${u.output_tokens ?? '?'} thinking=${u.thinking_tokens ?? '?'} time=${r.duration_seconds?.toFixed(1) ?? '?'}s`;
  const notes: string[] = [];
  const denied = (r.denied_actions ?? []).map((d) => d.display_name ?? d.action ?? '?');
  if (denied.length > 0) notes.push(`denied tools: ${[...new Set(denied)].join(', ')} (add --allow "command(<prefix>)"; a worktree run without --read-only approves every tool)`);
  const answer = r.response ?? '';
  if (r.status !== 'SUCCESS') return { exit: 1, answer, summary, notes };
  if (answer.trim() === '' && denied.length > 0) return { exit: DENIED_EXIT, answer, summary, notes };
  return { exit: 0, answer, summary, notes };
}

/** The agy binary: GEMINI_AGENT_AGY, else ~/.gemini/bin/agy when it exists, else `agy` on PATH. */
export function agyBinary(env: NodeJS.ProcessEnv = process.env, exists: (p: string) => boolean = fs.existsSync): string {
  if (env.GEMINI_AGENT_AGY) return env.GEMINI_AGENT_AGY;
  const local = path.join(env.HOME ?? os.homedir(), '.gemini', 'bin', 'agy');
  return exists(local) ? local : 'agy';
}

/**
 * Run a child to its exit or to the deadline, collecting stdout. At the deadline the whole
 * process group gets SIGTERM, then SIGKILL after graceMs, and the code is TIMEOUT_EXIT.
 * deadlineMs 0 = no limit.
 */
export function runWithDeadline(
  cmd: string,
  args: string[],
  opts: SpawnOptions,
  deadlineMs: number,
  graceMs = 5000,
): Promise<{ code: number; timedOut: boolean; stdout: string }> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { ...opts, stdio: ['ignore', 'pipe', 'inherit'], detached: true });
    const chunks: Buffer[] = [];
    child.stdout?.on('data', (b: Buffer) => chunks.push(b));
    let timedOut = false;
    let hard: NodeJS.Timeout | undefined;
    let finished = false;
    const signal = (sig: NodeJS.Signals) => {
      try {
        process.kill(-child.pid!, sig);
      } catch {
        try {
          child.kill(sig);
        } catch {
          /* gone */
        }
      }
    };
    const stop = () => {
      signal('SIGTERM');
      hard ??= setTimeout(() => signal('SIGKILL'), graceMs);
    };
    // The child has its own process group (the deadline reaches its tool children), so a
    // terminal Ctrl-C does not reach it: forward.
    const forwarded = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
    for (const sig of forwarded) process.on(sig, stop);
    const soft = deadlineMs > 0 ? setTimeout(() => { timedOut = true; stop(); }, Math.min(deadlineMs, MAX_TIMER_MS)) : undefined;
    const done = (code: number) => {
      if (finished) return;
      finished = true;
      clearTimeout(soft);
      clearTimeout(hard);
      for (const sig of forwarded) process.off(sig, stop);
      if (timedOut || hard) signal('SIGKILL');
      const stdout = Buffer.concat(chunks).toString('utf8');
      resolve(timedOut ? { code: TIMEOUT_EXIT, timedOut, stdout } : { code, timedOut, stdout });
    };
    // 'close' (not 'exit'): stdout is fully read by then. Killed by a signal: 128+N, as a shell says.
    child.on('close', (c, sig) => done(c ?? (sig ? 128 + (os.constants.signals[sig] ?? 0) : 1)));
    child.on('error', (e) => {
      process.stderr.write(`[gemini-agent] spawn ${cmd}: ${e}\n`);
      done(1);
    });
  });
}

/** Where a run happens; `worktree` set only for a worktree this tool created at `startSha`. */
export type Workspace = { cwd: string; worktree?: string; branch?: string; root?: string; startSha?: string };

const git = (args: string[], cwd: string): string => execFileSync('git', args, { cwd, encoding: 'utf8', env: discoveryEnv() }).trim();
const tryGit = (args: string[], cwd: string): string | null => {
  try {
    return git(args, cwd);
  } catch {
    return null;
  }
};

/**
 * A fresh worktree off HEAD (the agent sees the work in progress), next to the main tree as
 * `<project>-wt-gemini-<slug>-<stamp>`, branch `gemini/<slug>-<stamp>`. Outside a git repo the
 * run stays in cwd.
 */
export function makeWorkspace(cwd: string, here: boolean, prompt: string, log: (s: string) => void): Workspace {
  if (here) return { cwd };
  const root = treeOf(cwd);
  if (!root) {
    log('not a git repo -> running here (use --here to silence)');
    return { cwd };
  }
  const name = slug(prompt) || 'task';
  const stamp = Date.now().toString(36).slice(-4);
  const wt = path.join(path.dirname(root), `${path.basename(root)}-wt-gemini-${name}-${stamp}`);
  const branch = `gemini/${name}-${stamp}`;
  const startSha = git(['rev-parse', 'HEAD'], root);
  git(['worktree', 'add', '-b', branch, wt, startSha], root);
  log(`worktree ${wt} (branch ${branch})`);
  return { cwd: wt, worktree: wt, branch, root, startSha };
}

/** Remove the worktree and its branch only if the agent left nothing behind. */
export function reapWorkspace(ws: Workspace, keep: boolean, log: (s: string) => void): void {
  if (!ws.worktree || !ws.root) return;
  const dirty = tryGit(['status', '--porcelain'], ws.worktree);
  const head = tryGit(['rev-parse', 'HEAD'], ws.worktree);
  // An unreadable state counts as touched: keeping a clean tree costs less than losing work.
  const touched = dirty === null || dirty !== '' || head === null || head !== ws.startSha;
  if (keep || touched) {
    log(`worktree kept: ${ws.worktree}${touched ? ' (has changes)' : ''}`);
    return;
  }
  try {
    git(['worktree', 'remove', '--force', ws.worktree], ws.root);
    if (ws.branch) tryGit(['branch', '-D', ws.branch], ws.root);
    log('worktree removed (no changes)');
  } catch (e) {
    log(`worktree left in place: ${e}`);
  }
}


// --- git and naming helpers ----------------------------------------------------------------

/** Variables that point git at another repository (set inside git hooks); dropped for our calls. */
const GIT_LOCATION_VARS = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_COMMON_DIR', 'GIT_PREFIX'];

function discoveryEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = { ...env };
  for (const name of GIT_LOCATION_VARS) delete clean[name];
  return clean;
}

/** The working tree root around `dir`, realpath'd; undefined outside a repository. */
function treeOf(dir: string): string | undefined {
  try {
    const top = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: dir, env: discoveryEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return top ? fs.realpathSync(top) : undefined;
  } catch {
    return undefined;
  }
}

const TRANSLITERATION: Record<string, string> = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z', и: 'i', й: 'i', к: 'k', л: 'l',
  м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'h', ц: 'c', ч: 'ch', ш: 'sh',
  щ: 'sch', ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya',
};

/** Kebab-case the first words of a prompt for a branch and directory name (Cyrillic transliterated). */
function slug(input: string, maximumWords = 4): string {
  const t = Array.from(input.toLowerCase(), (c) => TRANSLITERATION[c] ?? c).join('');
  return t.replaceAll(/[^a-z0-9]/g, ' ').trim().split(/\s+/).filter(Boolean).slice(0, maximumWords).join('-');
}

// --- CLI -------------------------------------------------------------------------------

export type Io = {
  argv: string[];
  env: NodeJS.ProcessEnv;
  cwd: string;
  stdin: () => string | null;
  out: (s: string) => void;
  err: (s: string) => void;
};

export async function main(io: Io): Promise<number> {
  const parsed = parseArgs(io.argv, io.cwd);
  if (!parsed.ok) {
    if (parsed.help) {
      io.out(`${USAGE}\n`);
      return 0;
    }
    io.err(`${parsed.error}\n\n${USAGE}\n`);
    return USAGE_EXIT;
  }
  const o = parsed.opts;
  if (!o.prompt) o.prompt = (io.stdin() ?? '').trim();
  if (!o.prompt) {
    io.err(`no prompt\n\n${USAGE}\n`);
    return USAGE_EXIT;
  }
  const log = (s: string) => io.err(`[gemini-agent] ${s}\n`);

  // agy keys conversations by workspace; a fresh worktree per run would hide them.
  if ((o.cont || o.resume) && !o.here) {
    log('--continue/--resume needs a stable cwd -> implying --here');
    o.here = true;
  }
  const ws = makeWorkspace(io.cwd, o.here, o.prompt, log);
  const perms = permissionsFor(o, ws.worktree !== undefined);
  log(`model=${o.model} mode=${perms.mode}${perms.skipPermissions ? ' (all tools approved)' : ''} cwd=${ws.cwd}`);

  const run = await runWithDeadline(agyBinary(io.env), buildAgyArgs(o, perms), { cwd: ws.cwd, env: io.env }, o.timeoutMin * 60_000);
  let exit: number;
  if (run.timedOut) {
    log(`TIMEOUT after ${o.timeoutMin} min: agent killed, status unknown`);
    exit = TIMEOUT_EXIT;
  } else {
    const result = parseAgyOutput(run.stdout);
    const outcome = judge(result, run.stdout);
    if (o.json && result !== null) io.out(`${JSON.stringify(result)}\n`);
    else if (outcome.answer) io.out(outcome.answer.endsWith('\n') ? outcome.answer : `${outcome.answer}\n`);
    log(outcome.summary);
    for (const note of outcome.notes) log(note);
    exit = outcome.exit !== 0 ? outcome.exit : run.code === 0 ? 0 : 1;
    reapWorkspace(ws, o.keep, log);
    // A conversation lives in its workspace: a removed worktree cannot be resumed.
    if (result?.conversation_id && fs.existsSync(ws.cwd)) log(`continue: cd ${ws.cwd} && gemini-agent --resume ${result.conversation_id} "<next prompt>"`);
    return exit;
  }
  reapWorkspace(ws, o.keep, log);
  return exit;
}

export const liveIo = (): Io => ({
  argv: process.argv.slice(2),
  env: process.env,
  cwd: process.cwd(),
  stdin: () => (process.stdin.isTTY ? null : fs.readFileSync(0, 'utf8')),
  out: (s) => process.stdout.write(s),
  err: (s) => process.stderr.write(s),
});

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(liveIo()).then(
    (code) => process.exit(code),
    (e: unknown) => {
      process.stderr.write(`[gemini-agent] ${e instanceof Error ? e.message : String(e)}\n`);
      process.exit(1);
    },
  );
}
