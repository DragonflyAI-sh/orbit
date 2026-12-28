import type { Store } from "../store.ts";
import type { ModelRef, Role, RunLimits } from "./types.ts";

// RE/BA configuration (docs/reba.md, "Configuration"). Two layers:
//  1. the operator's defaults, from orbit.env (ORBIT_REBA_*), and below them the built-in defaults;
//  2. ORBIT's own overrides, set in chat with reba_settings and kept in <state>/reba-settings.json, limited to what layer 1 allows.
// ORBIT_REBA=off is the operator's switch and cannot be overridden from chat.

// The cheapest text model on OpenAI's price list when this was written (REBA_PRICES_AT), and it accepts reasoning effort "none".
export const DEFAULT_CHEAP_MODEL = "gpt-6-luna";
export const REBA_SETTINGS = ["ORBIT_REBA", "ORBIT_REBA_INFERENCE_MODEL", "ORBIT_REBA_DECISION_MODEL", "ORBIT_REBA_MODELS", "ORBIT_REBA_PAID", "ORBIT_REBA_MAX_CALLS", "ORBIT_REBA_MAX_SECONDS", "ORBIT_REBA_MAX_TOKENS", "ORBIT_REBA_MAX_USD"] as const;

// auto: ORBIT decides per turn. native / reba / both: that kind of reasoning for every turn that is not trivial.
export const SETTING_MODES = ["auto", "native", "reba", "both"] as const;
export type SettingMode = (typeof SETTING_MODES)[number];
export type Overrides = { mode?: SettingMode; inference?: string; decision?: string; by?: string; at?: string };
export type RebaConfig = {
  enabled: boolean;
  mode: SettingMode;
  inference: string;
  decision: string;
  // Every model spec a role may be set to from chat.
  pool: string[];
  paid: boolean;
  limits: RunLimits;
  problems: string[];
};

export const MODEL_SPEC = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

export function rebaConfig(env: NodeJS.ProcessEnv): RebaConfig {
  const problems: string[] = [];
  const raw = (k: string) => (env[k] ?? "").trim();
  const modeRaw = raw("ORBIT_REBA").toLowerCase();
  const off = ["off", "0", "false", "no"].includes(modeRaw);
  let mode: SettingMode = "auto";
  if ((SETTING_MODES as readonly string[]).includes(modeRaw)) mode = modeRaw as SettingMode;
  else if (modeRaw && !off && !["on", "1", "true", "yes"].includes(modeRaw)) problems.push(`ORBIT_REBA must be off or one of ${SETTING_MODES.join(", ")}; auto is used`);
  const paid = ["on", "1", "true", "yes"].includes(raw("ORBIT_REBA_PAID").toLowerCase());
  const spec = (k: string): string => {
    const v = raw(k);
    if (!v) return DEFAULT_CHEAP_MODEL;
    if (!MODEL_SPEC.test(v)) problems.push(`${k} is not a model id; ${DEFAULT_CHEAP_MODEL} is used`);
    else if (v === "openrouter" && !paid) problems.push(`${k} is openrouter but ORBIT_REBA_PAID is not on; ${DEFAULT_CHEAP_MODEL} is used`);
    else return v;
    return DEFAULT_CHEAP_MODEL;
  };
  const int = (k: string, dflt: number, min: number, max: number): number => {
    const v = raw(k);
    if (!v) return dflt;
    const n = Number(v);
    if (Number.isFinite(n) && n >= min && n <= max) return n;
    problems.push(`${k} must be a number from ${min} to ${max}; ${dflt} is used`);
    return dflt;
  };
  const inference = spec("ORBIT_REBA_INFERENCE_MODEL");
  const decision = spec("ORBIT_REBA_DECISION_MODEL");
  const extra = raw("ORBIT_REBA_MODELS").split(",").map((s) => s.trim()).filter(Boolean);
  const good = extra.filter((m) => MODEL_SPEC.test(m) && m !== "openrouter");
  if (good.length !== extra.length) problems.push("ORBIT_REBA_MODELS has entries that are not model ids; they are ignored");
  return {
    enabled: !off,
    mode,
    inference,
    decision,
    pool: [...new Set([DEFAULT_CHEAP_MODEL, inference, decision, ...good, "main", ...(paid ? ["openrouter"] : [])])],
    paid,
    limits: {
      maxCalls: Math.floor(int("ORBIT_REBA_MAX_CALLS", 12, 1, 60)),
      maxWallMs: int("ORBIT_REBA_MAX_SECONDS", 60, 5, 600) * 1000,
      maxTokens: Math.floor(int("ORBIT_REBA_MAX_TOKENS", 120_000, 2_000, 5_000_000)),
      maxCostUsd: int("ORBIT_REBA_MAX_USD", 0.25, 0.001, 100),
      maxBranches: 3,
      maxRepairs: 2,
      maxOutputTokensPerCall: 6_000,
    },
    problems,
  };
}

// The settings in force: the operator's, with ORBIT's stored overrides on top. An override that is no longer allowed is ignored.
export function effective(cfg: RebaConfig, store: Store<Overrides>): { mode: SettingMode; inference: string; decision: string; overridden: string[] } {
  let o: Overrides;
  try {
    o = store.read() ?? {};
  } catch {
    o = {};
  }
  const model = (v: unknown, dflt: string) => (typeof v === "string" && cfg.pool.includes(v) ? v : dflt);
  const mode = (SETTING_MODES as readonly unknown[]).includes(o.mode) ? o.mode! : cfg.mode;
  const out = { mode, inference: model(o.inference, cfg.inference), decision: model(o.decision, cfg.decision) };
  return { ...out, overridden: (["mode", "inference", "decision"] as const).filter((k) => o[k] !== undefined && out[k] === o[k]) };
}

export const refOf = (spec: string, mainModel: string, openrouterModel?: string): ModelRef =>
  spec === "main" ? { spec, route: "account", model: mainModel } : spec === "openrouter" ? { spec, route: "openrouter", model: openrouterModel ?? "openrouter" } : { spec, route: "account", model: spec };
export type RoleModels = Record<Role, ModelRef>;

// USD per million tokens: OpenAI's standard list prices, read from developers.openai.com/api/docs/pricing on REBA_PRICES_AT. Used only to
// estimate and cap a run. On the ChatGPT sign-in a call draws on the plan and is not billed at these prices.
export const REBA_PRICES_AT = "2026-12-27";
export type Price = { in: number; cached: number; out: number };
export const LIST_PRICES: Readonly<Record<string, Price>> = {
  "gpt-6-luna": { in: 0.1, cached: 0.01, out: 0.5 },
  "gpt-5.6-luna": { in: 0.2, cached: 0.02, out: 1.2 },
  "gpt-6.1-terra": { in: 1, cached: 0.05, out: 5 },
  "gpt-5.6-terra": { in: 2, cached: 0.2, out: 12 },
  "gpt-6-sol": { in: 2, cached: 0.2, out: 10 },
  "gpt-6.1-sol": { in: 2, cached: 0.1, out: 10 },
  "gpt-6.2-sol": { in: 2, cached: 0.1, out: 10 },
  "gpt-5.6-sol": { in: 5, cached: 0.5, out: 30 },
  "gpt-6.2-astra": { in: 8, cached: 0.4, out: 40 },
  "gpt-6.3-astra": { in: 8, cached: 0.4, out: 40 },
  "gpt-6-astra": { in: 10, cached: 1, out: 50 },
};
