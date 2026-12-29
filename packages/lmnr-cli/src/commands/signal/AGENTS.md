# Signals (`signal`)

- **A signal's firing config is TWO independent flags, not one nested blob**:
  `--trigger` (WHEN it's evaluated: `root-span-finished` | `span-name`, with
  `--span-name` repeatable for the second) and `--filter` (WHETHER it runs,
  repeatable JSON, ANDed). They map to the API's `trigger` / `filters`. `--trigger` is a KIND, never a column
  list. Omitted on create → `root-span-finished`; there is no "no trigger" flag.
- **`--filter` stays `{column, operator, value}` JSON — do NOT turn it into a
  `"col op value"` DSL.** Filters are meant to be versatile and extensible: new
  operators, array/nested values, and extra keys must reach the server without a
  CLI release, so `parseFilter` checks only the wire shape and spreads unknown
  keys through.
- **`--span-name` without `--trigger span-name` is an ERROR, not an implied kind
  switch.** Inferring the kind would let a typo'd `--trigger` quietly change when
  the signal fires — the exact failure class this command is shaped to prevent.
- **Repeatable flags must use the shared `collectFlag` and NOT a commander `[]`
  default.** With a default the handler always receives an array, so an absent
  flag reads as "passed empty": `signal update --prompt x` CLEARED the signal's
  filters, and `create` sent `filters: []` instead of omitting the key for the
  server default. This shipped broken once; `validate.test.ts` covers it.
- `validate.ts` only translates flag syntax into the wire shape and fills omitted
  schema `type`/`required`. Do NOT re-implement column allowlists, sample-rate
  bounds, or field-name regexes here — they drift from `signals/service.rs`.
  `--filter` deliberately does not validate the column, so a bad one reaches the
  server and its 400 names the supported ones (shown verbatim via
  `handleErrorMessage`).
- **`--run-mode` maps to `runMode`, and a signals file's `mode` to the same.**
  Never call it `mode` on a stored signal: servers ignore that key, which once
  meant `batch` / `realtime`. A file's `mode` can also be `decision`, which only
  `signal run` takes. `create` requires a mode so that nobody gets the LLM by
  accident; the server defaults a missing one to `llm`. Which fields fit a mode
  is the server's rule.
- **Servers from before run modes ignore the key and return none.**
  `checkRunModeSaved` turns that into an error after the save, since an
  `optimized` signal would silently run on the LLM.
- `create --from <file>` picks one signal by name, or the file's only one, and
  never renames it. The flags it replaces are refused, not merged.
- **`--schema` takes `{"fields": {...}}`, or a JSON Schema (`{"properties": ...}`)
  for older scripts and servers.** `fields` goes through as is; the server owns
  its rules. Servers older than `fields` return only a JSON Schema
  (`structuredOutput`, `structuredOutputSchema` on versions), which
  `describeFields` falls back to.
- `signal update` is a PARTIAL patch, and the two firing flags are independent.
  Omitted flags leave
  stored values alone. `--no-sampling` sends `sampleRate: null` (clears the
  stored rate; evaluate every matching trace). `--no-filters` sends `filters: []`.
  An empty patch is an error listing the valid flags, never a silent no-op.
  `--name` renames in place (id, events, clusters, alerts kept). It runs through
  the same `validateName` as create. The server owns uniqueness: it returns a 409
  and the CLI shows that message verbatim.
- `<signal>` accepts an id or a name. An ambiguous name is an ERROR listing the
  candidates rather than a silent pick — `update` / `delete` are destructive.
- `SignalsResource` (`@lmnr-ai/client`) raises errors with
  `BaseResource.handleErrorMessage`, not `handleError`: signal routes answer
  `{error: "<message>"}` with user-facing text, and `handleError` would print
  the raw JSON body at the user (`409 {"error":"..."}`). `LlmProfilesResource`
  and `HostedEvalsResource` do the same.
- **`--llm-profile-id <uuid>` + `--model <name>` are self-hosted only and pass
  through untouched** (wire fields `llmProfileId` / `model` in the signals
  create/update body). They must be sent together (server rejects a half pair
  with a user-facing 400), on Laminar Cloud any pair is rejected, and on
  self-hosted `create` both are REQUIRED. All of that is enforced in
  `signals/service.rs::resolve_llm_route` and the messages are surfaced
  verbatim by `handleErrorMessage` — do NOT duplicate any of these rules in
  `validate.ts`. The wire has no shape for CLEARING the route back to the
  server's env LLM on update; do not invent one. Responses echo `llmProfileId`
  - `llmProfileName` (display only) + `model`.
- **`signal backfill <signal> <trace-ids...>`** posts the positional ids to
  `/v1/cli/signals/{id}/backfill` (one realtime job; `--json` prints the
  server's `{jobId, signalId, totalTraces}`). UUID validation, dedupe and the
  10k cap are the server's (`signals/private/backfill.rs` in lmnr-private);
  any malformed id fails the request. No `--file`/stdin input yet, by design.
- **`signal run` finds trajectories by content, never by file name.** `readAtif`
  tells v1 from v2 by the first line, as the ATIF v2 spec asks, and must stay in
  step with the server, which decides the rest. A folder's other files are skipped
  and named; the server refuses event streams, so those are skipped with a hint.
- **A refusal stops `signal run`; any other failure loses one request.** `isRefusal`
  lists what the next request would hit too. Only a 400 closes the open requests:
  after a reached limit they were already accepted, and their answers are kept.
- **`result: null` is an answer:** the LLM found nothing. It isn't a failure.
