import type { SessionEntry } from "@earendil-works/pi-coding-agent";

export const CHARS_PER_TOKEN = 3.5;
export const estimatedTextTokens = (chars: number) => Math.ceil(chars / CHARS_PER_TOKEN);
export const estimatedChars = (tokens: number) => Math.floor(tokens * CHARS_PER_TOKEN);

/** Persistent preferences come from Pi's effective settings. */
export type CapBudget = { unit: "auto"; value?: never } | { unit: "chars" | "tokens" | "percent"; value: number };
export type CapMode = "on" | "off" | "warn";
export const TAIL_THINKING_MODES = ["off", "llama-only", "on"] as const;
export type DropTailThinking = typeof TAIL_THINKING_MODES[number];

export function shouldDropTailThinking(mode: DropTailThinking, provider?: string): boolean {
  // Match llama.cpp provider names, not model IDs, Ollama, or arbitrary local endpoints.
  return mode === "on" || (mode === "llama-only" && /(?:^|[-_.])llama(?:cpp)?(?:$|[-_.])/i.test(provider ?? ""));
}

export interface Preferences {
  capMode: CapMode;
  capBudget: CapBudget;
  maxUserPromptChars: number;
  warnOnLargePrompts: boolean;
  maxAssistantProseChars: number;
  dropTailThinking: DropTailThinking;
  lookupModel: string;
  lookupTurns: number;
  lookupMaxCalls: number;
  mainAgentLookup: boolean;
}
export const DEFAULT_PREFERENCES: Readonly<Preferences> = {
  capMode: "warn",
  capBudget: { unit: "auto" },
  maxUserPromptChars: 8000,
  warnOnLargePrompts: true,
  maxAssistantProseChars: 8000,
  dropTailThinking: "llama-only",
  lookupModel: "",
  lookupTurns: 25,
  lookupMaxCalls: 3,
  mainAgentLookup: false,
};
export type PreferenceKey = keyof Preferences;
export type PreferencePatch = { [K in PreferenceKey]?: Preferences[K] | null };
export const SETTINGS_ENTRY = "transparent-compact:settings";
const LEGACY_METHOD_ENTRY = "transparent-compact:compaction-method";
export const CAP_ENTRY = "transparent-compact:cap-compaction";
export const MAIN_MODE_ENTRY = "transparent-compact:main-agent-lookup";
// DEPRECATED: legacy autoFilter settings and transparent-compact:auto-filter
// session entries are intentionally ignored. TODO(1.x.x): remove this note and
// the associated autoFilter compatibility fixtures; do not restore the option.
export const PREFERENCE_KEYS: PreferenceKey[] = ["capMode", "capBudget", "maxUserPromptChars", "warnOnLargePrompts", "maxAssistantProseChars",
  "dropTailThinking", "lookupModel", "lookupTurns", "lookupMaxCalls", "mainAgentLookup"];

export function validCapBudget(value: unknown): value is CapBudget {
  if (!value || typeof value !== "object") return false;
  const { unit, value: n } = value as CapBudget;
  if (unit === "auto") return n === undefined;
  if (typeof n !== "number" || !Number.isFinite(n) || n <= 0) return false;
  if (unit === "percent") return n <= 100;
  return Number.isSafeInteger(n) && (unit === "chars" || (unit === "tokens" && Number.isSafeInteger(estimatedChars(n))));
}

/** Resolve at use time so a model switch never freezes the automatic budget. */
export function capBudgetChars(budget: CapBudget, contextWindow?: number): number | undefined {
  if (budget.unit === "chars") return budget.value;
  if (budget.unit === "tokens") return estimatedChars(budget.value);
  if (!contextWindow || !Number.isSafeInteger(contextWindow) || contextWindow <= 0) return;
  const ramp = Math.min(1, Math.max(0, (contextWindow - 128_000) / 128_000));
  const percent = budget.unit === "auto" ? 20 + 5 * ramp : budget.value;
  const tokens = Math.max(1, Math.floor(contextWindow * percent / 100));
  const chars = estimatedChars(budget.unit === "auto" ? Math.min(tokens, 125_000) : tokens);
  return Number.isSafeInteger(chars) ? chars : undefined;
}

export function parseCapBudget(text: string): CapBudget | undefined {
  if (text.trim() === "auto") return { unit: "auto" };
  const match = /^(\d+(?:\.\d+)?)(c|t|%)$/.exec(text.trim());
  if (!match) return;
  const budget: CapBudget = { value: Number(match[1]), unit: match[2] === "c" ? "chars" : match[2] === "t" ? "tokens" : "percent" };
  return validCapBudget(budget) ? budget : undefined;
}
export function capBudgetText(budget: CapBudget): string {
  if (budget.unit === "auto") return "auto";
  return `${budget.value}${budget.unit === "chars" ? "c" : budget.unit === "tokens" ? "t" : "%"}`;
}
export function validPreference(key: PreferenceKey, value: unknown): boolean {
  switch (key) {
    case "capMode": return value === "on" || value === "off" || value === "warn";
    case "capBudget": return validCapBudget(value);
    case "dropTailThinking": return TAIL_THINKING_MODES.some((mode) => mode === value);
    case "maxUserPromptChars":
    case "maxAssistantProseChars": return integer(value, 0) !== undefined;
    case "warnOnLargePrompts":
    case "mainAgentLookup": return typeof value === "boolean";
    case "lookupModel": return typeof value === "string" && (!value.trim() || /^[^/\s]+\/\S+$/.test(value.trim()));
    case "lookupTurns": return integer(value, 1) !== undefined;
    case "lookupMaxCalls": return integer(value, 0) !== undefined;
  }
}
export function recoveryLocked(entries: readonly SessionEntry[]): boolean {
  return entries.some((entry) => entry.type === "compaction" || (entry.type === "custom" && entry.customType === MAIN_MODE_ENTRY));
}

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** Deprecated summary setting: read only to warn users, never to select a writer. */
export function legacySummarySelected(settings: unknown, entries: readonly SessionEntry[]): boolean {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry.type !== "custom") continue;
    const data = object(entry.data);
    const method = entry.customType === SETTINGS_ENTRY ? data.compactionMethod
      : entry.customType === LEGACY_METHOD_ENTRY ? data.method : undefined;
    if (method === "summary" || method === "verbatim") return method === "summary";
    if (method === null) break; // Use the file setting.
  }
  return object(object(settings).transparentCompact).compactionMethod === "summary";
}

function integer(value: unknown, minimum: number): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= minimum ? value : undefined;
}

function percent(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 && value <= 100 ? value : undefined;
}

function nonempty(value: unknown): string | undefined {
  return typeof value === "string" ? value.trim() || undefined : undefined;
}

export function resolveConfig(settings: unknown, env: Record<string, string | undefined> = process.env) {
  const config = object(object(settings).transparentCompact);
  const envNumber = (name: string) => {
    const raw = nonempty(env[name]);
    return raw === undefined ? undefined : Number(raw);
  };
  // Invalid or empty overrides are ignored, just like invalid file values.
  const chars = integer(envNumber("MECH_COMPACT_MAX_SUMMARY_CHARS"), 1) ?? integer(config.maxSummaryChars, 1);
  const percentage = percent(envNumber("MECH_COMPACT_MAX_SUMMARY_PERCENT")) ?? percent(config.maxSummaryPercent);
  // Resolve each key's precedence first; a fixed character cap wins over a percentage.
  const defaultCapBudget: CapBudget = chars !== undefined ? { unit: "chars", value: chars }
    : percentage !== undefined ? { unit: "percent", value: percentage } : DEFAULT_PREFERENCES.capBudget;
  const direct = nonempty(env.MECH_COMPACT_MAIN_AGENT_LOOKUP);
  return {
    defaultCapBudget,
    lookupTurns: integer(envNumber("MECH_COMPACT_LOOKUP_TURNS"), 1) ?? integer(config.lookupTurns, 1) ?? DEFAULT_PREFERENCES.lookupTurns,
    lookupMaxCalls: integer(envNumber("MECH_COMPACT_LOOKUP_MAX_CALLS"), 0) ?? integer(config.lookupMaxCalls, 0) ?? DEFAULT_PREFERENCES.lookupMaxCalls,
    lookupModel: nonempty(env.MECH_COMPACT_LOOKUP_MODEL) ?? nonempty(config.lookupModel),
    mainAgentLookup: direct === "1" ? true : direct === "0" ? false
      : typeof config.mainAgentLookup === "boolean" ? config.mainAgentLookup : DEFAULT_PREFERENCES.mainAgentLookup,
  };
}

/** Branch-local overrides; null removes an override rather than freezing today's default. */
export function preferenceState(settings: unknown, entries: readonly SessionEntry[], env: Record<string, string | undefined> = process.env) {
  const cfg = resolveConfig(settings, env), file = object(object(settings).transparentCompact);
  const defaults: Preferences = {
    capMode: validPreference("capMode", file.capMode) ? file.capMode as CapMode : DEFAULT_PREFERENCES.capMode,
    capBudget: cfg.defaultCapBudget,
    maxUserPromptChars: integer(file.maxUserPromptChars, 0) ?? DEFAULT_PREFERENCES.maxUserPromptChars,
    warnOnLargePrompts: typeof file.warnOnLargePrompts === "boolean" ? file.warnOnLargePrompts : DEFAULT_PREFERENCES.warnOnLargePrompts,
    maxAssistantProseChars: integer(file.maxAssistantProseChars, 0) ?? DEFAULT_PREFERENCES.maxAssistantProseChars,
    dropTailThinking: validPreference("dropTailThinking", file.dropTailThinking) ? file.dropTailThinking as DropTailThinking : DEFAULT_PREFERENCES.dropTailThinking,
    lookupModel: cfg.lookupModel ?? DEFAULT_PREFERENCES.lookupModel, lookupTurns: cfg.lookupTurns, lookupMaxCalls: cfg.lookupMaxCalls,
    mainAgentLookup: cfg.mainAgentLookup,
  };
  const overrides: Partial<Preferences> = {};
  const apply = (patch: Record<string, unknown>) => {
    for (const key of PREFERENCE_KEYS) {
      if (patch[key] === null) delete overrides[key];
      else if (validPreference(key, patch[key])) Object.assign(overrides, { [key]: patch[key] });
    }
  };
  for (const entry of entries) {
    if (entry.type !== "custom") continue;
    const data = object(entry.data);
    if (entry.customType === SETTINGS_ENTRY) apply(data);
    else if (entry.customType === CAP_ENTRY) apply({ capMode: data.mode, capBudget: data.budget });
  }
  const values = { ...defaults, ...overrides };
  return { values, defaults, overrides };
}

export function sessionPreferences(settings: unknown, entries: readonly SessionEntry[]): Preferences {
  return preferenceState(settings, entries).values;
}
