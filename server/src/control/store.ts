import type { ExperimentResult, ExperimentSummary } from '../shared/types.js';

/** Bounded in-memory experiment history. Oldest finished experiments are evicted first; running ones never are. */
export class ExperimentStore {
  private readonly items = new Map<string, ExperimentResult>();
  constructor(private readonly max: number) {}

  add(e: ExperimentResult): void {
    this.items.set(e.id, e);
    while (this.items.size > this.max) {
      const victim = [...this.items.values()].find((x) => x.status !== 'running');
      if (!victim) break;
      this.items.delete(victim.id);
    }
  }
  get(id: string): ExperimentResult | undefined {
    return this.items.get(id);
  }
  list(): ExperimentResult[] {
    return [...this.items.values()].reverse();
  }
  get size(): number {
    return this.items.size;
  }
}

export function summarize(e: ExperimentResult): ExperimentSummary {
  let headline: string | null = null;
  const c = e.comparison;
  if (c) {
    const m = c.metrics.find((x) => x.key === 'fault.successRate');
    if (m && m.unprotected.median !== null && m.protected.median !== null) {
      headline = `Fault-phase success rate ${(m.unprotected.median * 100).toFixed(0)}% (${c.labels.unprotected}) vs ${(m.protected.median * 100).toFixed(0)}% (${c.labels.protected})`;
    }
  } else if (e.runs[0]) {
    const r = e.runs[0];
    if (r.phases.fault.successRate !== null) headline = `Fault-phase success rate ${(r.phases.fault.successRate * 100).toFixed(0)}% (${r.label})`;
  }
  return {
    id: e.id,
    scenarioId: e.scenarioId,
    scenarioTitle: e.scenarioTitle,
    mode: e.mode,
    createdAt: e.createdAt,
    finishedAt: e.finishedAt,
    status: e.status,
    runs: e.runs.length,
    headline,
  };
}
