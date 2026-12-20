# transparent-compact-pi design

Maintenance reference for `0.14.4`. [`package.json`](../package.json) pins Pi `1.1.0` for tests
and requires Node.js 22.19 or newer. Host-specific caveats refer to that Pi version. For usage,
see [the README](../README.md). Verify design claims against the code and behavior tests.

## How it works

Transparent compaction tells the agent what left its context and how to recover it. Pi appends a
checkpoint without deleting history; a successful mechanical build calls no model.

**The raw branch, canonical spans, saved checkpoint and actual request can disagree.** Start with
the representation relevant to the question:

| Question | Where to look |
|---|---|
| What was recorded? | The raw active branch from `sessionManager.getBranch()`. Recovery normally reads this, not the compacted prompt. |
| What did Pi select? | Pi's source-preserving projection applies context edits. `preparation.messagesToSummarize` followed by `turnPrefixMessages` is the material before `firstKeptEntryId`. |
| What can be rebuilt? | The immutable `details.span` records, shared location registry and any opaque base. Native replay and read retention additionally use a fresh `originalProjection`. |
| What text was saved? | The latest matching revision for the active mechanical compaction, or the latest compaction summary. `/export-checkpoint` writes this text. |
| What did the model see? | The request after revision substitution, native replay, reminder handling, framing and other applicable host/provider transforms. Inspect the request, not the export. |

Pruning changes ordinary prompt visibility, not the recorded history or the filesystem. Pi context
edits can likewise omit or replace projected content without erasing its source. Neither is redaction.

### Where to start making changes

[`extensions/index.ts`](../extensions/index.ts) wires the hooks, commands and recovery tools. The
following tests are in the source checkout, not the published package.

| Area | Code to start with | Behavior tests |
|---|---|---|
| [Boundary and spans](#deterministic-checkpoint) | `session_before_compact`, `preparedMessageSources`, `summarizeMessages`, `collectBaseAndSpans` | `test.cjs`, `scripts/compaction-format-tests.cjs`, `scripts/checkpoint-evidence-tests.cjs` |
| [Signatures and parser](#tool-signatures-and-locations) | [`tool-stubs/`](../extensions/lib/tool-stubs), `pairedToolResults`, `bashOutputLabel` | `scripts/tool-renderer-tests.mjs`, `scripts/shell-parser-tests.mjs`, `scripts/live-tool-stub-tests.cjs` |
| [Turn modes and revisions](#user-controlled-turn-filtering) | `filterTurns`, `latestFilterRevision`, [`turn-filter.ts`](../extensions/lib/turn-filter.ts), [`turn-context.ts`](../extensions/lib/turn-context.ts) | `scripts/turn-filter-tests.cjs`, `scripts/turn-fidelity-tests.cjs`, `scripts/export-checkpoint-tests.cjs` |
| [Read selection and placement](#explicit-read-retention) | [`read-retention.ts`](../extensions/lib/read-retention.ts), `buildMechanicalSummary` | `scripts/read-retention-tests.cjs`, `scripts/file-evidence-tests.cjs` |
| [Cap and estimates](#how-cap-trimming-works) | `chooseCapBudget`, [`checkpoint-cap.ts`](../extensions/lib/checkpoint-cap.ts), `checkCheckpointBudget`, `checkContextBudget` | `scripts/progressive-cap-tests.cjs`, `scripts/cap-policy-tests.cjs`, `scripts/context-readout-tests.cjs` |
| [Request and reminder](#instruction-envelope-and-persistent-re-orientation) | `context_with_system`, `projectCheckpoint`, `projectReorientation`, `frameCheckpoint` | `scripts/reorientation-tests.cjs`, `scripts/turn-fidelity-tests.cjs` |
| [Recovery](#session-backed-lookup) | `sessionEntries`, `branchToTranscript`, [`context-expansion.ts`](../extensions/lib/context-expansion.ts), `runLookupSubagent`, [`main-agent-lookup.ts`](../extensions/lib/main-agent-lookup.ts) | `scripts/context-expansion-tests.cjs`, `scripts/runtime-lookup-tests.cjs`, `scripts/lookup-budget-tests.cjs`, `scripts/lookup-paging-tests.cjs`, `scripts/main-agent-lookup-tests.cjs` |
| [Settings](#commands-and-settings) | [`config.ts`](../extensions/lib/config.ts), [`settings-menu.ts`](../extensions/lib/settings-menu.ts) | `scripts/config-tests.cjs`, `scripts/settings-menu-tests.cjs` |

## Deterministic checkpoint

Pi owns the `/compact` command, manual/threshold/overflow triggers, cut point and recent tail. Pi's
`keepRecentTokens` default is 20,000 in the pinned version; the actual tail depends on the cut.
The extension can change the TUI description for `/compact`, not its handler. In `verbatim` mode,
`session_before_compact` renders Pi's two prepared lists in order and returns `firstKeptEntryId`
and `tokensBefore` unchanged. Free-form compaction instructions do not steer this renderer.
An unsuccessful build can [cancel or yield to Pi](#failure-handling); verbatim mode alone is not
an unconditional guarantee against model fallback.

### What a span stores

`preparedMessageSources` matches prepared messages to Pi's projected source entries with FIFO
queues keyed by serialized message content. Raw user entry IDs define turn ownership even when
Pi projected replacement content. A missing match can leave a row without an owner or recovery
anchor.

A span contains one preparation's contribution, before filtering and limits. “Verbatim” preserves
the rendered prose, not byte-identical messages or original block ordering.

| Prepared content | Canonical row |
|---|---|
| User | `[User]:` with string content or concatenated text blocks. Images become a count. Whitespace alone emits no row. |
| Assistant | Nonempty, outer-trimmed text joined with newlines in a single `[Assistant]:` row before that message's `[Tools]:` batch. Thinking is omitted. |
| Tool calls and results | Calls keep display signatures in call order. Results can supply labels but do not get ordinary rows. A sourced `read` result records an insertion position even with retention off. |
| Standalone Bash | A separate `[BashExecution]:` signature with `[output removed]`; it cannot fold into a neighboring tool batch. |
| Custom message | Type stub plus an escaped, bounded quote of displayed text when available, otherwise a recovery hint. Extension details and image bytes are omitted. Managed reminders are skipped. |
| Branch or compaction summary | A labeled summary row when supplied as a message. Other unhandled roles emit no row. |

Each `mech-compact` entry stores its own uncapped `details.span`: lines (which can contain
newlines), time, trigger, token count, optional coverage timestamps, parallel `turnIds`, and any
`tools`, `readPositions` and `expansionAnchors`. Other details hold the location registry,
turn/read choices, visible expansion targets and cumulative file lists. Modified paths take
precedence over read-only ones; these lists are bookkeeping, not a checkpoint inventory.

`collectBaseAndSpans` uses the newest compaction without a mechanical `span.lines` array as an
opaque base: a Pi model summary or a legacy mechanical checkpoint. It wraps that summary once
and renders only later usable spans, oldest first. It does not nest older complete mechanical
summaries or reconstruct them from raw turns. After saving, a context edit does not rewrite an
old canonical row; native replay, retained reads and the tail can reflect that edit instead.

`buildMechanicalSummary` rebuilds from these inputs in order:

```text
collect base and spans; resolve native groups and eligible read copies
  → insert reads at recorded positions
  → prune turns and apply text-only modes
  → replace native turns with protected slots; protect FULL PROSE rows
  → limit individual prose rows, then apply the aggregate cap
  → render spans and surviving locations; index visible expansions and native placements
```

Keep tool records and expansion anchors aligned with rows when inserting, dropping or replacing
content. Do not mutate the source spans to reflect a rendered selection.

### Tool signatures and locations

[`inputs.mjs`](../extensions/lib/tool-stubs/inputs.mjs) selects known payload fields: command for
Bash; path/offset/limit for read; path and payload-derived counts or lengths for write/edit. Other
arguments, including execution controls, are omitted. Unknown tools use bounded previews per
argument value. These are display records, not replayable calls; there is no command differencing
or read folding. For example, `read @1:12-41` means offset 12 and limit 30, not that 30 lines were
delivered. `write @2 (2144 chars)` and `edit @1 ×2` describe the payload size or edit count.

`Locations` allocates `@N` in encounter order from lexical path, URL and Git keys, with shell
paths scoped to the known working directory where possible. It does not inspect the filesystem.
The full registry survives revisions and continuing mechanical compactions. Only surviving
validated tool records contribute definitions; prose mentioning `@1` does not. Restoring a turn
can restore a definition with the same ID. Forks can allocate different later IDs, and a model
summary ends registry inheritance. The table follows the spans so adding content need not shift
unchanged early text. That placement is not proof of provider cache savings.

`pairedToolResults` matches pending IDs and tool names. Concurrent duplicate IDs are ambiguous;
sequential reuse after a consumed result is possible. Only prepared messages supply labels. Raw
recovery may find a result unavailable during compaction.

- `[tool error]` means a matched result was flagged; `[unknown]` means no safely matched boolean
  status. Matched false status adds no label. An unlabelled call or legacy `[ok]` is not proof of
  exit zero or passing tests.
- For text-only Bash results, `bashOutputLabel` prefers a safe integer `structuredContent.exit_code`.
  Without that metadata it trusts a trailing exit footer only on a flagged error. A reported
  pipeline status says nothing conclusive about each stage.
- Bounded lexical rules can keep a test/build line, reported HTTP code, error quote, Git commit
  hash or a complete tiny observation for selected commands. They do not interpret arbitrary
  results or treat truncated/media output as complete. A signature or observation records history,
  not the current file or build state.

### Why the repository includes a large parser

After shortening the displayed cwd, `renderer.mjs` keeps Bash commands whose JSON-encoded literal
fits 160 UTF-16 code units, including quotes. Longer input goes to `shell.mjs` and the bundled
[`shell.wasm`](../extensions/lib/tool-stubs/parser/shell.wasm). A prefix alone can miss operands or
redirections late in a command. The Bash AST allows a lossy `bash{cd @1 && cargo test >@2 | tail}`
outline that preserves ordering, grouping and likely locations while generally dropping flags.
Inline bodies can be replaced by markers and bounded lexical location mentions; these do not show
what a program accessed.

The roughly 5 MiB binary bundles a small Go bridge, the Go runtime and `mvdan.cc/sh/v3`'s parser
and typed JSON encoder. It adds package size and a lazy initialization cost, not prompt tokens.
The loader isolates Go's globals in a Node VM. Parsing is bounded by input bytes and AST work;
failures roll back newly allocated locations and fall back to a literal head plus ellipsis. No
shell commands run and no target files are opened. A literal preview can contain source text;
this is not sanitization.

Git and npm installs ship the assets. Go is only needed to rebuild them. Use Go `1.27.3` and run
from the repository root:

```bash
npm run build:shell-parser
npm run test:shell-parser
npm run test:tool-stubs
```

[`build-shell-parser.cjs`](../scripts/build-shell-parser.cjs) checks the toolchain and builds for
`js/wasm` with pinned modules, trimmed paths and no VCS stamp or build ID. It copies the matching
Go support script and licenses. The upstream parser is pinned at `v3.14.1` in `go.mod`.
[`build.json`](../extensions/lib/tool-stubs/parser/build.json) records source and asset hashes;
the tests check them and exercise actual parsing, but a hash check does not rebuild the binary.

## User-controlled turn filtering

A turn starts at a raw user entry and can cross span boundaries. Only represented turns wholly
before the cut can change mode. A raw message, custom message or branch summary in the tail can
keep its owner locked. Agent/tool subrows in the editor inspect the owning turn, not independently
editable units.

`/filter-later` (`/fl`) sends an ordinary user message from an idle verbatim session with no
queued input. An input bridge appends `transparent-compact:aside-turn` at `message_end`, just
before Pi persists that user message. The next raw user entry consumes the marker and must match
its timestamp. Later inputs or session changes clear a failed bridge. There is no classifier.

**Eligible asides are pruned at the next verbatim compaction**, manual or automatic, including the
first phase of `/compact-filtered`. Tail-overlapping asides stay visible; the editor can toggle
their pending exclusion, not their fidelity. Explicit keeps/restorations update
`keptAsideTurnIds` so later compactions respect them. There is no `/filter-auto` policy.

### Selective full-fidelity turns

| Mode | Representation | Effect on separately selected reads |
|---|---|---|
| PRUNED | One protected `[Turn manually filtered]` marker at the group's first represented position, even across spans. | Protected copies follow the marker in result order with `filtered-turn="true"`. |
| USER ONLY / PROSE ONLY | User rows only, or user and assistant prose, subject to both limits. | Suppressed while the mode is active, without changing retention policy. |
| PROSE + SIG (default) | Ordinary compacted rows, including signatures. | Inserted at their recorded positions. |
| FULL PROSE | Protect canonical user/assistant prose from both limits; other rows remain trimmable. Available when already pinned, when shortened prose is indexed, or when a per-message limit would shorten the turn. | Same as PROSE + SIG. |
| PROSE+TOOLS | Replay native messages with each thinking block replaced by `[Thinking omitted]`. | The native result supplies the content; no extra copy. |
| FULL | Replay native messages with recorded thinking, reasoning signatures and images where available. | Same as PROSE+TOOLS. |

`filteredTurnIds` and `keptAsideTurnIds` are snapshots, not append-only unions. `textModes` maps
raw user IDs to `user-only`/`prose-only`, `fullProseTurnIds` protects prose separately, and
`fidelity` maps IDs to `tools`/`full`. Restoring a mode uses the original canonical spans and IDs;
it does not undo operations or reopen files.

`originalProjection` replaces compaction entries with inert boundaries before invoking Pi's
projection. Native replay respects context edits and custom-message conversion. It excludes old
system configuration, managed reminders and context-excluded Bash. Each replayed group must begin
with a projected user message, lie before the cut and have unique call IDs **within the turn**;
each call needs a matching result and name before another assistant message. This is stricter than
raw recovery pairing.

`fidelitySpans` substitutes one generated marker per native turn. `locateSlots` records its unique
UTF-16 offset, marker text, owner and mode after rendering. `expandCheckpoint` checks the saved
placements and interleaves request-local clones of projected messages with the summary fragments.
Historical text that resembles a marker is not a placement instruction. Provider transforms still
apply; unavailable content is not invented. Invalid native groups can block projection, but the
editor allows downgrading a pin without successfully replaying it first.

### Standalone revisions

`/compact-filtered`, `/filter-turns` and `/retain-reads` require an idle TUI, empty queue and
verbatim mode. `/compact-filtered` waits for Pi's ordinary manual compaction callback and checks
session, branch and checkpoint before opening `/filter-turns`. Recognized already-compacted or
too-small outcomes can open an existing checkpoint on an unchanged session and leaf. Other
failures stop the workflow. Escaping the editor leaves a completed compaction intact.

The editors use a local draft and confirmation. Editing a checkpoint requires an editable span;
it does not compact more history, move the cut, start a turn or rewrite any existing session entry.
A successful edit appends `transparent-compact:filter-revision` with the source compaction ID,
frozen summary, selection snapshots, read settings, expansion targets and native placements.
Before appending, the editor rechecks the session, leaf, active compaction, latest revision and
idle/queue state.

The last matching revision after the active mechanical compaction wins, including after reload,
resume and tree navigation. Missing optional mode maps on that revision mean empty selections,
not fallback to the source compaction's choices. A later real mechanical compaction inherits the
active choices and supersedes the revision. Pi views based on its saved summary may still show or
size the original; `context_with_system` applies the revision to actual requests.

A no-op requires unchanged turn choices, read settings and rendered retained copies. The comparison
rebuilds those copies from branch inputs at the saved anchor and at the current leaf, not from
summary text. A new LATEST read in the tail, a context edit or a changed declaration can therefore
save a revision even if the turn review lists no changes.

## Explicit read retention

`readCatalog` collects **recorded** read outputs from `originalProjection`, not current files or
older summary text. A candidate is a top-level `read` with a unique projected call ID across the
branch, matching pending result and name, `isError === false`, string path, nonempty text-block
array and valid positive ranges when supplied. Replacements supply their projected text. A nested,
shell, failed, omitted or non-text read cannot supply a separate copy. Paths are normalized lexically
relative to the relevant directory; aliases do not establish symlink or content identity.

Defaults come from multiline `<retain-reads>` declarations in `AGENTS.md`, `AGENTS.override.md`
or `CLAUDE.md`, matched by basename without case sensitivity. Each line is a literal path relative
to its declaring file: a plain line means FIRST, and lowercase `latest:` selects LATEST. Ordinary
mentions, globs and a startup time window do not apply. For recorded instruction files, scan each
output of the last eligible episode independently. A block split across pages is not joined.
Current structured context files replace recorded declarations at the same path; named
`<project_instructions path="…">` blocks are the fallback when there are no structured context
files. The latest stored override map on the branch (including explicit OFF) takes precedence.
Without a default or override the file is OFF.

FIRST/LATEST selects an **episode**, not necessarily a whole file. Successful pages must share the
path and owner, follow each other in tool-call order, and advance without a gap, known prior EOF
or conflicting adjacent totals. Assistant commentary between pages is fine; other tool operations,
failed/omitted reads, restarted ranges or a new turn break adjacency. Coverage uses recorded
pagination notices and delivered text, not the requested limit. Full coverage needs line 1,
confirmed final EOF, known ends and consistent known totals. A full requested page alone does
not confirm EOF.

`readPositions` stores result entry IDs and row boundaries, not raw file bodies. On rebuild,
`retainReadSpans` inserts separate protected `<retained-read>` blocks in result order, preserving
recorded pagination notices. It does not synthesize a merged file. Pruning moves copies after the
turn marker; text-only modes suppress them; tail and native results are not duplicated. A selected
copy that needs insertion but lacks a usable position (for example in an opaque base) rejects the
rebuild. OFF cannot remove a normal tail or native result. The rendered summary, unlike the
selection/position metadata, does save the inline bodies.

`/retain-reads` edits OFF/FIRST/LATEST and can reset a path to its declaration. Without an active
mechanical checkpoint, a change appends `transparent-compact:read-retention` for future builds;
otherwise it uses the revision path above. Writing a file, recording a newer read, or sending
another request alone does not refresh a saved copy. The next rebuild selects from the original
projected outputs again.

## How cap trimming works

The limits are separate and affect presentation only. Character counts are UTF-16 code units
unless specified otherwise.

- **Per-message prose limits** apply to unprotected `[User]:` and `[Assistant]:` rows. Positive
  limits keep up to that much content plus the role label and a truncation marker. Zero disables
  that limit. This stage still runs with the aggregate cap off, and does not set `trimmed="true"`.
- **Aggregate cap** (`on`, `warn`, `off`) targets the conversation portion, not the whole saved
  text or request. A budget can be characters (`c`), estimated tokens (`t`, four chars each) or a
  percentage of the model window. An active percentage without a resolvable window cancels the
  build. Fixed overhead includes the base, span framing and annotations, boundary, and estimated
  native cost. The remaining row budget has a 500-character floor. The surviving location table
  costs space too.

The pure `capSpans` renderer validates version-2 records by exact canonical round-trip. It never
parses historical tool lines to recover structure or mutates the canonical inputs. For each pass,
walk oldest first across spans and stop when the budget fits:

1. Tighten literal Bash previews to 120 encoded units, then make a separate pass at 80. Use the
   canonical head, not the previous reduction. Structured outlines and outcome suffixes stay whole.
2. Fold repeated `[Tools]:` prefixes for adjacent mergeable tool-only rows in the same span.
3. Drop unprotected non-user rows, removing one call at a time from structured batches. Recompute
   dictionary cost as references disappear.
4. Shorten long user rows to marked head stubs, then remove remaining unprotected rows only as a
   last resort.

`tools-tightened="true"` means presentation was tightened; `trimmed="true"` and its recovery note
mean aggregate omissions or user shortening. Both can occur. Opaque bases, native slots,
FULL PROSE, retained reads and prune markers can force overshoot. Larger limits on a later rebuild
can restore capped content without reading files or recovering history.

In `warn`, `chooseCapBudget` can ask to trim, disable the cap for the session, change the budget
or cancel. Without an interactive selector it warns and applies the cap if it detects a need.
The warning test and renderer account for the dictionary on opposite sides of the 500-character
floor, so some trimming can occur without a dialog. Also, changing cap settings in the dialog
persists a branch entry immediately; in a standalone editor, that can fail its own leaf check and
cancel the pending revision while keeping the cap change. Set the policy in `/compact-settings`
first to avoid this interaction.

### Live context size preview

Per-turn readouts count selected compacted rows before limits or estimate the native messages.
PRUNED dims the restoration estimate, not the cost of its marker. The whole-context readout uses
the actual tail, framed checkpoint, native turns, current system/tool schemas and one current
reminder. Changes go through the same renderer with passive cap resolution (warn assumes trim).
If modes and retention are unchanged, the preview uses the saved text and placements. Estimation
has no dialogs, persistence or model calls.

Input, net delta and reserve-aware headroom are Pi estimates, not provider counts. Changes to
pruning/fidelity guidance can show as `scaffolding`, measured by removing generated notices in a
counterfactual estimate without touching quoted history. That cost is already in the total. A
first prune can increase context size. Async estimates are coalesced, retain the last completed
value while pending and discard stale generations. A missing baseline leaves the delta unknown;
a failed estimate is not zero.

### Protected-window checks

Only FULL PROSE and native pins trigger extra hard window checks; a large retained read alone does
not. `checkContextBudget` uses Pi's token estimates plus message overhead and reserves up to 16,384
output tokens (bounded by the model's configured max when set) plus 4,096 for framing. An unknown
window blocks the check.

| Phase | Inputs to the check |
|---|---|
| Save (`checkCheckpointBudget`) | Framed, expanded checkpoint and projected tail, plus a character-based estimate of the system prompt. No explicit tool schema or reminder cost. |
| Request (`context_with_system`) | Projected and framed messages after system/tool restoration, including a reminder if present. On projection or budget failure the hook notifies, explicitly calls `ctx.abort()` and throws. |

A FULL revision can thus save with the preview showing `OVER` and immediately block the next
request. Downgrade the protected selection in the editor. The guard does not silently trim native
payloads or protected prose. Pi's host views and boundary selection can still estimate the original
saved summary rather than the actual request.

## Instruction envelope and persistent re-orientation

The saved summary starts with a static heading and generated explanation, with notices for
pruning, native replay or mixed history as applicable. `context_with_system` substitutes the
revision, expands native slots, selects the reminder, then frames the checkpoint. `frameCheckpoint`
converts summary fragments into hidden `transparent-compact:checkpoint` custom messages that Pi
converts to user-role content without its ordinary summary wrapper. The recognized generated
explanation moves outside a single tag pair spanning all fragments and inserted native messages.

The conversation portion of a normal first request after compaction looks like this:

```text
Generated explanation: what was compacted and why recovery is possible
<compacted-checkpoint>
  Guidance + opaque base (if any)
  Chronological spans with native turns and retained reads in place
  Shared location dictionary for surviving signatures
  Evidence warning + start-of-verbatim-tail boundary
</compacted-checkpoint>
Pi's live tail
Pending new input, if any
Current managed reminder, if delivered
```

This assumes Pi supplies one incoming summary. An earlier transform that removes or duplicates
it can remove or duplicate the replay. Other transforms and provider conversion still apply.

The reminder is a persisted `transparent-compact:reorient` custom message keyed to the compaction
and current revision. On normal starts `before_agent_start` supplies it if missing from the branch.
For a mechanical `session_compact` with `willRetry` or a live `ctx.signal`, the extension steers it
into the continuation. Idle compaction does not start work. `projectReorientation` keeps only the
last matching reminder already in the request and moves it after pending input until a non-error,
non-aborted assistant message has been recorded after the checkpoint/revision. Later it stays in
historical position. Managed reminders are skipped when creating spans; obsolete ones are removed
from projected context, not raw history. Unrelated prose and opaque bases are never searched for
reminder text to delete.

In Pi `1.1.0`, input queued during post-run compaction can resume without running a normal start
hook or receiving the steered reminder. The final hook does not create a missing reminder. The
reminder's goal is to restore needed inputs, distinguish historical claims from evidence, check
current files/Git when it matters, and avoid repeating completed actions. It asks for a reread
before overwriting an existing file with `write` unless the contents are in view, not before every
small edit. Tests verify prompt delivery in their fixtures, not model compliance.

## Session-backed lookup

Use recovery for history already established in the conversation, including earlier outputs,
decisions and provenance. Inspect project files for current state or new project details; cheap
local rereads and recomputations are reasonable. A partial search does not establish absence.
The [bundled skill](../skills/context-retrieval/SKILL.md) gives procedural guidance, not a
mandatory preflight. Session audits and cross-session debugging are separate workflows.

### Recover historical details

| Default tool | Use when |
|---|---|
| `context_expand({text, selector?, cursor?})` | A visible checkpoint fragment identifies one payload. Quote the fragment to recover it mechanically, with no model call. |
| `context_lookup({question})` | A subagent should search the recorded branch for evidence, a decision or its provenance. It is asked to cite ENTRY IDs; citations are not verified. |

`sessionEntries` reads the active raw branch, not other branches. Custom session locations and
live in-memory sessions work through the session manager. The operator-only
`MECH_COMPACT_LOOKUP_SESSION_FILE` can point recovery at an absolute, nonempty session file. An
invalid override does not fall back to the live branch. Pi's persistent opener can migrate an old
file in place; use a copy if preserving the original bytes matters. The lookup admission counter
and expansion target index still come from the active session.

### Focused expansion

Canonical anchors record entry IDs and, for calls, block indices, IDs and names. The builder remaps
anchors during row changes and emits targets for **surviving** signatures, displayed custom quotes
and shortened prose. No target is generated for an omitted row, unshortened prose or a hidden
custom body. `expandTargets` uses literal matching and verifies the stored source digest. Ambiguous
matches page candidates; select one with the same text plus its returned `selector`. Page payloads
with the returned `cursor`, keeping other inputs fixed. Restart if the candidate set or source
changes. An unmatched quote is not a general branch search.

Expansion of a call returns its recorded arguments and the matched raw result, including text,
status, structured content when present and an omitted-image count. It can find results outside
the compaction preparation. A context-edited read can show replacement text inline while expanding
its unchanged call returns the **original** output. A changed call can fail digest validation.
Standalone Bash, displayed custom messages and shortened prose return their recorded fields or
text, not image bytes. One known cap edge: an equal-length quote-to-ellipsis change can leave a
visible Bash quote out of sync with its target. A shorter distinctive prefix can still match.

### Transcript tools and budgets

`branchToTranscript` renders the raw branch in memory on lookup. It preserves recorded assistant
text/thinking, tool arguments and textual results without a general per-entry truncation pass,
but not image bytes, ordinary result detail/structured objects, custom state bodies or replacement
bodies. System prompts appear as section information. A separate entry/section index, not text
that looks like an ENTRY header, determines attribution.

| Subagent tool | Direct equivalent | Paging contract |
|---|---|---|
| `list_entries` | `context_list_entries` | Headers and first-line previews; `offset` is a character offset. |
| `grep` | `context_search` | Per-line case-insensitive regex (invalid patterns use literal text); match `offset` and `charOffset` inside a match's rendered context. |
| `show_entry` | `context_show_entry` | One `id`, optional `includeRelated` (off by default); character `offset`, character budget and `maxLines`. |

List and search return a `throughEntry` boundary for paging against appends. Repeat it and the
other effective parameters when continuing. The subagent uses one transcript snapshot per lookup;
direct tools render afresh. Related entries are one hop in chronological order: assistant to
matched results, or result to its originating assistant (including sibling calls, not their
results). Relations use raw pending IDs and matching tool names.

`context_lookup` runs sequentially. The default limit is three consecutive distinct lookup call
IDs, including earlier pending siblings, until a user message, standalone Bash or non-recovery
result resets the count. Assistant prose, thinking and `context_expand` results neither consume
nor reset slots. Zero disables this admission check. An admitted lookup uses the configured model
or falls back to the session model, and inherits the main agent's thinking level clamped to the
selected model for both search and write-up. The transcript and searches stay in the subagent's
context; bounded findings come back to the main agent.

The default search budget is 25 substantive turns, with a separate ceiling of three times that
budget on search-phase model calls. A batch is free of the substantive charge only if every call
consumes a distinct continuation already issued before the batch. New queries, changed parameters
and invented, reused or duplicate continuations count; all such responses still spend model calls.
At the substantive limit, valid paging can continue while cursors and calls remain. An answer after
the paging-only warning carries an incomplete marker. Exhaustion otherwise allows one final
tool-free write-up; a failed write-up returns the latest available text marked incomplete. Lookup
uses Pi's provider-neutral stream API without forcing caching off. The budgets bound the search,
not the accuracy of its conclusions.

### Explicit direct-recovery opt-in

The experimental direct adapter checks **all entries** at `session_start`. Without a saved choice,
opt-in is allowed only before any compaction anywhere in the session, including a Pi summary.
`transparent-compact:main-agent-lookup` locks the choice despite later setting changes. Markers
on visited paths let forks that copy the history inherit it. A locked session can still save
recovery defaults for future sessions.

Direct mode hides both `context_lookup` and `context_expand` and exposes the three direct tools
above against the same indexed transcript backend. Bounded results enter the main context without
a subagent or its budgets. The adapter rewrites generated guidance before sizing and placement,
and substitutes [direct skill guidance](../extensions/lib/main-agent-retrieval.md) for this
package's advertised skill and skill command. Historical prose and retained read output are not
rewritten.

## Commands and settings

`/compact-settings` edits a draft in an idle TUI with no queued input. It can apply a branch patch
or merge edited fields into the project or global Pi settings file and apply a patch. Start with
Pi's effective settings (including trusted project overrides). Environment variables override
supported initial keys; branch entries patch the resulting defaults in order. A null branch patch
clears that key's override. `transparent-compact:settings`, `transparent-compact:cap-compaction`
and `transparent-compact:compaction-method` participate. The direct-recovery lock is separate.

| Preference under `transparentCompact` | Default | Environment suffix after `MECH_COMPACT_` |
|---|---|---|
| `compactionMethod` | `verbatim` (`summary` is experimental) | — |
| `capMode` | `warn` | — |
| `maxSummaryChars` / `maxSummaryPercent` | 25% of the model window | `MAX_SUMMARY_CHARS` / `MAX_SUMMARY_PERCENT` |
| `maxUserPromptChars` / `maxAssistantProseChars` | 4,000 / 8,000; zero disables the respective limit | — |
| `lookupModel` | Session model | `LOOKUP_MODEL` |
| `lookupTurns` / `lookupMaxCalls` | 25 / 3 | `LOOKUP_TURNS` / `LOOKUP_MAX_CALLS` |
| `mainAgentLookup` | `false` | `MAIN_AGENT_LOOKUP` (`1` or `0`) |

Fixed characters beat percentages **after** resolving each unit's defaults independently. A file
character budget can therefore beat an environment percentage. File saves serialize fixed token
budgets as characters and use a null alternative unit to mask inheritance. The settings menu uses
Pi's file mutation queue, does not overwrite malformed settings, and rechecks session/leaf and
idle state before applying the session patch. A completed file write can survive a rejected
session update. Read choices are separate branch state, not these settings.

`/export-checkpoint` writes the saved text (mechanical checkpoint, matching revision or Pi summary)
as UTF-8. It does not rebuild against newer reads and does not include native payloads, the tail or
request-time framing/reminder; exported slots can therefore still be visible. It can overwrite the
chosen file, so treat exports as sensitive historical data, not sanitized transcripts.

## Failure handling

| `session_before_compact` outcome | Effect |
|---|---|
| `{ compaction }` | Pi can append the mechanical result at its chosen boundary. |
| `{ cancel: true }` | Stop compaction, for example after a cancelled cap decision. |
| No override | Pi can run its default summarizer if the operation is still active. No preparation, an already-aborted signal or two empty lists also produce no override. |

On a mechanical build exception, the hook cancels for matched asides, active pruning, text-only
modes, FULL PROSE, native fidelity or a nonempty read selection **already resolved during the
build**. Otherwise it reports the error and permits Pi's fallback. A saved FIRST/LATEST preference
alone cannot block fallback if read discovery fails before that guard is set. A failed standalone
revision does not invoke Pi compaction at all.

Switching to `summary` does not replace an existing checkpoint by itself. On the next compaction,
the hook prepares Pi's `previousSummary` from the revision or native/text-mode projection when
needed, flattens native messages to text, and adjusts file-operation metadata. Pi then summarizes
normally. If native projection throws during that handoff, Pi can log the hook exception and
summarize the stale original preparation. That can put text excluded by a standalone revision
back into the summary request. It differs from the explicit request abort in `context_with_system`.
Repair or downgrade an invalid native pin before switching. Switching back after a summary keeps
that summary as an opaque base; only subsequent spans are mechanical.

## Persisted formats and compatibility

Session entries are a compatibility boundary. Keep old checkpoints usable through resume, tree
navigation, forks and repeated builds. Check with the maintainer if a change might break a saved
format; record deprecation versions and agree on a removal window before dropping support.

| Saved form | Current behavior |
|---|---|
| Mechanical checkpoint without `span.lines`, or Pi summary | Preserve as an opaque base. Do not reconstruct covered history, parse the base for individual turns or recut the session. |
| Older spans missing per-row metadata | Render stored text. Without owners, rows are not individually selectable; without a read position, an extra read copy cannot be inserted; without expansion provenance, use branch search rather than quote expansion. Do not guess these fields from prose. |
| Missing, unsupported or mismatching tool records | The pure cap validator treats the row as opaque, so it can be omitted but not structurally tightened; dictionary bindings may be absent. Malformed arrays can still fail earlier remapping/accounting. |
| Older optional mode or coverage fields | Missing optional modes mean no such selection; missing coverage timestamps do not get invented. Legacy `[ok]` remains display text, not an observed exit status. |
| Legacy `autoFilter` or `transparent-compact:auto-filter` | Ignored since `/filter-auto` was removed in `0.13.2`. They do not disable a `/fl` request. |

## Verification

From a source checkout, run `npm ci --ignore-scripts` and `npm test`. The suite uses synthetic
history, real Pi session managers and offline SDK responders, plus pure renderer tests. For the
published layout alone, `npm run test:package` exercises package contents, the real loader and a
package-only shell rendering. These checks establish behavior in their fixtures, not live-model
recovery quality, exact provider token counts or prompt-cache savings.
