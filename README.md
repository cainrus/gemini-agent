# gemini-agent

[![CI](https://github.com/cainrus/gemini-agent/actions/workflows/ci.yml/badge.svg)](https://github.com/cainrus/gemini-agent/actions/workflows/ci.yml)

Hand one task to a headless **Gemini** agent from a script or from another coding agent
(Claude Code, Codex): Google's Antigravity CLI (`agy -p`), logged in with your Google
account, so a run spends that account's quota and no API money.

One file, zero dependencies, Node ≥ 22, no build step:

```sh
./gemini-agent.ts --read-only "review the diff of HEAD for races; argue against it"
./gemini-agent.ts -m low --read-only --here "list every export in src/api with its line"
./gemini-agent.ts "add a --json flag to bin/x.ts and run its tests"      # edits in a fresh worktree
./gemini-agent.ts -m low --read-only --here --add-file ~/Downloads/call.m4a \
  "transcribe $HOME/Downloads/call.m4a"
```

A sibling of [codex-proxy](https://github.com/cainrus/codex-proxy), which runs Claude Code on
OpenAI models. That one keeps Claude Code's tools; this one runs Google's own agent with its own
tools, so the prompt must carry everything the task needs (it reads `GEMINI.md`, not `CLAUDE.md`).

## What it adds on top of `agy -p`

| | |
|---|---|
| a throwaway git worktree by default | branched off HEAD next to your repo, every tool approved there; removed when the agent changed nothing, kept (path printed) when it edited or committed. `--here` runs in the current directory instead |
| `--read-only` | plan mode plus a fixed list of read commands (`cat`, `grep`, `rg`, `ls`, `git log/show/diff/grep/blame`, ...). Plan mode alone denies every shell command, so a read-only run used to come back empty |
| an honest exit code | headless `agy` answers `status: SUCCESS` with an empty response when it denied a tool it needed. This exits **3** and names the denied tool instead |
| a deadline | `--timeout <min>` (default 60) kills the process group and exits **124** |
| resume | the conversation id is printed after each run; `--resume <id>` / `-c` continue it |
| file access | `--add-file <path>` lets the agent read one file outside its workspace (audio, video), `--add-dir <dir>` a whole folder |
| `--allow <rule>` | an extra permission rule, e.g. `command(npm test)` |
| `--json`, `--schema` | agy's raw JSON result; a JSON schema for the final answer |

stdout carries the answer, stderr a summary line: conversation id, turns, tokens, time.
Exit codes: 0 done, 1 the agent failed, 2 usage, 3 no answer because a tool was denied, 124 timeout.

Models: `-m low|medium|high|xhigh` map to `gemini-4-hydrogen-<level>`; a raw `gemini-*` id
passes through. `agy models` lists what your account serves.

## Facts about agy this relies on (agy 1.5.x, measured)

- Permission rules are command **prefixes**: `command(git log)` works, the glob form
  `command(git log *)` matches nothing.
- `--mode auto` is refused on some accounts ("not available for this account"), so the default is
  `accept-edits`, with `--dangerously-skip-permissions` only inside the throwaway worktree.
- A file outside the workspace is denied (`ReadFile`), a symlink to one too; `read_file(<path>)`
  or `--add-dir` grants it.
- Audio and video are understood natively (a Russian voice note and an English one transcribed
  verbatim, on-screen text of an mp4 read). Quota is charged by duration, not bytes: re-encoding
  to a lower bitrate saves nothing, cutting does.
- Every run costs about 15-20k input tokens before your prompt.

## Where it fits

From a small side-by-side run against gpt models (one run per task, so a direction, not a rate):
lookups, explaining a function, summaries of many files and design sketches came back correct
on `-m low`, often faster than the alternatives. Bug hunting and severity calls did not:
`-m high` mixed real findings with speculation. `high` gave no accuracy gain on the easy tasks at
1.3-4x the time, so start with `low`.

## Requirements

- Node ≥ 22 (runs TypeScript by type stripping).
- Google Antigravity CLI installed and logged in (`agy`); the binary is
  found at `GEMINI_AGENT_AGY`, else `~/.gemini/bin/agy`, else `agy` on PATH.
- git, for the worktree mode.

## Test

```sh
npm test   # a fake agy binary and scratch git repos; no network, no model
```

## License

MIT
