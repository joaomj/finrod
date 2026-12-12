import type { Probe, Ref } from "./data.js";

export type RunEvent = {
  probe: string;
  kind: Probe["kind"];
  gold: Ref[];
  repeat: number;
  steps: { ms: number; stopReason: string; input: number; cacheRead: number; output: number; /** What OpenRouter charged. */ cost: number; /** The provider OpenRouter routed the request to. */ provider: string | undefined; /** pi-ai's price from list prices, kept to compare. */ listCost: number; /** `refs`: the rows of a memory result, as `refsOf` names them. */ calls: { name: string; args: unknown; refs?: (Ref | null)[]; error?: string }[] }[];
  error?: string;
  /** A gold message was among the history before the probe, so the model saw it without searching. */
  goldInContext?: true;
  /** The model's final answer; absent when it stopped calling tools only at MAX_STEPS, or failed. */
  reply?: string;
};
/** The tools that read Imladris. */
export const MEMORY_TOOLS: ReadonlySet<string> = new Set(["memory", "library"]);
const BOOTSTRAP = 2000;

/** Rank of the first gold ref in one ranked list, 1-based; `Infinity` when none is there. */
const rankIn = (refs: (Ref | null)[], gold: Ref[]) => {
  const at = refs.findIndex((ref) => ref !== null && gold.includes(ref));
  return at < 0 ? Infinity : at + 1;
};
/** Share of the top 5 that is gold. Strict: only the cited messages count, so it is a lower bound on relevance. */
const precision5 = (refs: (Ref | null)[], gold: Ref[]) => (refs.length ? refs.slice(0, 5).filter((ref) => ref !== null && gold.includes(ref)).length / Math.min(5, refs.length) : 0);

/** Each metric's value for one probe run; `undefined` where the metric does not apply, such as hit@5 without a search. */
function measures(event: RunEvent): Record<string, number | undefined> {
  const calls = event.steps.flatMap((step) => step.calls);
  const searches = calls.filter((call) => call.refs);
  const rank = Math.min(...searches.map((call) => rankIn(call.refs!, event.gold)));
  const reached = calls.some((call) => call.refs?.some((ref) => ref !== null && event.gold.includes(ref)));
  const rows = searches.flatMap((call) => call.refs!);
  return {
    "memory call": calls.some((call) => MEMORY_TOOLS.has(call.name)) ? 1 : 0,
    "memory call, first request": event.steps[0]?.calls.some((call) => MEMORY_TOOLS.has(call.name)) ? 1 : 0,
    "library call": calls.some((call) => call.name === "library") ? 1 : 0,
    "web call": calls.some((call) => call.name.startsWith("web_")) ? 1 : 0,
    "gold reached the model": reached ? 1 : 0,
    "searches per run": searches.length,
    "failed queries per run": calls.filter((call) => MEMORY_TOOLS.has(call.name) && call.error).length,
    // A row with no id, source_id, or passage of a gold message: if it was one, the run is scored as a miss.
    "unnamed rows | searched": rows.length ? rows.filter((ref) => ref === null).length / rows.length : undefined,
    "hit@5 | searched": searches.length ? (rank <= 5 ? 1 : 0) : undefined,
    "hit@10 | searched": searches.length ? (rank <= 10 ? 1 : 0) : undefined,
    "MRR@10 | searched": searches.length ? (rank <= 10 ? 1 / rank : 0) : undefined,
    "precision@5 strict | searched": searches.length ? searches.reduce((sum, call) => sum + precision5(call.refs!, event.gold), 0) / searches.length : undefined,
    "cost USD": event.steps.reduce((sum, step) => sum + step.cost, 0),
    "latency s": event.steps.reduce((sum, step) => sum + step.ms, 0) / 1000,
  };
}

/** A fixed-seed generator, so the same events give the same confidence intervals. */
function random(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Mean over probes with a 95% bootstrap interval that resamples probes, not runs: the repeats of one probe are not
 * independent, so resampling runs would make the interval too narrow.
 */
type Estimate = { n: number; mean?: number; low?: number; high?: number };
function estimate(perProbe: number[]): Estimate {
  const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
  if (!perProbe.length) return { n: 0 };
  const next = random(1);
  const means = Array.from({ length: BOOTSTRAP }, () => mean(Array.from(perProbe, () => perProbe[Math.floor(next() * perProbe.length)]!))).sort((a, b) => a - b);
  return { n: perProbe.length, mean: mean(perProbe), low: means[Math.floor(BOOTSTRAP * 0.025)]!, high: means[Math.floor(BOOTSTRAP * 0.975)]! };
}

/** One group's metrics: each probe's runs averaged first, then the estimate over probes. */
function group(rows: { probe: string; values: Record<string, number | undefined> }[]) {
  const names = [...new Set(rows.flatMap((row) => Object.keys(row.values)))];
  return Object.fromEntries(names.map((name) => {
    const byProbe = new Map<string, number[]>();
    for (const row of rows) {
      const value = row.values[name];
      if (value !== undefined) byProbe.set(row.probe, [...(byProbe.get(row.probe) ?? []), value]);
    }
    return [name, estimate([...byProbe.values()].map((values) => values.reduce((sum, value) => sum + value, 0) / values.length))];
  }));
}

export function summarize(config: { id: string; model: string; repeats: number; context: number | string; note: boolean; reminder: boolean; golden: { sha256: string; probes: number } }, events: RunEvent[]) {
  const kinds = ["all", "explicit", "implicit"] as const;
  const select = (kind: (typeof kinds)[number]) => events.filter((event) => !event.error && (kind === "all" || event.kind === kind));
  const metrics = {
    errors: events.filter((event) => event.error).length,
    "gold in context": events.filter((event) => event.goldInContext).length,
    ...Object.fromEntries(kinds.map((kind) => [kind, group(select(kind).map((event) => ({ probe: event.probe, values: measures(event) })))])),
  } as { errors: number; "gold in context": number } & Record<(typeof kinds)[number], Record<string, Estimate>>;

  const cell = (value: Estimate | undefined, money = false) =>
    value?.mean === undefined ? "-" : money ? `${value.mean.toFixed(5)}` : `${value.mean.toFixed(2)} [${value.low!.toFixed(2)}, ${value.high!.toFixed(2)}] n=${value.n}`;
  const names = Object.keys(metrics.all);
  const width = Math.max(...names.map((name) => name.length));
  const text = [
    `Run ${config.id}`,
    `model ${config.model}, ${config.repeats} repeats, ${config.context} history messages before each probe${config.note ? " after the compaction note" : ""}${config.reminder ? ", memory reminder beside it" : ""}, golden ${config.golden.sha256.slice(0, 12)} (${config.golden.probes} probes)`,
    "Means over probes, 95% bootstrap interval over probes. \"| searched\" counts only runs that read memory or library.",
    `Errors: ${metrics.errors}`,
    `Probe runs whose gold message was already in the history: ${metrics["gold in context"]}`,
    "",
    `${"".padEnd(width)}  ${kinds.map((kind) => kind.padEnd(28)).join("")}`,
    ...names.map((name) => `${name.padEnd(width)}  ${kinds.map((kind) => cell(metrics[kind][name], name === "cost USD").padEnd(28)).join("")}`),
    "",
  ].join("\n");
  return { metrics, text };
}
