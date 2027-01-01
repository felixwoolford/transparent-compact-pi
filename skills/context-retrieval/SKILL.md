---
name: context-retrieval
description: "Guidance for recovering details hidden by compaction: how to use context_expand, when to use context_lookup, and how to handle incomplete results."
---

# Recovering compacted context

Compaction hides earlier details from your current view.
The original conversation history, including recorded tool outputs and your reasoning, is preserved in the session and can be retrieved.
Selected retained reads and the uncompacted tail remain available; recover only
hidden information needed for the task.

## Using `context_expand`

Recover a tool call's original arguments and result from the compacted checkpoint
using its label or by quoting its stub. Recover a truncated passage or custom
message by quoting an excerpt from it.

For example, to recover the Python code and its output from
`[Tool12]: bash{cd @177 && python [body]}`:

```text
context_expand({"text":"Tool12"})
```

`Tool12` identifies the tool call; `@177` identifies a location. Ordinary prose,
location references, previous expansion results and the uncompacted conversation
cannot be expanded.

- **Several matches:** choose by preview and surrounding text. Repeat the same
  `text` with the returned `selector` and no `cursor`.
- **More pages:** copy the returned `cursor`, keeping `text` and any `selector`
  unchanged.
- **No match:** check that you have copied the label or quotation from the
  compacted checkpoint. To recover a tool result, quote its stub rather than
  your earlier description of the result or the output you expect.

## Using `context_lookup`

For history you cannot readily recover by direct expansion, use `context_lookup`
with a specific historical question. Include any details that might help the
subagent locate the relevant material.

```text
context_lookup({"question":"What alternatives did we consider for parsing shell commands, and why did we choose the current approach?"})
```

## Interpreting recovered material

Recovery is limited to the current branch of this conversation. Expansion returns
the original material. Lookup returns the subagent's findings from the recorded
conversation. Historical outputs tell you what you observed then, not necessarily
what is true now.

A lookup may return incomplete results. If the subagent cannot find something,
that does not mean it was never recorded.
