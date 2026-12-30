import type { RelationType } from '../types.js';

export interface PprEdgeInput {
  srcId: string;
  dstId: string;
  relationType: RelationType;
  isTyped: boolean;
}

export interface PprResult {
  scores: Map<string, number>;
  /** For explainability: best incoming bridge edge that spread activation to each node */
  provenance: Map<string, { fromId: string; relationType: RelationType; weight: number }[]>;
}

const RELATION_WEIGHTS: Record<RelationType, number> = {
  contradicts: 1.35,
  supersedes: 1.3,
  superseded_by: 1.3,
  depends_on: 1.2,
  requires: 1.2,
  part_of: 1.15,
  learned_from: 1.1,
  uses: 1.05,
  related: 0.8,
};

/**
 * HippoRAG 2-inspired Personalized PageRank (PPR) over the local knowledge graph.
 * Spreads activation from lexical/vector seed nodes through typed & wikilink edges,
 * normalizing by out-degree to discover multi-hop associations while damping generic hubs.
 */
export function runPersonalizedPageRank(params: {
  seeds: Map<string, number>;
  edges: PprEdgeInput[];
  alpha?: number;
  iterations?: number;
  maxHops?: number;
}): PprResult {
  const rawAlpha = params.alpha ?? 0.35;
  const alpha = Number.isFinite(rawAlpha) ? Math.max(0.01, Math.min(1, rawAlpha)) : 0.35;
  const rawMaxHops = params.maxHops ?? 2;
  const maxHops = Number.isFinite(rawMaxHops) ? Math.max(0, Math.min(3, Math.floor(rawMaxHops))) : 2;
  const rawIterations = params.iterations ?? (maxHops === 1 ? 6 : 14);
  const iterations = Number.isFinite(rawIterations) ? Math.max(1, Math.min(50, Math.floor(rawIterations))) : 6;

  const scores = new Map<string, number>();
  const provenance = new Map<string, { fromId: string; relationType: RelationType; weight: number }[]>();

  if (maxHops === 0 || params.seeds.size === 0 || params.edges.length === 0) {
    return { scores, provenance };
  }

  // Normalize seed distribution p0
  let seedSum = 0;
  for (const v of params.seeds.values()) {
    if (Number.isFinite(v) && v > 0) seedSum += v;
  }
  if (!Number.isFinite(seedSum) || seedSum <= 0) return { scores, provenance };

  const p0 = new Map<string, number>();
  for (const [id, v] of params.seeds.entries()) {
    if (Number.isFinite(v) && v > 0) p0.set(id, v / seedSum);
  }

  // Build weighted bidirectional adjacency list (forward stronger than reverse backlink)
  type Neighbor = { to: string; weight: number; relationType: RelationType };
  const adj = new Map<string, Neighbor[]>();
  const addAdj = (from: string, to: string, weight: number, relationType: RelationType) => {
    if (from === to) return;
    let list = adj.get(from);
    if (!list) {
      list = [];
      adj.set(from, list);
    }
    list.push({ to, weight, relationType });
  };

  for (const edge of params.edges) {
    const base = RELATION_WEIGHTS[edge.relationType] ?? 0.8;
    const typedBonus = edge.isTyped ? 1.1 : 0.9;
    const forwardW = base * typedBonus;
    const backwardW = forwardW * 0.85;
    addAdj(edge.srcId, edge.dstId, forwardW, edge.relationType);
    addAdj(edge.dstId, edge.srcId, backwardW, edge.relationType);
  }

  // Restrict graph walk to reachable nodes within `maxHops` from seeds for speed & precision
  const reachable = new Set<string>(p0.keys());
  let frontier = new Set<string>(p0.keys());
  for (let hop = 0; hop < maxHops; hop++) {
    const nextFrontier = new Set<string>();
    for (const node of frontier) {
      const neighbors = adj.get(node);
      if (!neighbors) continue;
      for (const n of neighbors) {
        if (!reachable.has(n.to)) {
          reachable.add(n.to);
          nextFrontier.add(n.to);
        }
      }
    }
    frontier = nextFrontier;
    if (frontier.size === 0) break;
  }

  // Precompute out-weight sum per reachable node
  const outWeightSum = new Map<string, number>();
  for (const node of reachable) {
    const neighbors = adj.get(node);
    if (!neighbors) continue;
    let sum = 0;
    for (const n of neighbors) {
      if (reachable.has(n.to)) sum += n.weight;
    }
    outWeightSum.set(node, sum);
  }

  // Power iteration: r_{t+1} = alpha * p0 + (1 - alpha) * W^T r_t
  let rank = new Map<string, number>(p0);
  for (let iter = 0; iter < iterations; iter++) {
    const next = new Map<string, number>();
    for (const [id, val] of p0.entries()) {
      next.set(id, alpha * val);
    }

    let danglingMass = 0;
    for (const [node, rVal] of rank.entries()) {
      const totalOut = outWeightSum.get(node) ?? 0;
      if (totalOut <= 0) {
        danglingMass += rVal;
        continue;
      }
      const neighbors = adj.get(node)!;
      const share = (1 - alpha) * rVal;
      for (const n of neighbors) {
        if (!reachable.has(n.to)) continue;
        const delta = share * (n.weight / totalOut);
        next.set(n.to, (next.get(n.to) ?? 0) + delta);
      }
    }

    // Redistribute dangling mass back to seeds
    if (danglingMass > 0) {
      const bonus = (1 - alpha) * danglingMass;
      for (const [id, val] of p0.entries()) {
        next.set(id, (next.get(id) ?? 0) + bonus * val);
      }
    }

    rank = next;
  }

  // Compute explainable provenance from higher-ranked neighbors/seeds
  for (const [node, rVal] of rank.entries()) {
    if (!Number.isFinite(rVal) || rVal <= 0.0001) continue;
    scores.set(node, rVal);
  }

  for (const [src, srcRank] of rank.entries()) {
    if (!Number.isFinite(srcRank) || srcRank <= 0) continue;
    const neighbors = adj.get(src);
    const totalOut = outWeightSum.get(src) ?? 0;
    if (!neighbors || totalOut <= 0) continue;
    for (const n of neighbors) {
      if (!scores.has(n.to)) continue;
      if (p0.has(n.to) && !p0.has(src)) continue; // keep seed->target provenance crisp
      const contrib = srcRank * (n.weight / totalOut);
      if (!Number.isFinite(contrib) || contrib <= 0) continue;
      let list = provenance.get(n.to);
      if (!list) {
        list = [];
        provenance.set(n.to, list);
      }
      const existing = list.find((item) => item.fromId === src);
      if (existing) {
        if (contrib > existing.weight) {
          existing.weight = contrib;
          existing.relationType = n.relationType;
        }
      } else {
        list.push({ fromId: src, relationType: n.relationType, weight: contrib });
      }
    }
  }

  for (const list of provenance.values()) {
    list.sort((a, b) => b.weight - a.weight);
    if (list.length > 3) list.length = 3;
  }

  return { scores, provenance };
}
