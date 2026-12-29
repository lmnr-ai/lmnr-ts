# Trajectories (`trajectory push`)

- **Push only, no `sync`**: nothing in Laminar is updated or deleted. Pushing again adds the traces that are missing. Don't add an alias `trajectories`.
- The conversion is in `@lmnr-ai/agent-sessions`; here is what touches files and the network. ATIF files are sent as text and checked by the server only.
- **The format comes from the content** (`detectFormat`), since all three can be `.jsonl`. A file named directly must match, else exit 28. In a directory the rest is skipped and counted.
- A home folder is only read when `--from` names the agent, and asked about before pushing (`--yes`; without a terminal it is required). It holds every repo the user worked in. Explicit paths don't ask.
- A subagent's file is part of its session, never one of its own. Claude Code keeps them in `<session>/subagents`. A Codex one is a rollout like any other, possibly of another day: `CodexRollouts` reads the first line of every rollout under `sessions/` to find them, and what a fork was made from. A session that refers to a rollout it can't read (compressed, on an old Node.js; empty or half-written) fails: a stored turn can't get its subagent later.
- Files are converted twice, to show what is in them and again to send: holding every session in memory may not fit.
- `mayGrow` is a file written to in the last hour. Its unfinished last turn is reported as `unfinished`, which is no failure.
- A request holds up to 8 MB, or one trajectory of up to 24 MB (the server takes 25 MB). Retrying is safe. A refusal (4xx other than 413 / 429) stops the push.
- With `--json`, failures set `process.exitCode` instead of throwing: the error envelope would print a second JSON document.
