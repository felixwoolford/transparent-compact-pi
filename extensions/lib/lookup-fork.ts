import { getCurrentTools, getDeclaredTools, hasNonAdditiveToolChanges, uuidv7, validateToolArguments } from "@earendil-works/pi-ai";
import type { Message, Tool, ToolCall, Usage } from "@earendil-works/pi-ai";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { convertToLlm } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

type Settings = ReturnType<ExtensionAPI["getSettings"]>;

const responsesApis = ["openai-codex-responses", "openai-responses", "azure-openai-responses"];
type ResponsesBody = Record<string, unknown> & { input: unknown[] };
function isResponsesBody(body: unknown): body is ResponsesBody {
  return !!body && typeof body === "object" && "input" in body && Array.isArray(body.input);
}

// Pi can project a forced prompt, hide declarations, or apply provider-level
// edits after context_with_system. For Responses use the serialized parent
// prefix itself. Let Pi serialize the private suffix (including tool deltas,
// reasoning signatures and call IDs), splitting at a one-use synthetic item.
function replayResponses(parent: ResponsesBody) {
  const boundary = `lookup-boundary-${uuidv7()}`;
  function onPayload(body: unknown) {
    if (!isResponsesBody(body) || body.model !== parent.model) throw new Error("Lookup fork request model changed");
    const cut = body.input.findIndex((item: any) => item?.role === "user" && item.content?.[0]?.text === boundary);
    if (cut < 0) throw new Error("Lookup fork prefix boundary missing");
    return { ...body, instructions: parent.instructions, tools: parent.tools, prompt_cache_key: parent.prompt_cache_key,
      input: [...parent.input, ...body.input.slice(cut + 1)] };
  }
  return { boundary, onPayload };
}

// Keep the request that produced the lookup, not a reconstruction from the raw
// branch. The latter would include pending calls, omit transient transforms and
// potentially put pruned material back into the prompt.
export class LookupRequest {
  private readonly sessionId: string;
  private readonly model: ExtensionContext["model"];
  private readonly thinking: ExtensionContext["thinkingLevel"];
  private readonly calls = new Set<string>();
  private responses?: ResponsesBody;
  private parentInput = 0;

  constructor(private readonly messages: AgentMessage[], ctx: ExtensionContext, private readonly settings: Settings) {
    this.sessionId = ctx.sessionManager.getSessionId();
    this.model = ctx.model;
    this.thinking = ctx.thinkingLevel;
  }

  observe(payload: unknown) {
    if (this.model && responsesApis.includes(this.model.api) && isResponsesBody(payload)) this.responses = payload;
  }

  bind(message: Extract<Message, { role: "assistant" }>) {
    this.calls.clear();
    if (!this.model || message.provider !== this.model.provider || message.model !== this.model.id || message.api !== this.model.api) return;
    this.parentInput = inputTokens(message.usage);
    for (const block of message.content) {
      if (block.type === "toolCall" && block.name === "context_lookup") this.calls.add(block.id);
    }
  }

  fork(id: string, ctx: ExtensionContext) {
    if (!this.calls.delete(id) || this.sessionId !== ctx.sessionManager.getSessionId() || !this.model || !ctx.model ||
        this.model.id !== ctx.model.id || this.model.provider !== ctx.model.provider || this.model.api !== ctx.model.api) return;
    const prefix = convertToLlm(this.messages);
    if (prefix[0]?.role !== "system" || !getCurrentTools(prefix).some(t => t.name === "context_lookup")) return;
    // Pi applies image blocking *after* context_with_system. Never replay
    // blocked images, even if an extension supplied them as a custom message.
    if (this.settings.images?.blockImages) {
      for (const [i, msg] of prefix.entries()) {
        if ((msg.role !== "user" && msg.role !== "toolResult") || !Array.isArray(msg.content) ||
            !msg.content.some(b => b.type === "image")) continue;
        const placeholder = "Image reading is disabled.";
        const content = msg.content.map(b => b.type === "image" ? { type: "text" as const, text: placeholder } : b)
          .filter((b, j, all) => b.text !== placeholder || all[j - 1]?.text !== placeholder);
        prefix[i] = { ...msg, content };
      }
    }
    const replay = this.responses && replayResponses(this.responses);
    return {
      prefix, model: this.model, boundary: replay?.boundary,
      // Reuse prompt routing but don't advance the parent's WebSocket/thread.
      options: { sessionId: this.sessionId, transport: "sse" as const, disableContinuation: true, onPayload: replay?.onPayload,
        reasoning: this.thinking === "off" ? undefined : this.thinking, thinkingBudgets: this.settings.thinkingBudgets },
      stats: new ForkStats(this.parentInput),
    };
  }
}
export type LookupFork = NonNullable<ReturnType<LookupRequest["fork"]>>;

// Some Pi transports collapse system/tool changes into the head, invalidating
// the entire shared prefix. Use native additions only when they stay in place.
function inlineTools({ model, prefix }: LookupFork, tools: Tool[]) {
  const compat = model.compat as { supportsMidConvoSystemMessages?: boolean; supportsAdditionalTools?: boolean;
    supportsToolSearch?: boolean; supportsMidConvoToolChanges?: boolean } | undefined;
  if (!compat?.supportsMidConvoSystemMessages) return false;
  const declared = getDeclaredTools(prefix);
  if (tools.some(tool => declared.some(t => t.name === tool.name))) return false;
  if (model.api === "anthropic-messages") return !!compat.supportsMidConvoToolChanges &&
    prefix[0]?.role === "system" && !!prefix[0].toolsAdded?.length;
  return responsesApis.includes(model.api) &&
    (compat.supportsAdditionalTools || compat.supportsToolSearch) && !hasNonAdditiveToolChanges(prefix);
}

export function prepareFork(fork: LookupFork, tools: Tool[], role: string, brief: string) {
  const messages = fork.prefix.slice();
  const timestamp = Date.now();
  if (fork.boundary) messages.push({ role: "user", content: fork.boundary, timestamp });
  // Namespace the private declarations: `grep` may already mean filesystem search.
  const privateTools = tools.map(t => ({ ...t, name: `transcript_${t.name}` }));
  const native = inlineTools(fork, privateTools);
  fork.stats.transport = native ? "inline" : "context_lookup";
  const instructions = "This is a private retrieval fork. Do not continue the preceding task or use the main agent's tools. " +
    "Use the preceding context for orientation only. Verify the question's premises against raw entries and report contradictory evidence.\n\n";
  let request = brief;
  if (native) {
    const namespaced = role.replace(/\b(list_entries|grep|show_entry)\b/g, "transcript_$1");
    messages.push({ role: "system", content: instructions + namespaced, toolsAdded: privateTools, timestamp });
  } else {
    // Only the fork interprets this envelope. Never call Pi's tool executor.
    request = instructions + role + "\n\nIn this fork only, invoke each transcript tool through context_lookup. " +
      'Set question to a JSON string like {"tool":"grep","args":{"pattern":"error"}}. This searches locally, not recursively. ' +
      "No other calls are available. Argument schemas:\n" + tools.map(t => `${t.name}: ${JSON.stringify(t.parameters)}`).join("\n") + "\n\n" + brief;
  }
  messages.push({ role: "user", content: request, timestamp });

  // Decode separately from the actual assistant message: tool results must
  // refer to the original wire name and ID on the next request.
  function decode(call: ToolCall) {
    try {
      const envelope = !native && call.name === "context_lookup" && typeof call.arguments.question === "string"
        ? JSON.parse(call.arguments.question) : undefined;
      const tool = tools.find(t => native ? call.name === `transcript_${t.name}` : t.name === envelope?.tool);
      if (tool) {
        const args = native ? call.arguments : envelope.args ?? {};
        return { name: tool.name, arguments: validateToolArguments(tool, { ...call, name: tool.name, arguments: args }) };
      }
    } catch { /* Invalid requests consume a search turn like any other new query. */ }
    return { name: "", arguments: {} };
  }
  return { messages, decode };
}

function inputTokens(u: Usage) { return u.input + u.cacheRead + u.cacheWrite; }

// Keep the first request separate: later hits can be entirely fork-local.
class ForkStats {
  constructor(readonly parentInput: number) {}
  transport?: "inline" | "context_lookup";
  calls = 0;
  firstInput = 0;
  firstCacheRead = 0;
  readonly usage: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  record(u: Usage) {
    if (this.calls++ === 0) {
      this.firstInput = inputTokens(u);
      this.firstCacheRead = u.cacheRead;
    }
    for (const k of ["input", "output", "cacheRead", "cacheWrite", "totalTokens"] as const) this.usage[k] += u[k];
    for (const k of ["reasoning", "cacheWrite1h"] as const) if (u[k] !== undefined) this.usage[k] = (this.usage[k] ?? 0) + u[k];
    for (const k of ["input", "output", "cacheRead", "cacheWrite", "total"] as const) this.usage.cost[k] += u.cost[k];
  }
}
