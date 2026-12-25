# transparent-compact: recommendations from the task-cost runs

These numbers come from one model on three coding tasks. To check them against real use (answer lengths, span sizes, how often
the cap is reached), you can ask the user for permission to scan their own pi sessions. Don't read them without it.

## For 0.16.3

### 1. Let llama.cpp reuse the old checkpoint (the user's priority)

**Problem.** After 25 of 26 compactions only 1,793 tokens came from cache: everything before the checkpoint.
The rest was reread, although 88–98% of the previous checkpoint text was unchanged.

**Cause.** Qwen 4's memory can't be partly rolled back, so llama.cpp can only resume from saved points. It saves them at the
start of a user message (the last one, or any more than `--checkpoint-min-step` past the previous point; default 8,192
tokens) and near the end of the prompt (`tools/server/server-context.cpp:4374-4568`). tc sends the checkpoint as one user message.

**Change.** In `frameCheckpoint` (`extensions/lib/turn-context.ts:166`), send:
1. the intro and span 1 as one user message;
2. each later span as its own user message;
3. everything after the last span (location dictionary, boundary text, closing tag) as a final user message, because it changes every time.

- Earlier messages must stay byte-identical between compactions.
- Spans were often 3–6K tokens, under the 8,192 spacing, so not every span gets a point. Either group spans until a message
  passes about 8.2K (never regrouping old ones), or suggest `--checkpoint-min-step 2048` in the README.
- Check that other code expecting a single checkpoint message still works, and that chat templates accept consecutive user messages.

**Test.** Send two successive checkpoints to llama.cpp in the old and new layouts, and compare `cached_tokens` on the second.
Pass: it rises from about 1.8K to near the end of the last saved span. Port 8080 is in use by the study; ask the user first.

**Gain.** Small on a fast GPU: about 128K tokens, or 20 seconds, in one 8-compaction run. Larger on slower machines.

### 2. Scale the cap with the window, and count at 3.3 characters per token (decided by the user)

| Window | Share | Tokens |
|---|---|---|
| up to 128K | 20% | about 26K at 128K |
| 128K–256K | rising linearly to 25% | about 64K at 256K |
| 256K–500K | 25% | 125K at 500K |
| above 500K | falls, because of the 125K maximum | 125K |

- **Why:** at 131K, today's cap allowed a checkpoint of about 43K real tokens, leaving about 57K to work in after the tail. This rule and an 8K reserve leave about 81K.
- **One variable, used everywhere tc estimates tokens (decided by the user).** For example `CHARS_PER_TOKEN = 3.3`, in `extensions/lib/config.ts`.
  - Replace the literal 4 in `index.ts:79,82,89`, `config.ts:43` and `turn-filter.ts:132`, and the "4 chars/token" labels (`index.ts:89`, `turn-filter.ts:655`).
  - `messageTokens` (`turn-context.ts:207`) wraps pi's `estimateTokens`, which always divides by 4. Rescale its result there (× 4 / `CHARS_PER_TOKEN`),
    so context estimates, previews and warnings use the same scale.
  - `index.ts:944` turns that estimate back into characters, so it must then multiply by the variable, not 4. Change both together.
  - Side effects: tc's estimates will read about 21% higher than pi's own. They'll overstate plain code by 12–23%.
- **Both changes shrink the checkpoint:** in characters, the cap is about a third smaller than today's at 128K, and 17.5% smaller from 256K to 500K.
- An explicit user setting should still win. The default is in `extensions/lib/config.ts:18`.

Why 3.3, in characters per token:

| | o200k (OpenAI) | Qwen 4 | DeepSeek V4.1 | GLM-5.4 | Llama 3.1 | Devstral 2 |
|---|---|---|---|---|---|---|
| tc checkpoints (27) | 3.45 | 3.22 | 3.37 | 3.45 | 3.46 | 3.26 |
| Source code (948 files) | 4.04 | 3.71 | 3.77 | 4.07 | 4.07 | 3.81 |
| Diffs | 3.19 | 2.86 | 3.00 | 3.18 | 3.21 | 2.92 |
| Logs | 2.58 | 1.88 | 2.50 | 2.43 | 2.58 | 1.84 |

- For tc text, 3.3 is within about 5% on average on all six tokenizers, and -8% to +18% for single checkpoints. 4 undercounts by 13–20%.
- It was chosen on this same data: 4 tc sessions on 3 coding tasks. Scripts: `taskcost/cpt/`.

### 3. Default reserve of 8K, overridden by pi settings (decided by the user)

Simulated from 6,792 real answers, 131K window, restarting at 40K:

| Reserve | Useful output per compaction | Answer cut off |
|---|---|---|
| 16K (pi default) | 54.8K | 5% of compactions |
| 8K | 59.0K | 13% |
| 4K | 60.8K | 23% |

- Real cut-off rates will be higher, since long answers cluster. 8K gets most of the gain with far fewer cut-offs than 4K.
- I found no pi API for an extension to set the reserve. Simplest: recommend a value in the README, and show a notice if the user hasn't set one.
- Possible workaround: return `cancel` from `session_before_compact` when `reason` is `threshold` and the context is still below
  window − 8K. pi emits compaction start/end events for each cancelled attempt, so check what the user sees.

## For 0.17

### 4. Trim in bigger steps
At the cap, trim to about 80% of it. Trimming small amounts at every compaction would change old spans and lose the caching from item 1.

### 5. Tidy long shell outlines (`extensions/lib/tool-stubs/shell.mjs`)
- Drop bare `echo`/`printf`, and fold repeats (`×9`).
- Keep the first plain word after a project script: `pipeline.sh promote`, not `pipeline.sh[@1]`.
- Outlines reached 1,104 characters. The first two changes saved 1–9% of the checkpoint; the third adds a little text but says what was run.

### 6. OpenAI caching
- GPT-5.5 and earlier cache at regular intervals, so the current layout should already work.
- GPT-5.6 and later save only at the end of the latest message. tc would need explicit breakpoints at span ends, and I didn't see pi sending any. Item 1's layout is a prerequisite.
- Source: https://developers.openai.com/api/docs/guides/prompt-caching

## Future to-do (too heavy for now, per the user)

### 7. Measure characters per token instead of assuming it
- Work it out per model from the token counts returned with each response: characters sent / prompt tokens, cached ones included.
  Count everything sent (system prompt, tool definitions, thinking). The first response after a compaction is the best sample.
- Start from 3.3, limit it to a sane range (say 2–5), and let a user setting override it.
- Update it only at compaction and ignore small changes, or old spans get retrimmed and item 1's caching is lost.
- Precedent: Gemini CLI's experimental context manager starts at 3 and corrects from reported usage (google-gemini/gemini-cli#26888).

### 8. Speculative, low priority: tc's full-context check
Found by reading the code, never seen happening. Not agreed with the user in detail; look into it before changing anything.
- `checkContextBudget` (`turn-context.ts:201,209`) only runs when turns are kept as FULL PROSE, PROSE+TOOLS or FULL. On each request it estimates
  the whole context, and aborts the request if that plus a reserve of up to 20,480 tokens exceeds the window (about 110.6K at 131K).
- pi would compact at about 123K with an 8K reserve. At 3.3 characters per token, tc might block a request before pi gets to compact.
- Possible fix: use the same reserve as compaction, with some margin.
