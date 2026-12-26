# Note on this doc

This doc is entirely agent-maintained and intentionally highly detailed. For users, the readme may be enough to get you started on ordinary usage.

# transparent-compact-pi design

Maintenance reference for `0.16.4`. [`package.json`](../package.json) pins Pi `1.11.0` for tests
and requires Node.js 22.19 or newer. Host-specific caveats refer to that Pi version. For usage,
see [the README](../README.md) and [Filtering turns and retaining reads](FILTERING.md).
Verify design claims against the code and behavior tests.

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
| [Turn modes and revisions](#user-controlled-turn-filtering) | `filterTurns`, `latestFilterRevision`, [`turn-filter.ts`](../extensions/lib/turn-filter.ts), [`turn-browser.ts`](../extensions/lib/turn-browser.ts), [`turn-panels.ts`](../extensions/lib/turn-panels.ts), [`turn-reader.ts`](../extensions/lib/turn-reader.ts), [`turn-context.ts`](../extensions/lib/turn-context.ts) | `scripts/turn-filter-ui-tests.cjs`, `scripts/turn-filter-tests.cjs`, `scripts/turn-fidelity-tests.cjs`, `scripts/export-checkpoint-tests.cjs` |
| [Read selection and placement](#explicit-read-retention) | [`read-retention.ts`](../extensions/lib/read-retention.ts), `buildMechanicalSummary` | `scripts/read-retention-tests.cjs`, `scripts/file-evidence-tests.cjs` |
| [Cap and estimates](#how-cap-trimming-works) | `resolveCapLimit`, [`checkpoint-cap.ts`](../extensions/lib/checkpoint-cap.ts), `estimateCheckpoint`, `checkContextBudget` | `scripts/progressive-cap-tests.cjs`, `scripts/cap-policy-tests.cjs`, `scripts/checkpoint-save-tests.cjs`, `scripts/context-readout-tests.cjs` |
| [Request and reminder](#instruction-envelope-and-persistent-re-orientation) | `context_with_system`, `projectCheckpoint`, `projectReorientation`, `frameCheckpoint` | `scripts/reorientation-tests.cjs`, `scripts/turn-fidelity-tests.cjs` |
| [Recovery](#session-backed-lookup) | `sessionEntries`, `branchToTranscript`, [`context-expansion.ts`](../extensions/lib/context-expansion.ts), `runLookupSubagent`, [`main-agent-lookup.ts`](../extensions/lib/main-agent-lookup.ts) | `scripts/context-expansion-tests.cjs`, `scripts/runtime-lookup-tests.cjs`, `scripts/lookup-budget-tests.cjs`, `scripts/lookup-paging-tests.cjs`, `scripts/main-agent-lookup-tests.cjs` |
| [Settings](#commands-and-settings) | [`config.ts`](../extensions/lib/config.ts), [`settings-menu.ts`](../extensions/lib/settings-menu.ts) | `scripts/config-tests.cjs`, `scripts/settings-menu-tests.cjs` |

## Deterministic checkpoint

Pi owns the `/compact` command, manual/threshold/overflow triggers, cut point and recent tail. Pi's
`keepRecentTokens` default is 20,000 in the pinned version; the actual tail depends on the cut.
The extension can change the TUI description for `/compact`, not its handler.
`session_before_compact` renders Pi's two prepared lists in order and returns `firstKeptEntryId`
and `tokensBefore` unchanged. Free-form compaction instructions do not steer this renderer.
An unsuccessful build [explicitly cancels](#failure-handling) rather than yielding to Pi's summarizer.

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
collect base and spans; validate stored tool records
  → resolve native groups and eligible read copies; insert reads at recorded positions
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

Interactive TUI submissions over `maxUserPromptChars` prompt before sending unless
`warnOnLargePrompts` is off. Disabling warnings in the dialog writes a session preference,
not a new limit. FULL PROSE uses a timestamped `transparent-compact:full-prose-turn`
marker like `/fl`. The first span containing the user entry imports its ID into
`fullProseTurnIds`, even for a split turn. Further spans use the saved snapshot, so
`/filter-turns` can undo the choice without the marker reapplying it.

`/fl` sends an ordinary user message from an idle session with no queued input.
An input bridge appends `transparent-compact:aside-turn` at `message_end`, just before Pi
persists that user message. The next raw user entry consumes the marker and must match its
timestamp. Later inputs or session changes clear a failed bridge. There is no classifier.

**Eligible asides are pruned at the next verbatim compaction**, manual or automatic.
Tail-overlapping asides stay visible; the editor can toggle
their pending exclusion, not their fidelity. Explicit keeps/restorations update
`keptAsideTurnIds` so later compactions respect them. There is no `/filter-auto` policy.

### Browsing and editing groups

The picker, search, reader and review share one full-screen Pi overlay. Each view reserves
space for its header and controls, then fills the remaining rows with scrollable content or
blank lines so folding or narrowing a search does not shift the frame. The picker and reader
use the same header and control heights. The live estimate stays immediately below the title;
a size-limit warning replaces the usual hint instead of displacing the first content row.

The picker groups turns by **where compaction ran on the active branch**, not the earlier
`firstKeptEntryId` cut. A turn belongs to the group containing its user entry even if later
activity crosses a break. Empty groups are omitted. The picker starts in the folded overview
with the first compaction focused. Up and Down visit every visible row, including open group
headers, without changing folds. A focused header targets the whole group, open or folded.
Home targets the first turn if its group is open, otherwise the first folded header.
Left closes details or folds the group. Right expands the group or turn without moving the
cursor; if nothing more can expand inline, it works like `e`. `z` toggles the overview.

Vim navigation aliases share the same movement logic. Search keeps its normal text editing keys.
`?` opens scrollable help over the picker, readers, ranking or review. `t` in the picker ranks
kept, editable turns with known estimates by descending pre-cap tokens, breaking ties in
chronological order. It reads numeric estimates, not formatted labels or native payload text.
Enter reveals the turn in the chronological picker. Esc leaves the original folds and cursor alone.

`v` anchors an inclusive range of original turn indices. Moving, folding or jumping to a search
hit changes the endpoint, not the membership of intervening groups. `x` prunes; Space and `f`
cycle to one shared mode (mixed selections start at PRUNED). Only modes available to all
editable targets are offered. Bulk edits skip locked turns and pending tail flags. Native
validation runs for every target before the draft changes; the picker shares one lazy projection
across these checks. Esc ends the range without undoing draft changes. At the top level,
Esc closes an unchanged picker immediately. If the draft differs from the opening choices,
`y` confirms discard, Esc or `n` resumes editing, and Enter opens review. Pre-existing
flags and automatic retained-read refreshes do not trigger this warning by themselves.

`/` builds a local search index on demand, independent of draft modes and folds. It uses uncapped
prose, tool signatures, paths from validated location references and projected tool calls, and
the reader's projected prompts and replies for edited, split or unrepresented turns. An
explicit edit supersedes stale labels, canonical rows and location references in search.
Results are one per turn. Enter
reveals a match, `n`/`N` repeat the jump and cancelling search preserves the original folds.
Groups, ranges and searches are not persisted and require no model call.

`u` / Ctrl-Z and Ctrl-R / Ctrl-Y undo and redo edits across the picker and both readers.
Each operation stores just the affected turns and their previous and next modes. A failed edit
or no-op does not clear redo. A reader's first change snapshots the draft and both history
stacks, so cancelling the visit can even undo a change to the redo branch. History is local
to one invocation. `•` marks differences from the opening choices, including groups containing
edits. Comma and period jump backwards and forwards between edited turns in the current scope,
wrapping at either end. The checkpoint skips turns omitted by the cap.

### Editing from the reader

`e` opens groups and marked ranges in Input view (`i`, user prompts only), and individual turns in
Detailed view (`d`), including activity. `c` shows conversation without activity.
Opening an inline child starts in Detailed at that section, not a text match on its preview.
`→` toggles a turn or section fold. `[`/`]` move to adjacent turn headings within the reader's
scope, scrolling only far enough to bring the heading into view.

The reader and picker share validation and a live context estimate. The reader's scope bounds
navigation, **not edits**: `x`, Space and `f` act on the focused whole turn unless `v` marks
a range inside the reader. The first successful reader edit snapshots the prior draft. Esc
clears a range first; otherwise it restores the prior draft and picker position. Enter or `←`
keeps reader edits in the draft and reveals the focused turn in the picker, moving its endpoint if
a range is active there. `r` reviews the entire draft; Esc from review returns to the reader.
Only confirming review saves. The transcript itself is never editable.

This is not the save preview. Even pruned and text-only turns have their
uncapped prose and signatures; headers show the actual draft mode. Canonical rows carry validated
location references through read insertion and grouping. For native, edited, split or locked turns
use the uncompacted Pi projection instead, respecting explicit replacements and omissions. Only
native drafts offer full calls and results; only FULL offers recorded thinking. In projected
turns, match separately retained copies by result entry ID and show them in place of the
otherwise hidden result, never alongside a native result. All payloads start folded.
The reader navigates by turn, section and wrapped line; it wraps visible sections on demand,
not the whole range. Pruning keeps prose visible. If a
mode change removes a focused native payload, focus returns to the owning turn. Only draft
edits, not navigation or reading view switches, refresh the estimate.

### Live checkpoint preview

In the picker, `c` opens the entire draft as one scrollable document without folds. It uses
the checkpoint renderer, including size limits, retained reads, native slot markers and the
location dictionary. It does not append the recent tail or expand native payloads. This is a
fresh rendering under current settings, not the frozen text from `/export-checkpoint`.
A focused turn or inline child opens at its first surviving row. Open and folded group headers
jump to the group's first surviving turn. A missing turn or group produces a notice rather than
jumping to a different group. Marked ranges start at the top. `e` on an owned line, even a
pruning marker, opens its turn in Detailed view. Esc cancels just that nested visit. Enter or
Left returns to the checkpoint, preserving the reading position when unchanged and refreshing
the preview around the same turn after edits. Cancelling the outer visit still restores the
picker's original draft and history.

The renderer tracks the source turn of each surviving row through trimming and tool-prefix
merging, without writing that mapping into the checkpoint. Headers, the base, the dictionary,
ambiguous rows and locked turns cannot be edited. `x` prunes only the focused turn, ignoring
any picker range. Space restores its previous mode in this view, or PROSE + SIG for a turn
already pruned on entry. Edits re-render around the same turn; Esc, Enter, Left and `r` work
as in the turn reader. Inside the turn reader, `c` still selects Conversation.

The preview alternates the theme's border colours along the left edge by represented turn.
`┏` marks the start, `┃` continues the same turn across wraps and spans, and generated rows
keep the ordinary frame. Prompts use bold accent text, assistant prose uses normal text,
and tool signatures are muted. Styles follow the original row across line breaks, not
role labels quoted inside it. Pruning markers remain distinct from retained reads. Backgrounds
are reserved for focus, search and measurement. The footer counts physical checkpoint lines,
not terminal wraps. `/` searches only the displayed draft, including retained reads and the
location dictionary. Matches are literal and case-insensitive. Document offsets let a match
cross soft wraps without laying out the whole checkpoint. Up/Down step through hits, Enter
keeps the jump, and Esc restores the prior position and search. `n`/`N` repeat within the
preview. Pruning or restoring a turn refreshes the matches without moving to a different hit.

`v` marks an inclusive range of those physical lines for measurement only. The divider shows
UTF-16 characters and estimated tokens (3.5 characters per token, rounded up). Cumulative
line ends count the original text, including intervening newlines, carriage returns and hidden
terminal controls, but not display wrapping, padding or tab expansion.
Search and navigation move the endpoint. Prune and restore are disabled until `v` or Esc
clears the mark. The picker range and draft are unaffected.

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

`/filter-turns` and `/retain-reads` require an idle TUI and an empty queue. Without a verbatim
checkpoint, `/filter-turns` directs the user to run `/compact` first. `/retain-reads` can save
read choices for a future compaction even before the first checkpoint.

The editors use a local draft and confirmation. Editing a checkpoint requires an editable span;
it does not compact more history, move the cut, start a turn or rewrite any existing session entry.
A successful edit appends `transparent-compact:filter-revision` with the source compaction ID,
frozen summary, selection snapshots, read settings, expansion targets and native placements.
Before appending, the editor rechecks the session, leaf, active compaction, latest revision and
idle/queue state.

After those checks, both editors append a `transparent-compact:restore-point` custom entry,
label that entry with the command, change count (or read refresh) and its ID, then append the
edit. This also covers `/retain-reads` before the first compaction. No-op and cancelled drafts
write nothing. The marker contains no checkpoint or transcript copy. It is a dedicated node
because the previous leaf may already have a user label, and selecting a user message in Pi
would move to its parent. The revision remains the last entry on the edited branch.

Pi hides custom entries in the default tree. `/tree` → Ctrl-L (labelled entries) → the
**Before** label → **No summary** resumes from the marker, excluding the edit and all later
entries on that branch without deleting them. This does not revert filesystem changes.
Navigation alone changes only the in-memory leaf. Append a message on the restored branch
before quitting Pi to make that branch the one reopened on resume.

Some Pi versions advance the leaf before attempting to persist an entry. If a revision or
read policy append throws after advancing it, navigate back to the marker without a summary
and verify the leaf before clearing the label. The label removal then records the restored
branch. If navigation fails, keep the bookmark and warn that the edit may still be active.

The last matching revision after the active mechanical compaction wins, including after reload,
resume and tree navigation. Missing optional mode maps on that revision mean empty selections,
not fallback to the source compaction's choices. A later real mechanical compaction inherits the
active choices and supersedes the revision. Pi views based on its saved summary may still show or
size the original; `context_with_system` applies the revision to actual requests.

A no-op requires unchanged turn choices, read settings and rendered retained copies. The comparison
rebuilds those copies from branch inputs at the saved anchor and at the current leaf, not from
summary text. A new LATEST read in the tail, a context edit or a changed declaration can require
a revision without changing turn modes. The turn review flags the retained-read refresh separately.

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

`/retain-reads` edits OFF/FIRST/LATEST and can reset a path to its declaration. Its full-screen
picker highlights matching paths in place with `/`, keeping the full list in order. Output
preview and review search the displayed historical text instead. Enter accepts a match without
saving, Esc cancels the search, and `n`/`N` repeat it. Outside search, `j`/`k` mirror Down/Up.

Without an active mechanical checkpoint, a change appends
`transparent-compact:read-retention` for future builds;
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
  text or request. The `auto` budget uses 20% through 128,000 tokens, rises linearly to 25%
  at 256,000 and stays at 25% up to a maximum budget of 125,000 tokens. Explicit character
  (`c`), token (`t`) and percentage budgets bypass that ceiling. Window-based budgets round
  down to whole tokens, then token budgets round down to whole characters at 3.5 chars/token.
  An active window-based budget without a resolvable window cancels the build. Fixed overhead
  includes the base, span framing and annotations, boundary, and estimated native cost. The
  remaining row budget has a 500-character floor. The surviving location table costs space too.

Stored version-2 tool records must round-trip to their canonical row before remapping. The pure
`capSpans` renderer checks its inputs independently. It neither parses opaque tool text for
structure nor mutates canonical inputs. Each pass walks oldest first across spans and stops when
the budget fits:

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

`warn` and `on` apply the same cap. Only `warn` reports aggregate-cap shortening. In the TUI,
`session_compact` queues a muted line below `[compaction]` for delivery after Pi redraws the
transcript. Editor saves include the notice in the save message. The notice is not part of the
checkpoint. Set the policy in `/compact-settings`.

### Live context size preview

Per-turn readouts count selected compacted rows before limits or estimate the native messages.
PRUNED dims the restoration estimate, not the cost of its marker. The whole-context readout uses
the actual tail, framed checkpoint, native turns, current system/tool schemas and one current
reminder. Pending edits use the save renderer. With no changes, the picker, turn reader and
review measure the saved context. The live checkpoint view always measures its own rendering
under current settings, including any shortening, against that same saved baseline. The two
readouts are cached separately until an edit. Estimation is local and read-only.

Input, net delta and reserve-aware headroom use Pi's message estimates rescaled from 4 to 3.5
characters per token, plus eight framing tokens per message, not provider counts. Changes to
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
| Preview and save (`estimateCheckpoint`) | Framed, expanded checkpoint and projected tail, with the current system prompt, active tool schemas and expected reminder. Save re-estimates the final rendering before appending. |
| Request (`context_with_system`) | Actual projected and framed messages after system/tool restoration, including any reminder delivered. On projection or budget failure the hook notifies, explicitly calls `ctx.abort()` and throws. |

An over-budget protected selection is rejected before saving. The request check still guards
against later changes and does not silently trim protected prose or native payloads. Pi's host
views and boundary selection can still estimate the saved summary rather than the actual request.

## Thinking in the retained tail

`transparentCompact.dropTailThinking` is `off`, `llama-only` (default) or `on`. The default checks
the current provider name for a `llama` or `llamacpp` component (including `llama.cpp`), not the
model name, server URL or Ollama. Switching providers or changing this setting takes effect on
the next request; no checkpoint format or saved message changes are needed.

Before expanding native turns, `context_with_system` matches the retained assistant messages
against Pi's projection, which accounts for context edits. For plain Chat Completions thinking
(including llama.cpp), it replays only the final two sentences per assistant message in the native
thinking field. A period followed by whitespace separates sentences; a final fragment counts.
Signed, redacted and other non-editable reasoning is omitted without a placeholder, as are
replies left empty. If a prior transform changed the assistant prefix, TC
leaves it alone rather than risk stripping new messages. The compaction entry, not the most recent
filter revision, ends this range. Replies after it keep their thinking until the next compaction.
The context estimates and projected reminder account for the setting; Pi still chooses the cut.

For same-model OpenAI Responses replay, removing thinking also removes the paired item ID from
`callId|itemId` on both the tool call and its result. Pi checks the full IDs for missing results
before serializing `call_id`. This applies to PROSE+TOOLS as well, which still uses its placeholder.
FULL turns and messages without thinking keep their IDs. Recovery, read retention and expansion
use the original IDs in session history.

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
into the continuation. Queued input after post-run compaction can bypass the normal start hook.
On that resumed request, `context_with_system` supplies a missing reminder for the active
checkpoint and schedules a context-only save without queuing another turn. It does not override
an earlier transform that removes a recorded reminder. Idle compaction does not start work.

`projectReorientation` keeps only the last matching reminder and moves it after pending input
until a non-error, non-aborted assistant message is recorded after the checkpoint or revision.
Later it stays at its recorded position. Managed reminders are skipped when creating spans, and
obsolete ones are removed from projected context, not raw history. Unrelated prose and opaque
bases are never searched for reminder text to delete.

The reminder's goal is to restore needed inputs, distinguish historical claims from evidence, check
current file contents when needed, and avoid repeating completed actions. It asks for a reread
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
anchors during row changes and indexes the exact surviving call text, displayed custom quotes and
shortened prose. No target is generated for an omitted row, a call in an opaque tool row,
unshortened prose or a hidden custom body. `expandTargets` uses literal matching and verifies the
stored source digest. Ambiguous matches page candidates; select one with the same text plus its
returned `selector`. Page payloads with the returned `cursor`, keeping other inputs fixed.
Restart if the candidate set or source changes. An unmatched quote is not a general branch search.

Expansion of a call returns its recorded arguments and the matched raw result, including text,
status, structured content when present and an omitted-image count. It can find results outside
the compaction preparation. A context-edited read can show replacement text inline while expanding
its unchanged call returns the **original** output. A changed call can fail digest validation.
Standalone Bash, displayed custom messages and shortened prose return their recorded fields or
text, not image bytes.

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
clears that key's override. `transparent-compact:settings` and `transparent-compact:cap-compaction`
participate. The direct-recovery lock is separate.

| Preference under `transparentCompact` | Default | Environment suffix after `MECH_COMPACT_` |
|---|---|---|
| `capMode` | `warn` | — |
| `maxSummaryChars` / `maxSummaryPercent` | Automatic window-based cap | `MAX_SUMMARY_CHARS` / `MAX_SUMMARY_PERCENT` |
| `maxUserPromptChars` / `maxAssistantProseChars` | 8,000 each; zero disables the respective limit | — |
| `warnOnLargePrompts` | true; interactive TUI only | — |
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
| `{ cancel: true }` | Stop without saving a checkpoint: missing or empty preparation, abort or build failure. |

A failed build reports an error and explicitly cancels even if notification fails. Returning no
override or letting an exception escape can hand control to Pi's default summarizer. The
extension does neither. A failed standalone revision does not invoke Pi compaction.

## Persisted formats and compatibility

Session entries are a compatibility boundary. Keep old checkpoints usable through resume, tree
navigation, forks and repeated builds. Check with the maintainer if a change might break a saved
format; record deprecation versions and agree on a removal window before dropping support.

| Saved form | Current behavior |
|---|---|
| Mechanical checkpoint without `span.lines`, or Pi summary | Preserve as an opaque base. Do not reconstruct covered history, parse the base for individual turns or recut the session. |
| Older spans missing per-row metadata | Render stored text. Without owners, rows are not individually selectable; without a read position, an extra read copy cannot be inserted; without expansion provenance, use branch search rather than quote expansion. Do not guess these fields from prose. |
| Malformed, unsupported or mismatching tool records | Discard invalid metadata in the working copy before remapping. Surviving opaque tool rows flag unresolved location IDs. The cap may omit these rows but cannot tighten them or infer bindings. |
| Older optional mode or coverage fields | Missing optional modes mean no such selection; missing coverage timestamps do not get invented. Legacy `[ok]` remains display text, not an observed exit status. |
| Legacy `compactionMethod` setting or `transparent-compact:compaction-method` entry | Summary writing was retired in `0.15.0`. A saved `summary` selection only triggers a warning; it does not select a writer or rewrite settings. |
| Legacy `autoFilter` or `transparent-compact:auto-filter` | Ignored since `/filter-auto` was removed in `0.13.2`. They do not disable a `/fl` request. |

## Verification

From a source checkout, run `npm ci --ignore-scripts` and `npm test`. The suite uses synthetic
history, real Pi session managers and offline SDK responders, plus pure renderer tests. For the
published layout alone, `npm run test:package` exercises package contents, the real loader and a
package-only shell rendering. These checks establish behavior in their fixtures, not live-model
recovery quality, exact provider token counts or prompt-cache savings.
