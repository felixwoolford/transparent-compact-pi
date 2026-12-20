# Note on this doc

This doc is entirely agent-maintained and intentionally highly detailed. For users, the readme may be enough to get you started on filtering.

# Filtering turns and retaining reads

Suppose you spent twenty turns investigating a bug, ruled out your first theory, then
found the cause. You want the agent to remember the conclusion and the spec it read
along the way, without carrying the whole investigation into the next task.

- **`/filter-turns`** lets you choose how much of each conversation turn to keep.
- **`/retain-reads`** lets you keep a particular file's recorded `read` output, even
  if you prune the turn in which the agent read it.
- **`/fl <message>`** (filter later) flags an aside for pruning when you send it.

All three are optional. Ordinary compaction keeps conversation text and compact tool
signatures, subject to size limits. You can wait until you know which work mattered
before deciding what to leave out.

[Walkthrough](#keep-the-spec-prune-the-investigation) · [Turn editor](#filter-turns) ·
[Checkpoint preview](#preview-the-checkpoint) · [Token estimates](#understand-the-token-estimates) ·
[Read retention](#retain-reads) · [Review](#review-and-save) · [Restore points](#undo-a-saved-edit)

## Keep the spec, prune the investigation

Use Pi's interactive terminal while the agent is idle and the message queue is empty.
If you don't have a checkpoint yet, run `/compact` first. Imagine these turns are
now in one compaction group:

```text
18  Read docs/SPEC.md. Could retries explain the duplicate events?
19  Try disabling retries and run the test again.
20  Check the logs from the first run too.
21  So retries are ruled out. Let's fix the duplicate subscription.
```

Keep the spec from turn 18 and the conclusion in turn 21. That last turn tells the
agent why it shouldn't try disabling retries again. The intermediate experiments
can go.

1. Open `/retain-reads`. Press `/`, type `SPEC.md`, then press **Enter** to jump to
   the path. Use **Space** to choose **FIRST**. Press `p` to check that the read
   contains the requirements you need. **Esc** goes back. Press **Enter** to review
   the selected outputs, then **Enter** again to save.
2. Open `/filter-turns`. Move to the compaction containing the investigation and
   press `e`. You'll see just your prompts, as in the example above.
3. On turn 18, press `v` to mark it. Press `]` twice to reach turn 20. The highlight
   includes both ends. Press `c` (Conversation) to check the replies before pruning.
4. Press `x` to prune the range. The prose stays readable, but the headings now say
   **PRUNED**. Press **Enter** to return to the picker with those edits in your draft.
5. Press `c` in the picker to preview the checkpoint. Type `/SPEC.md` and press
   **Enter**. The retained text should follow a `[Turn manually filtered]` marker.
   Check that turn 21 is still there too. Press `r` to review the changes, then
   **Enter** to save, or **Esc** to go back and adjust them.

The distinction matters: **PRUNED** keeps the spec you selected separately.
**PROSE ONLY** would keep the conversation but hide the spec.

## What changes when you save?

Pi keeps the newest part of the conversation in full (the **recent tail**) and
represents older work in a **checkpoint**. Both editors change what the agent gets
on subsequent requests on the current branch. They don't start another compaction,
move the boundary, call a model or edit files. Choices survive reloads and carry
forward to later compactions on that branch.

- `/filter-turns` needs an editable checkpoint. If there isn't one, run `/compact` first.
- `/retain-reads` also works **before** the first compaction. In that case you're
  choosing what to keep when those reads eventually enter a checkpoint.

**Pruning is not deletion or redaction.** The session still records the conversation,
and the agent can recover omitted details from history. Pruning a turn doesn't undo
any work that happened in it.

Changing an early part of the prompt can reduce prompt-cache reuse on the next
request. If you plan several edits, a good time to make them is just after compaction,
before continuing the conversation.

## Filter turns

A **turn** starts at a user message and includes everything up to the next user
message. You can inspect a single reply or tool call, but editing it changes the
whole turn.

### Find the right stretch of work

The picker opens with compaction groups folded. Groups follow **when compaction ran**,
so compacting at natural breaks gives you a useful index of the session. Pi may have
kept the last few turns of a group in the recent tail. You can't change a turn's
fidelity while any part is still there, or if the checkpoint doesn't represent it
individually. You can still inspect locked `[-]` turns.

| Key | In the picker |
| --- | --- |
| `↑` / `↓` | Move through visible rows, including open group headings. |
| `→` | Expand a group or turn in place. If there's nothing more to expand, open the reader. |
| `←` / `z` | Fold the current turn or group / toggle the folded overview. |
| `/` | Find prompts, assistant prose, tool signatures and paths, even in folded or pruned turns. One result per turn. |
| `e` | Read the focused turn, group or marked range. |
| `c` | Find this turn or group in the draft checkpoint. |
| `t` | Rank kept, editable turns by estimated size. Enter jumps to one; Esc returns without moving. |
| `?` | Show keyboard help, including Vim navigation. |

**A group heading targets the whole group, even when open.** After expanding a group
with `→`, press `↓` to target just its first turn. If in doubt, look at the number
of editable and skipped turns above the list.

In any search, type to update the matches, use `↑` / `↓` to pick one, **Enter** to
jump or **Esc** to cancel. After accepting, `n` / `N` goes to the next / previous
match. Search is literal and case-insensitive. The picker doesn't search large tool
results; search the checkpoint or a read preview for retained output.

### Read before deciding

`e` opens the **turn reader**. Groups and ranges start in **Input**; individual turns
and their subentries start in **Detailed**. Switch views without changing the draft:

| Key | View | What you can inspect |
| --- | --- | --- |
| `i` | Input | Your prompts only. Useful for finding task boundaries. |
| `c` | Conversation | Prompts and assistant replies, without tools. |
| `d` | Detailed | Prose, tool signatures and retained reads. Higher fidelity modes also expose recorded tool calls and results. |

Use `→` to fold or unfold a turn or section. Large payloads start folded. `[` / `]`
(or `K` / `J`) move to the previous / next turn within the open group or range.

The reader shows uncapped prose even for pruned turns, respecting explicit Pi
message replacements and omissions. The heading tells you the draft mode. For example,
**Input** changes what *you see*; **USER ONLY** changes what *the agent keeps*.

### Edit one turn or a range

In the picker or turn reader, `x` prunes, **Space** cycles common choices, and `f`
cycles all available modes. In the reader, these keys affect only the current turn
unless you mark a range **inside the reader**. Opening a group is safe for editing
one turn at a time.

Press `v` to mark one end, move to the other, then apply an edit. You can move in
either direction. In the picker, a search jump can extend the range across folded
groups: **all intervening turns count**, not just the matches. Bulk edits skip locked
turns and pending asides. For a mix of modes, the first **Space** or `f` sets all
editable turns to **PRUNED**. Press `v` or **Esc** to unmark without undoing the edit.

| Mode | What stays in context | When to use it |
| --- | --- | --- |
| `[ ]` **PROSE + SIG** | Conversation text and compact tool signatures. | Default. Keep the discussion and a trail of actions. |
| `[P]` **PROSE ONLY** | User and assistant text, no tool activity. | Keep a discussion or decision. |
| `[U]` **USER ONLY** | Your prompt alone. | Keep a requirement without a misleading answer. |
| `[X]` **PRUNED** | A marker, plus any separately retained reads. | Drop a detour or obsolete investigation. |
| `[+]` **FULL PROSE** | Untrimmed user and assistant text; tools remain signatures. | Protect a long prompt or answer on a turn marked `*`. |
| `[○]` **PROSE+TOOLS** | Original messages with full tool arguments and results, with markers instead of thinking. | Keep exact evidence from several tools. |
| `[■]` **FULL** | Original messages including recorded thinking and images where available. | Keep as much of a particular turn as the provider supports. |

**Space** cycles **PROSE + SIG → PROSE ONLY → PRUNED → PROSE + SIG**. From other
editable modes it goes straight to **PRUNED**. To reverse an edit exactly, use `u`.

**PROSE+TOOLS** and **FULL** can be expensive. If you only need one document,
[retain the read](#retain-reads) instead. If Pi can't match a tool call with its result or the
protected content won't fit the model window, choose a lighter mode.

### Flag an aside in advance

```text
/fl What's the difference between at-least-once and exactly-once delivery?
```

`/fl` sends a normal message, not an isolated side conversation. It flags **that
turn only** for pruning at the next manual or automatic compaction that moves the
whole turn out of the recent tail. Follow-ups are ordinary turns.

While it says **Pending**, select the individual turn and press **Space** to cancel
the flag. This doesn't change the recent tail. If it's already pruned, restore it
and save. A deliberate keep or restore carries forward to later compactions.

## Preview the checkpoint

Press `c` **in the picker** for **Agent's view of Checkpoint**. This is one continuous
document, not a list of changes. It opens at the focused turn, the first visible
turn of a group, or the top of the document if you've marked a range.

The preview applies current size limits and includes retained reads and the location
dictionary that explains references such as `@1`. It doesn't include the recent
tail. **PROSE+TOOLS** and **FULL** appear as markers here; Pi inserts the messages
at those positions when preparing the model request. Use `e` to inspect the turn.

| Key | In the checkpoint preview |
| --- | --- |
| `/` | Search the rendered draft, including retained text. Pruned or trimmed text won't match. |
| `e` | Read the turn behind a line, even a pruning marker. Enter returns to the preview. |
| `x` | Prune the focused turn. The cursor stays on its marker. |
| `Space` | Restore the mode from before pruning in this visit, or **PROSE + SIG** if already pruned on entry. |
| `v` | Measure whole lines, **not** a range of turns. Move or search to extend. `v` or Esc clears the mark. |

Try `g` → `v` → `G` to measure the entire checkpoint. Counts include actual line
breaks, not terminal wrapping. The estimate uses four characters per token and
covers only the selected text. Clear the mark before editing.

For the **saved** text rather than a fresh draft, use `/export-checkpoint [path]`.
Neither the export nor the preview is the complete model request.

## Understand the token estimates

- **Beside a turn:** estimated cost before size limits. On a pruned turn the dim
  number estimates what restoring it would cost, not the size of its marker.
- **At the top:** estimated total context, including the checkpoint, original messages
  inserted for high-fidelity turns, recent tail, system instructions and tool schemas.
  **Net Δ** compares with the saved context. Free space accounts for the reserve.
- **In an unchanged picker:** the estimate reflects what's saved. The checkpoint
  preview always renders with current limits. If you changed the [checkpoint size
  cap](../README.md#checkpoint-size-cap) since compaction, the two can differ.

Pruning a 5,000-token turn may save less than 5,000 tokens. If the checkpoint was
already at its cap, older text that was trimmed can now fit again. The first prune
also adds a short explanation for the agent, counted as *scaffolding*. Use `t` to
find candidates and **Net Δ** to judge the result. These are estimates, not provider
billing counts.

## Retain reads

A retained read is a **historical snapshot of what the tool returned**, not a link
to the file on disk. It's useful for a stable spec, an agreed plan or the original
constraints of a task. For changing source files, ask the agent to read them again
when it needs their current contents.

The picker lists successful text outputs from the `read` tool on this branch.
Nothing is retained separately by default. Shell output, failed reads and images
don't qualify. Mentioning a path in a prompt or instruction file isn't enough:
the agent must actually read it.

| Key | In `/retain-reads` |
| --- | --- |
| `↑` / `↓` or `k` / `j` | Move in the list, preview or review. |
| `/` | Highlight paths without filtering the list. In preview or review, search the output text. |
| `Space` / `f` | Cycle **OFF → FIRST → LATEST → OFF**. |
| `o` | Order files by first or latest read time. This doesn't change which read you keep. |
| `p` / `→` | Preview the selected output. **OFF** previews the first read without selecting it. |
| `d` | Remove the manual choice and use the declared default, or **OFF** if none. |
| `Enter` | From the list, review selected outputs. From review, confirm and save. |
| `Esc` | Go back from preview or review. From the file list, discard the draft and exit. |

### Which version do FIRST and LATEST keep?

**FIRST** selects the earliest read of the path on this branch. **LATEST** selects
the most recent one. A read can span several pages if the agent reads them in
sequence in the same turn, advancing without a gap. Restarting at the beginning,
using another tool in between or starting a new turn starts a separate read.
Each page keeps its recorded text and pagination notices.

For example, suppose the agent reads lines 1–100 and then 101–200 of a spec. Later
it reads just lines 40–50 to check a clause. **FIRST** can keep both original pages;
**LATEST** keeps only the later excerpt. Check **full** or **partial** and preview
with `p`. The extension never fills gaps by reading the file itself.

Editing a file doesn't refresh a retained copy. Even a newer `read` doesn't rewrite
the saved checkpoint immediately. **LATEST** is evaluated again when the checkpoint
is rebuilt. `/filter-turns` review can therefore report a retained-read refresh
even when no turn modes changed.

### How retention interacts with turn modes

| Where the selected read came from | What happens |
| --- | --- |
| **PROSE + SIG** or **FULL PROSE** | The checkpoint includes the output at the original read position. |
| **PRUNED** | The output follows the turn's pruning marker. |
| **USER ONLY** or **PROSE ONLY** | The copy is hidden while this mode is active. The retention choice is remembered. |
| **PROSE+TOOLS**, **FULL** or the recent tail | The original result is already present. No duplicate is added. |

**OFF** disables the extra copy, not an original result. The read picker's total
measures selected output text, not necessarily the additional context cost. Retained
copies are protected from checkpoint trimming, so a large selection can push the
checkpoint over its target size.

### Declare defaults for a project

Put a block like this in `AGENTS.md`, `AGENTS.override.md` or `CLAUDE.md`:

```text
<retain-reads>
docs/SPEC.md
latest: docs/WORKING-NOTES.md
</retain-reads>
```

Use one literal path per line, relative to the instruction file. Plain paths mean
**FIRST**. `latest:` means **LATEST**. These declarations don't open files or match
wildcards. A manual choice, including **OFF**, overrides the declaration on this
branch until you reset it with `d`.

## Review and save

In `/filter-turns`, the picker and both readers share a draft. **Only confirming
the review saves it.**

- `u` / `Ctrl-R` undo / redo one operation, including a whole range. `Ctrl-Z` /
  `Ctrl-Y` also work. `•` marks unsaved changes; `,` / `.` jump between them.
- In either reader, **Enter** or `←` goes back with edits intact. **Esc** clears a
  mark first, then discards edits made since you opened that reader. Earlier draft
  edits survive. If you opened a turn from the checkpoint, you return there first.
- Press **Enter** in the picker or `r` in either reader to review the **whole draft**.
  Review shows what you're changing, including text you're removing. **Esc** goes
  back to editing; **Enter** confirms.
- In the picker, **Esc** clears a range first, then asks before abandoning edits.
  `y` discards them; `n` or **Esc** keeps editing. In `/retain-reads`, **Esc** from
  the file list cancels immediately.

## Undo a saved edit

To change a few choices, reopen the relevant editor. This keeps everything you've
done since the save.

Both editors also create a **restore point** just before each confirmed change.
Use it to return to the conversation as it was before that save, leaving any later
messages on the edited branch:

1. Open `/tree` and press `Ctrl-L` to show labelled entries.
2. Select the **Before /filter-turns** or **Before /retain-reads** label from the
   save notification. Choose **No summary**.
3. **Send a message on the restored branch before quitting Pi.** Navigation alone
   doesn't change which branch reopens on resume.

The edited branch and its later messages remain available in `/tree`. Switching
branches doesn't revert filesystem changes.
