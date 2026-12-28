// Native reasoning effort (docs/reba.md, "Native reasoning"): what ORBIT asks the provider's own reasoning mode to do on one request.
// Which values a model accepts differs by model and changes over time (OpenAI's reasoning guide, read 2026-12-27: gpt-6-luna and
// gpt-6-sol accept "none"; the astra models, gpt-6.1-sol and gpt-6.2-sol answer HTTP 400 to it), so:
//  - "none" means "as little as this model allows": a model known, or found, to refuse it is asked for "low" instead;
//  - a refused value is remembered for the process and the request is sent again without it. A refusal costs nothing and never fails a turn.

export const EFFORTS = ["none", "low", "medium", "high"] as const;
export type Effort = (typeof EFFORTS)[number];
export const isEffort = (v: unknown): v is Effort => typeof v === "string" && (EFFORTS as readonly string[]).includes(v);

const NO_NONE = /^gpt-[\d.]+-astra$|^gpt-6\.[12]-sol$/;

// Whether a failed request was refused because of the effort it named. Only asked about a request that did name one.
export const isEffortRefusal = (err: unknown): boolean => {
  const e = err as { kind?: unknown; message?: unknown } | undefined;
  if (e?.kind !== undefined && e.kind !== "failed") return false;
  return typeof e?.message === "string" && /HTTP 400|HTTP 422/.test(e.message) && /\breasoning\b|\beffort\b|unsupported value: '?(none|low|medium|high)\b/i.test(e.message);
};

// Output room for reasoning ORBIT does not see: a model that cannot turn it off spends part of the output limit on it, and a tight limit
// would then leave no room for the answer.
export const hiddenTokens = (model: string): number => (NO_NONE.test(model) ? 4_000 : 0);

export function effortMemory() {
  const refused = new Map<string, Set<string>>();
  const no = (model: string, e: Effort) => Boolean(refused.get(model)?.has(e)) || (e === "none" && NO_NONE.test(model));
  const resolve = (model: string, want: Effort | undefined): Effort | undefined => {
    if (!want) return undefined;
    if (!no(model, want)) return want;
    return want === "none" && !no(model, "low") ? "low" : undefined;
  };
  return {
    // The value to send, or undefined to leave the parameter out (the provider's default then applies).
    resolve,
    // Sends with the effort the model takes; a refused value is remembered and the request repeated without it.
    async send<T>(model: string, want: Effort | undefined, run: (e: Effort | undefined) => Promise<T>): Promise<{ value: T; effort: Effort | undefined }> {
      for (;;) {
        const e = resolve(model, want);
        try {
          return { value: await run(e), effort: e };
        } catch (err) {
          if (!e || !isEffortRefusal(err)) throw err;
          refused.set(model, (refused.get(model) ?? new Set()).add(e));
        }
      }
    },
  };
}
