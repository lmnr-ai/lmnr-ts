# Coding agent sessions to ATIF (`@lmnr-ai/agent-sessions`)

Converts the session files of Claude Code and Codex to ATIF v1.8 with Laminar's extension (`spec/lmnr-atif`). `lmnr-cli trajectory push` is its first user.

- **Pure: takes file contents, returns ATIF.** No `fs`, no Node.js API, so a browser upload or the live plugins can use it. Finding files belongs to the caller.
- **Private package**, bundled into its users. `check-versions` and the publish workflow don't cover it, on purpose.
- The session formats are the agents' internals and change without notice. Read every field defensively (`json.ts`), and check a change against a file the current version of the agent wrote, not only against the tests' rows. Never commit a real session: it holds the user's code and the agent's prompts.

## Turns

- One trajectory per session, `turn_id` on the first user/system step of each turn (spec §6.9). The server stores a trace per turn and never changes it, so **turn ids must be the same on every conversion** and an unfinished last turn is left out while the file may still grow (`mayGrow`).
- Claude Code: a turn is a typed prompt and its id is the prompt row's `uuid`. Codex: its own `turn_id`; files without one use the message's place in the file.
- A turn is only marked once it calls the model. That keeps `/clear`, `!ls` and unanswered prompts from becoming empty traces.
- A turn whose first step is a model call (Codex compacts before it reads the prompt) gets an empty `system` step to carry the mark: agent steps can't.
- No marked turn means `trajectory: null`. Uploading it anyway would store the whole session as one trace.

## What the model read

- `TrajectoryBuilder` keeps its own copy of the context. After a compaction, rewind (Claude Code: a prompt's `parentUuid` points further back) or rollback (Codex: `thread_rolled_back`), the next call gets `input_messages`. Everywhere else a reader rebuilds the input from the steps.
- Forks and Codex subagents start with history of another thread: `is_copied_context`, never a turn. Claude Code copies the rows with their old timestamps, which is how a fork is told. Codex either copies rows (`subagent_history_start_ordinal`) or names another rollout (`history_base.thread_id`, which is a **rollout** id, not a thread id).
- Left out on purpose: system prompts, developer messages, and the context the agent adds itself (environment, `AGENTS.md` / `CLAUDE.md`, reminders). Media becomes `[image]`. Codex's encrypted reasoning, compaction summaries and messages between agents can't be read.

## Rows that mislead

- Claude Code writes a row per content block, all with the message's `id` and usage, and a tool's result can come between them. Only `type: user | assistant` rows are messages.
- `model: "<synthetic>"` is Claude Code's own notice. Only `isApiErrorMessage` ones are kept, as failed calls.
- Codex's `token_usage_record` ends a response. One without output before it is the compaction's own call. Older files only have `token_count`, which repeats the last usage.
- `input_tokens` excludes cached tokens in Claude Code and includes them in Codex. ATIF's `prompt_tokens` includes them.
