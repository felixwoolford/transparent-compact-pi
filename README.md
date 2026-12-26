# transparent-compact-pi

Context compaction and pruning for [Pi](https://pi.dev/) that keeps conversation text verbatim instead of replacing it with a model-generated summary or truncation. It removes thinking and most tool output from the active context, while keeping user messages, assistant text, algorithmically compacted tool-call stubs and explicitly selected reads. 

When the agent needs a detail that is no longer in context, it can use retrieval tools to search the recorded session history with a subagent (no extra extension required). Compaction itself does not make a model call.

The user can also [selectively manipulate which turns to hold in the current context](#filter-turns) in higher or lower fidelity, and [specify file reads to be retained in the context in full](#retain-reads), (e.g. a spec or plan).

This extension is aimed at addressing two main issues that other compaction techniques face, which are especially exacerbated in agents running on lightweight and local LLMs: 
- Model summaries such as Pi's default method can lead to degradation and confabulation of details that can cause confident blunders.
- Mechanical compression (i.e. no model call) + retrieval systems can be effective when the agent knows what to look for, but omitting session structure from the retained context can make the actual use of retrieval less reliable.

`transparent-compact` is also a mechanical compression + retrieval system, but its design keeps manipulation of conversation text to a minimum and maximises the agent's awareness of its own compacted state, with the aim of avoiding confabulation and encouraging accurate retrieval of historical details. [This study](https://arxiv.org/abs/2610.20116) found that this approach performed particular well with lightweight models and with frontier models as well.

The extension is particularly suited to capable local models with reasonably large context windows (over 128k tokens), such as Qwen 3.8 27B running on llama.cpp with an RTX 5090, but it is also effective with frontier models and larger context windows. 

## Install

```bash
pi install npm:@foliox/transparent-compact-pi
```

Alternatively, install from GitHub:

```bash
pi install git:github.com/felixwoolford/transparent-compact-pi
```

or a local checkout

```bash
pi install /absolute/path/to/transparent-compact
```

## Use

Once loaded, the extension handles Pi's automatic compactions. To compact manually, enter:

```text
/compact
```

No additional setup is necessary. The agent can autonomously recover missing details from session history as needed.

### Optional: Reduce Pi reserveTokens

Optionally, I recommend one change to Pi's global settings in `~/.pi/agent/settings.json` - reduce `compaction.reserveTokens` to **8192** from the default 16384. Since no model summary is written, there is less need for a reserve. This lets you use more of the context window before automatic compaction, but still leaves some space for long replies to overflow the reserve without being cut off:

```json
{
  "compaction": {
    "reserveTokens": 8192
  }
}
```

### Manual compaction

I find that compaction with this method is so fast and disrupts the agent's behaviour so little that it is beneficial to use manual compaction much more aggressively than with the default model summary -- whenever there is a natural break in the task rather than when the context is reaching the window limit. This keeps the agent's context lean and focussed on the current task. I recommend experimenting to find what compaction strategies best suit your work style.

## Advanced / Optional: manually editing your context

One of the advantages of keeping the original conversation structure is that you can decide retrospectively which parts of a session are worth keeping in context.

### Filter turns

While the agent is idle, run `/filter-turns` to edit the current checkpoint. If you don't have one yet, run `/compact` first.

You can prune individual turns, ranges of turns or entire compaction groups. You can also adjust how much detail is retained.

The editor lets you browse the conversation, search for particular topics, preview the agent's view of the resulting checkpoint and estimate the impact of your changes on context usage.

I find that browsing just the user prompts is a particularly effective way of navigating a long session and identifying stretches of work that are no longer relevant.

If you already know you're going on a tangent, you can use `/fl <message>` (filter later) to send a normal message and flag that turn for automatic pruning once it's fully compacted.

### Retain reads

You can also do the opposite of pruning and keep specific read files in context that compaction would normally remove, by using `/retain-reads`.

This is particularly useful for relatively static documents such as specifications, plans or project constraints that you'd like the agent to keep in mind throughout a session.

Retained reads are historical snapshots, not live references to files. For frequently changing files, it's usually better to have the agent re-read them as needed.

You can also declare files for automatic retention in `AGENTS.md` or `CLAUDE.md`:

```text
<retain-reads>
docs/SPEC.md
latest: docs/WORKING-NOTES.md
</retain-reads>
```

Paths are relative to the instruction file. By default the first read is retained; `latest:` selects the most recent. These declarations don't cause files to be read automatically.

### Notes on manual context editing

- The manual context editors are entirely optional, you can get the benefits of the core transparent compaction system without ever using them.
- Changes are reversible. The original session history is preserved, and each save creates a restore point in `/tree`.
- Editing context can reduce prompt-cache reuse. The best time to make changes is generally just after compaction, before continuing the conversation.

The [Filtering turns and retaining reads guide](docs/FILTERING.md) has more detailed usage and design explanations.

## Settings menu and configuration

Open `/compact-settings` while the agent is idle to adjust checkpoint size limits, lookup models and recovery.

Use **↑/↓** to navigate and **Space** or **e** to edit. Press **d** to restore a setting's built-in default. A `*` marks pending edits.

Press **Enter** to review, then choose where to apply your changes:

- **Session:** use them in the current session branch.
- **Project:** also save defaults in `.pi/settings.json`.
- **Global:** also save defaults in `~/.pi/agent/settings.json`.

Press **Enter** again to confirm, or **Esc** to go back or cancel. Session choices survive compaction and resume.

### Checkpoint size cap

The default checkpoint cap (`auto`) is **20% of the model's context window** for windows up to 128,000 tokens. The share rises linearly to **25%** at 256,000 tokens and stays at 25% for larger windows, up to a maximum of **125,000 estimated tokens**.

Choose a mode in `/compact-settings`:

- **warn** (default): apply the cap and report any shortening after saving the checkpoint.
- **on:** apply the cap silently.
- **off:** disable cap-based trimming.

Enter `auto` for the default or override it with a budget such as `25%`, `20000t` for estimated tokens, or `80000c` for characters. Token estimates use 3.5 characters per token.

Trimming progressively reduces tool stubs before truncating assistant prose and, finally, user prose. Some content, including retained reads, is not trimmed. The budget covers only the checkpoint. Pi keeps the most recent messages verbatim in a separate tail, which counts toward the model's context window but not toward the checkpoint budget. Disabling the cap can leave too much context for the model.

### Lookup and recovery

By default, a subagent searches recorded history using the session model. The **Lookup model** picker offers Pi's scoped models—or all available models if no scope is configured. Search by model ID, provider or name, or choose **Use session model**.

**Lookup search turns** limits each search. **Consecutive lookups** limits consecutive retrieval attempts; `0` means unlimited.

**Direct recovery is experimental.** It lets the main agent search and read history itself, avoiding a separate model call but putting retrieved pages into the main context. The lookup-model and subagent search limits do not apply.

Choose recovery mode before the first compaction. Once direct recovery is enabled, or the session has compacted, the menu can only save recovery-mode defaults for new sessions.

### Settings files

Pi reads global settings from `~/.pi/agent/settings.json` and project settings from `.pi/settings.json`.

| Key | Default | Values or purpose |
| --- | --- | --- |
| `capMode` | `"warn"` | `"warn"`, `"on"` or `"off"` |
| `maxSummaryPercent` | Unset | Fixed percentage of the model's context window. Leave this and `maxSummaryChars` unset for `auto`. |
| `maxSummaryChars` | Unset | Fixed character cap; takes precedence over the percentage |
| `maxUserPromptChars` | `8000` | **User prompt limit**: characters kept per prompt in the compacted checkpoint. `0` disables this limit. |
| `warnOnLargePrompts` | `true` | **Large prompt warnings**: ask before sending a prompt over the limit in the terminal UI. `false` disables warnings without changing the limit. |
| `maxAssistantProseChars` | `8000` | **Assistant prose limit**: characters of prose kept per assistant message in the compacted checkpoint. `0` disables this limit. |
| `lookupModel` | Session model | `provider/modelId`; must support tool calls |
| `lookupTurns` | `25` | Maximum substantive search turns per lookup |
| `lookupMaxCalls` | `3` | Maximum consecutive lookup attempts; `0` means unlimited |
| `mainAgentLookup` | `false` | `true` enables experimental direct recovery |

Project settings override global settings. Environment overrides take precedence over files; recorded session choices take precedence over both.

### Environment overrides

For individual launches or automation:

| Variable | Corresponding setting |
| --- | --- |
| `MECH_COMPACT_MAX_SUMMARY_PERCENT` | `maxSummaryPercent` |
| `MECH_COMPACT_MAX_SUMMARY_CHARS` | `maxSummaryChars` |
| `MECH_COMPACT_LOOKUP_MODEL` | `lookupModel` |
| `MECH_COMPACT_LOOKUP_TURNS` | `lookupTurns` |
| `MECH_COMPACT_LOOKUP_MAX_CALLS` | `lookupMaxCalls` |
| `MECH_COMPACT_MAIN_AGENT_LOOKUP` | `mainAgentLookup`: `1` enables, `0` disables |

`MECH_COMPACT_LOOKUP_SESSION_FILE` optionally supplies an absolute session JSONL path for history retrieval instead of the current branch. Leave it unset for ordinary use.

## Other stuff
### Export the checkpoint

For debugging, use `/export-checkpoint [path]` to save the current checkpoint as plain text. Without a path, it writes `pi-checkpoint-<session-id>.txt` in the working directory; quote paths containing spaces.

This exports the saved text, including confirmed filtering and read-retention edits, without rebuilding or changing context. Recent messages and separately reinserted PROSE+TOOLS/FULL messages are not included.

### Tests and benchmarks
I have done three studies using this compaction method:
 - [A report on a set of benchmarks (arXiv)](https://arxiv.org/abs/2610.20116)
 - [A case study on how compaction affects task continuity across compaction events (arXiv)](https://arxiv.org/abs/2611.38421)
 - [Plots from an upcoming paper (AI generated from my data, not well explained yet)](https://github.com/felixwoolford/transparent-compact-pi/blob/master/docs/figure_atlas.pdf).

I recently noticed that someone else ran a benchmark independently and [transparent-compact-pi came out on top (scrugo.com).](https://scrugo.com/reviews/memory-management-for-local-qwen-27b-pi-blackhole-pi-vcc-pi-protokoll-billion-context-or-transparent)

I would be very happy to hear from anyone who has done any sort of independent testing with this extension.

### Local inference suggestion

Lookups using the session model can disrupt the main session's prompt cache. For a single-slot llama.cpp server (`-np 1`), enable `--cache-ram <MiB>` with enough host memory for the main session state. On other engines, use prefix caching, KV offloading, or sufficient parallel capacity to keep both sessions resident.

### License

[MIT](LICENSE).

Research figures associated with this repository, including those shared elsewhere with a reference to this repository, are licensed separately under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Please credit Felix Woolford and cite the relevant study when reusing them.
