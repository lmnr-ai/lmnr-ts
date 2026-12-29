# Trajectories (`trajectory push`)

- **Push only, no `sync`**: nothing in Laminar is updated or deleted. Pushing again adds the traces that are missing. Don't add an alias `trajectories`.
- **No agent's specifics here.** Where its files are, which belong together and how they convert is in `@lmnr-ai/agent-sessions` (one folder per agent, its `AGENTS.md` says how to add one). Here is what every format shares: finding files, asking, uploading. ATIF files are sent as text and checked by the server only.
- **The format comes from the content** (`detectFormat`), since all three can be `.jsonl`. A file named directly must match, else exit 28. In a directory the rest is skipped and counted.
- A home folder is only read when `--from` names the agent, and asked about before pushing (`--yes`; without a terminal it is required). It holds every repo the user worked in. Explicit paths don't ask.
- Files are converted twice, to show what is in them and again to send: holding every session in memory may not fit.
- `mayGrow` is a file written to in the last hour. Its unfinished last turn is reported as `unfinished`, which is no failure.
- A request holds up to 8 MB, or one trajectory of up to 24 MB (the server takes 25 MB). Retrying is safe. A refusal (4xx other than 413 / 429) stops the push.
- With `--json`, failures set `process.exitCode` instead of throwing: the error envelope would print a second JSON document.
