import type { GraphEdgeView, GraphNodeView, GraphSnapshotView, RecallSimulationResponse } from './types.js';

export interface DomainPaletteEntry {
  dark: string;
  glowDark: string;
  light: string;
  glowLight: string;
  labelZh: string;
  labelEn: string;
}

export const DOMAIN_PALETTE: Record<string, DomainPaletteEntry> = {
  profile: {
    dark: '#FDE68A',
    glowDark: '#FDBA74',
    light: '#D97706',
    glowLight: '#F59E0B',
    labelZh: '档案',
    labelEn: 'Profile',
  },
  project: {
    dark: '#FDA4AF',
    glowDark: '#E879F9',
    light: '#E11D48',
    glowLight: '#EC4899',
    labelZh: '项目',
    labelEn: 'Project',
  },
  tech: {
    dark: '#C4B5FD',
    glowDark: '#818CF8',
    light: '#7C3AED',
    glowLight: '#6366F1',
    labelZh: '技术',
    labelEn: 'Tech',
  },
  entity: {
    dark: '#67E8F9',
    glowDark: '#A5B4FC',
    light: '#0891B2',
    glowLight: '#38BDF8',
    labelZh: '实体',
    labelEn: 'Entity',
  },
  work: {
    dark: '#FDBA74',
    glowDark: '#FDA4AF',
    light: '#EA580C',
    glowLight: '#F97316',
    labelZh: '工作',
    labelEn: 'Work',
  },
  learning: {
    dark: '#93C5FD',
    glowDark: '#C4B5FD',
    light: '#2563EB',
    glowLight: '#60A5FA',
    labelZh: '学习',
    labelEn: 'Learning',
  },
  life: {
    dark: '#6EE7B7',
    glowDark: '#67E8F9',
    light: '#059669',
    glowLight: '#14B8A6',
    labelZh: '生活',
    labelEn: 'Life',
  },
  other: {
    dark: '#CBD5E1',
    glowDark: '#A78BFA',
    light: '#64748B',
    glowLight: '#94A3B8',
    labelZh: '其他',
    labelEn: 'Other',
  },
};

export const DEFAULT_DOMAIN_ENTRY: DomainPaletteEntry = {
  dark: '#CBD5E1',
  glowDark: '#A78BFA',
  light: '#64748B',
  glowLight: '#94A3B8',
  labelZh: '其他',
  labelEn: 'Other',
};

export const TAG_DOMAIN_ENTRY: DomainPaletteEntry = {
  dark: '#A7F3D0',
  glowDark: '#67E8F9',
  light: '#0D9488',
  glowLight: '#14B8A6',
  labelZh: '标签',
  labelEn: 'Tag',
};

export function getDomainEntry(domain: string): DomainPaletteEntry {
  if (domain === 'tag') return TAG_DOMAIN_ENTRY;
  return DOMAIN_PALETTE[domain] ?? DEFAULT_DOMAIN_ENTRY;
}

/**
 * Pure client-side expander that synthesizes `#tag` nodes and `kind: 'tag'` edges
 * strictly from already-sanitized visible notes (inheriting private/archive filtering
 * with zero extra roundtrips and zero leakage of private note tags).
 */
export function buildGraphWithTags(
  snapshot: GraphSnapshotView,
  includeTags: boolean,
): { snapshot: GraphSnapshotView; tagCount: number; tagEdgeCount: number } {
  if (!includeTags) {
    return { snapshot, tagCount: 0, tagEdgeCount: 0 };
  }

  const tagMap = new Map<string, { label: string; noteIds: string[] }>();
  for (const node of snapshot.nodes) {
    if (node.isTag) continue;
    const seenOnNote = new Set<string>();
    for (const raw of node.tags ?? []) {
      const clean = String(raw ?? '').trim().replace(/^#+/, '');
      if (!clean) continue;
      const key = clean.toLowerCase();
      if (seenOnNote.has(key)) continue;
      seenOnNote.add(key);
      let entry = tagMap.get(key);
      if (!entry) {
        entry = { label: clean, noteIds: [] };
        tagMap.set(key, entry);
      }
      entry.noteIds.push(node.id);
    }
  }

  if (tagMap.size === 0) {
    return { snapshot, tagCount: 0, tagEdgeCount: 0 };
  }

  const tagNodes: GraphNodeView[] = [];
  const tagEdges: GraphEdgeView[] = [];
  for (const [key, entry] of tagMap.entries()) {
    const tagId = `tag:${key}`;
    tagNodes.push({
      id: tagId,
      relPath: `#${entry.label}`,
      title: `#${entry.label}`,
      domain: 'tag',
      type: 'tag',
      status: 'active',
      visibility: 'shared',
      pinned: false,
      summary: '',
      tags: [entry.label],
      accessCount: 0,
      hasEmbedding: false,
      degree: entry.noteIds.length,
      updated: '',
      isTag: true,
    });
    for (const noteId of entry.noteIds) {
      tagEdges.push({
        srcId: noteId,
        dstId: tagId,
        relationType: 'tag',
        isTyped: false,
        kind: 'tag',
      });
    }
  }

  return {
    snapshot: {
      nodes: [...snapshot.nodes, ...tagNodes],
      edges: [...snapshot.edges, ...tagEdges],
      stats: snapshot.stats,
    },
    tagCount: tagNodes.length,
    tagEdgeCount: tagEdges.length,
  };
}

export function getDomainColor(domain: string, isDark: boolean): string {
  const entry = getDomainEntry(domain);
  return isDark ? entry.dark : entry.light;
}

function getDomainGlowTint(domain: string, isDark: boolean): string {
  const entry = getDomainEntry(domain);
  return isDark ? entry.glowDark : entry.glowLight;
}

export interface PprTraceState {
  query: string;
  seedIds: Set<string>;
  spreadIds: Set<string>;
  scoresById: Map<string, { finalScore: number; via: string; isSeed: boolean }>;
  highlightedEdgeKeys: Set<string>;
}

export interface GalaxyGraphCallbacks {
  onSelectNode: (node: GraphNodeView | null) => void;
  onDoubleClickNode: (node: GraphNodeView) => void;
}

interface SimNode {
  data: GraphNodeView;
  x: number;
  y: number;
  vx: number;
  vy: number;
  radius: number;
  phase: number;
}

interface SimEdge {
  data: GraphEdgeView;
  src: SimNode;
  dst: SimNode;
  curveOffset: number;
  pulseOffset: number;
  pulseSpeed: number;
  edgeOrder: number;
}

interface StarDot {
  x: number;
  y: number;
  r: number;
  alpha: number;
  hue: string;
  twinkleSpeed: number;
  phase: number;
  bokeh: boolean;
}

function isDarkThemeActive(): boolean {
  const root = document.documentElement;
  if (root.dataset.theme === 'dark') return true;
  if (root.dataset.theme === 'light') return false;
  const meta = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]')?.getAttribute('content');
  if (meta === 'dark') return true;
  if (meta === 'light') return false;
  try {
    return window.matchMedia('(prefers-color-scheme: dark)').matches;
  } catch {
    return true;
  }
}

function prefersReducedMotion(): boolean {
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

function hexToRgba(hex: string, alpha: number): string {
  const clean = hex.replace('#', '');
  const full = clean.length === 3 ? clean.split('').map((c) => c + c).join('') : clean;
  const r = parseInt(full.slice(0, 2), 16) || 196;
  const g = parseInt(full.slice(2, 4), 16) || 181;
  const b = parseInt(full.slice(4, 6), 16) || 253;
  return `rgba(${r}, ${g}, ${b}, ${Math.max(0, Math.min(1, alpha))})`;
}

function createPrng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hashSeed(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967295;
}

/**
 * Draws a razor-thin tapered optical diffraction star flare (like astrophotography starlight),
 * fading smoothly to zero opacity at every needle tip.
 */
function drawStarFlare(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  rayLen: number,
  tintHex: string,
  intensity: number,
  zoom: number,
  dark: boolean,
): void {
  const lw = 0.85 / Math.max(0.75, Math.sqrt(zoom));
  const coreColor = dark ? `rgba(255, 255, 255, ${0.82 * intensity})` : hexToRgba(tintHex, 0.55 * intensity);
  const midColor = hexToRgba(tintHex, (dark ? 0.36 : 0.24) * intensity);
  const edgeColor = hexToRgba(tintHex, 0);

  const drawAxis = (dx: number, dy: number, len: number, widthScale: number) => {
    const grad = ctx.createLinearGradient(x - dx * len, y - dy * len, x + dx * len, y + dy * len);
    grad.addColorStop(0, edgeColor);
    grad.addColorStop(0.32, midColor);
    grad.addColorStop(0.5, coreColor);
    grad.addColorStop(0.68, midColor);
    grad.addColorStop(1, edgeColor);

    ctx.strokeStyle = grad;
    ctx.lineWidth = lw * widthScale;
    ctx.beginPath();
    ctx.moveTo(x - dx * len, y - dy * len);
    ctx.lineTo(x + dx * len, y + dy * len);
    ctx.stroke();
  };

  // Primary horizontal & vertical gossamer light spikes
  drawAxis(1, 0, rayLen, 1.0);
  drawAxis(0, 1, rayLen, 1.0);
  // Subtle 45-degree secondary diffraction shimmer
  const diag = rayLen * 0.44;
  drawAxis(Math.SQRT1_2, Math.SQRT1_2, diag, 0.65);
  drawAxis(Math.SQRT1_2, -Math.SQRT1_2, diag, 0.65);
}

export class GalaxyGraphEngine {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private callbacks: GalaxyGraphCallbacks;

  private nodes: SimNode[] = [];
  private nodeById = new Map<string, SimNode>();
  private edges: SimEdge[] = [];
  private adjacency = new Map<string, Set<string>>();

  private width = 800;
  private height = 560;
  private dpr = 1;

  // Camera transform (world -> screen: sx = x * zoom + panX)
  private panX = 400;
  private panY = 280;
  private zoom = 1;
  private targetPanX = 400;
  private targetPanY = 280;
  private targetZoom = 1;
  private cameraAnimating = false;

  // Physics energy & interaction
  private alpha = 0;
  private hoveredId: string | null = null;
  private selectedId: string | null = null;
  private draggedNode: SimNode | null = null;
  private isPanning = false;
  private pointerDownPos = { x: 0, y: 0 };
  private panStart = { x: 0, y: 0 };
  private pointerMoved = false;

  // Visual options & filters
  private activeDomainFilter: string | null = null;
  private searchFilter = '';
  private showMentions = true;
  private animatePulses = true;
  private pprTrace: PprTraceState | null = null;

  private stars: StarDot[] = [];
  private rafId: number | null = null;
  private destroyed = false;
  private resizeObserver: ResizeObserver | null = null;
  private themeObserver: MutationObserver | null = null;
  private startTimeMs = performance.now();

  constructor(canvas: HTMLCanvasElement, callbacks: GalaxyGraphCallbacks) {
    this.canvas = canvas;
    const context = canvas.getContext('2d');
    if (!context) {
      throw new Error('Canvas 2D context unavailable');
    }
    this.ctx = context;
    this.callbacks = callbacks;

    this.generateStarfield();
    this.resize();
    this.bindInputEvents();

    this.resizeObserver = new ResizeObserver(() => {
      this.resize();
    });
    if (canvas.parentElement) {
      this.resizeObserver.observe(canvas.parentElement);
    }

    this.themeObserver = new MutationObserver(() => {
      this.ensureLoop();
    });
    this.themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme', 'style'],
    });
    const meta = document.querySelector('meta[name="color-scheme"]');
    if (meta) {
      this.themeObserver.observe(meta, { attributes: true, attributeFilter: ['content'] });
    }

    this.ensureLoop();
  }

  private generateStarfield(): void {
    const hues = ['#FFFFFF', '#F5F3FF', '#DDD6FE', '#C4B5FD', '#A5F3FC', '#FBCFE8', '#FEF3C7'];
    const rng = createPrng(0x50b51d1a);
    this.stars = [];
    // 220 crisp twinkling micro-stars
    for (let i = 0; i < 220; i++) {
      this.stars.push({
        x: rng(),
        y: rng(),
        r: 0.38 + Math.pow(rng(), 2.4) * 1.15,
        alpha: 0.1 + rng() * 0.48,
        hue: hues[Math.floor(rng() * hues.length)] ?? '#DDD6FE',
        twinkleSpeed: 0.7 + rng() * 1.9,
        phase: rng() * Math.PI * 2,
        bokeh: false,
      });
    }
    // 18 dreamy soft bokeh stardust motes floating in the deep background
    for (let i = 0; i < 18; i++) {
      this.stars.push({
        x: rng(),
        y: rng(),
        r: 3.5 + rng() * 8.5,
        alpha: 0.035 + rng() * 0.055,
        hue: hues[2 + Math.floor(rng() * (hues.length - 2))] ?? '#C4B5FD',
        twinkleSpeed: 0.35 + rng() * 0.65,
        phase: rng() * Math.PI * 2,
        bokeh: true,
      });
    }
  }

  private resize(): void {
    const parent = this.canvas.parentElement;
    const rect = parent ? parent.getBoundingClientRect() : this.canvas.getBoundingClientRect();
    const w = Math.max(280, Math.round(rect.width));
    const h = Math.max(360, Math.round(rect.height));
    const prevW = this.width;
    const prevH = this.height;
    this.width = w;
    this.height = h;
    this.dpr = Math.min(2, window.devicePixelRatio || 1);

    this.canvas.width = Math.round(w * this.dpr);
    this.canvas.height = Math.round(h * this.dpr);
    this.canvas.style.width = `${w}px`;
    this.canvas.style.height = `${h}px`;

    if (prevW > 0 && prevH > 0) {
      this.panX += (w - prevW) / 2;
      this.panY += (h - prevH) / 2;
      this.targetPanX = this.panX;
      this.targetPanY = this.panY;
    }
    this.ensureLoop();
  }

  setData(snapshot: GraphSnapshotView, preserveSelection = true): void {
    const prevPositions = new Map<string, { x: number; y: number }>();
    for (const n of this.nodes) {
      prevPositions.set(n.data.id, { x: n.x, y: n.y });
    }

    const domainOrder = Object.keys(DOMAIN_PALETTE);
    const noteCount = Math.max(1, snapshot.nodes.filter((n) => !n.isTag).length);

    // Precompute tag -> noteIds so newly revealed #tag sparks spawn smoothly near their parent notes
    const tagParents = new Map<string, string[]>();
    for (const e of snapshot.edges) {
      if (e.kind === 'tag') {
        let list = tagParents.get(e.dstId);
        if (!list) {
          list = [];
          tagParents.set(e.dstId, list);
        }
        list.push(e.srcId);
      }
    }

    // Pass 1: place note nodes first
    const placedNotes = new Map<string, { x: number; y: number }>();
    const simNodes: SimNode[] = [];
    for (const node of snapshot.nodes) {
      if (node.isTag) continue;
      const prev = prevPositions.get(node.id);
      const domIdx = Math.max(0, domainOrder.indexOf(node.domain));
      const sectorAngle = (domIdx / domainOrder.length) * Math.PI * 2 - Math.PI / 2;
      const jitterAngle = (hashSeed(node.id + ':a') - 0.5) * 1.05;
      const ringRadius = node.degree >= 4
        ? 52 + hashSeed(node.id + ':r') * 78
        : node.degree === 0
          ? 268 + hashSeed(node.id + ':r') * 112
          : 130 + hashSeed(node.id + ':r') * 150;
      const spiralScale = Math.max(0.92, Math.min(1.65, Math.sqrt(noteCount / 15)));
      const x = prev ? prev.x : Math.cos(sectorAngle + jitterAngle) * ringRadius * spiralScale;
      const y = prev ? prev.y : Math.sin(sectorAngle + jitterAngle) * ringRadius * spiralScale;
      placedNotes.set(node.id, { x, y });

      // Delicate star core sizes (3.6px leaf -> ~8.8px hub); atmospheric light halo provides ethereal presence
      const degWeight = Math.min(3.8, Math.sqrt(node.degree) * 1.28);
      const accessWeight = Math.min(1.4, Math.log1p(node.accessCount) * 0.48);
      const pinBonus = node.pinned ? 0.8 : 0;
      const radius = Math.round((3.6 + degWeight + accessWeight + pinBonus) * 10) / 10;

      simNodes.push({
        data: node,
        x,
        y,
        vx: 0,
        vy: 0,
        radius,
        phase: hashSeed(node.id + ':p') * Math.PI * 2,
      });
    }

    // Pass 2: place virtual #tag diamond sparks gently around the centroid of their linked notes
    for (const node of snapshot.nodes) {
      if (!node.isTag) continue;
      const prev = prevPositions.get(node.id);
      let x = prev?.x ?? 0;
      let y = prev?.y ?? 0;
      if (!prev) {
        const parents = tagParents.get(node.id) ?? [];
        let sumX = 0;
        let sumY = 0;
        let cnt = 0;
        for (const pid of parents) {
          const p = placedNotes.get(pid);
          if (p) {
            sumX += p.x;
            sumY += p.y;
            cnt++;
          }
        }
        const ang = hashSeed(node.id + ':ta') * Math.PI * 2;
        const dist = cnt > 1 ? 26 + hashSeed(node.id + ':tr') * 28 : 54 + hashSeed(node.id + ':tr') * 38;
        x = (cnt > 0 ? sumX / cnt : 0) + Math.cos(ang) * dist;
        y = (cnt > 0 ? sumY / cnt : 0) + Math.sin(ang) * dist;
      }
      const radius = Math.round((2.7 + Math.min(2.0, Math.sqrt(node.degree) * 0.8)) * 10) / 10;
      simNodes.push({
        data: node,
        x,
        y,
        vx: 0,
        vy: 0,
        radius,
        phase: hashSeed(node.id + ':p') * Math.PI * 2,
      });
    }

    this.nodes = simNodes;

    this.nodeById.clear();
    this.adjacency.clear();
    for (const n of this.nodes) {
      this.nodeById.set(n.data.id, n);
      this.adjacency.set(n.data.id, new Set());
    }

    const pairCounts = new Map<string, number>();
    const pairSeen = new Map<string, number>();
    for (const e of snapshot.edges) {
      const key = e.srcId < e.dstId ? `${e.srcId}|${e.dstId}` : `${e.dstId}|${e.srcId}`;
      pairCounts.set(key, (pairCounts.get(key) ?? 0) + 1);
    }

    this.edges = [];
    let orderIdx = 0;
    for (const e of snapshot.edges) {
      const src = this.nodeById.get(e.srcId);
      const dst = this.nodeById.get(e.dstId);
      if (!src || !dst) continue;
      this.adjacency.get(e.srcId)?.add(e.dstId);
      this.adjacency.get(e.dstId)?.add(e.srcId);

      const key = e.srcId < e.dstId ? `${e.srcId}|${e.dstId}` : `${e.dstId}|${e.srcId}`;
      const count = pairCounts.get(key) ?? 1;
      const seq = pairSeen.get(key) ?? 0;
      pairSeen.set(key, seq + 1);

      const baseBend = count > 1 ? (seq - (count - 1) / 2) * 26 : 15 * (e.srcId < e.dstId ? 1 : -1);
      this.edges.push({
        data: e,
        src,
        dst,
        curveOffset: baseBend,
        pulseOffset: hashSeed(`${e.srcId}->${e.dstId}:${e.relationType}`),
        pulseSpeed: 0.12 + hashSeed(`${e.dstId}:${e.srcId}`) * 0.11,
        edgeOrder: orderIdx++,
      });
    }

    if (!preserveSelection || (this.selectedId && !this.nodeById.has(this.selectedId))) {
      this.selectedId = null;
      this.callbacks.onSelectNode(null);
    }

    this.alpha = 1.0;
    const warmupSteps = prevPositions.size === 0 ? 115 : 35;
    for (let i = 0; i < warmupSteps; i++) {
      this.stepPhysics();
    }
    this.alpha = 0.25;
    this.fitToView(false);
    this.ensureLoop();
  }

  setOptions(opts: {
    domainFilter?: string | null;
    searchFilter?: string;
    showMentions?: boolean;
    animatePulses?: boolean;
  }): void {
    if (opts.domainFilter !== undefined) this.activeDomainFilter = opts.domainFilter;
    if (opts.searchFilter !== undefined) this.searchFilter = opts.searchFilter.trim().toLowerCase();
    if (opts.showMentions !== undefined) this.showMentions = opts.showMentions;
    if (opts.animatePulses !== undefined) this.animatePulses = opts.animatePulses;
    this.ensureLoop();
  }

  setPprTrace(res: RecallSimulationResponse | null): void {
    if (!res || res.recall.hits.length === 0) {
      this.pprTrace = null;
      this.ensureLoop();
      return;
    }

    const seedIds = new Set<string>();
    const spreadIds = new Set<string>();
    const scoresById = new Map<string, { finalScore: number; via: string; isSeed: boolean }>();
    const highlightedEdgeKeys = new Set<string>();

    const byRelPath = new Map<string, string>();
    const byTitle = new Map<string, string>();
    for (const n of this.nodes) {
      byRelPath.set(n.data.relPath, n.data.id);
      byTitle.set(n.data.title.toLowerCase(), n.data.id);
    }

    for (const hit of res.recall.hits) {
      const nodeId = byRelPath.get(hit.relPath) ?? byTitle.get(hit.title.toLowerCase());
      if (!nodeId) continue;
      const isSeed =
        hit.score.bm25Rank !== undefined ||
        hit.score.trigramRank !== undefined ||
        hit.score.vectorScore !== undefined ||
        !(hit.connectedVia && hit.connectedVia.length > 0);
      if (isSeed) seedIds.add(nodeId);
      else spreadIds.add(nodeId);

      const viaParts: string[] = [];
      if (hit.score.bm25Rank !== undefined) viaParts.push(`BM25 #${hit.score.bm25Rank}`);
      if (hit.score.vectorScore !== undefined) viaParts.push(`Vec ${hit.score.vectorScore}`);
      if (hit.score.pprScore !== undefined) viaParts.push(`PPR ${hit.score.pprScore}`);
      scoresById.set(nodeId, {
        finalScore: hit.score.finalScore,
        via: viaParts.join(' · ') || hit.matchedVia.join('+'),
        isSeed,
      });

      if (hit.connectedVia) {
        for (const edge of hit.connectedVia) {
          const fromId = byTitle.get(edge.fromTitle.toLowerCase());
          if (fromId) {
            highlightedEdgeKeys.add(`${fromId}|${nodeId}`);
            highlightedEdgeKeys.add(`${nodeId}|${fromId}`);
          }
        }
      }
    }

    const allActivated = new Set([...seedIds, ...spreadIds]);
    for (const e of this.edges) {
      if (e.data.kind === 'explicit' && allActivated.has(e.data.srcId) && allActivated.has(e.data.dstId)) {
        highlightedEdgeKeys.add(`${e.data.srcId}|${e.data.dstId}`);
        highlightedEdgeKeys.add(`${e.data.dstId}|${e.data.srcId}`);
      }
    }

    this.pprTrace = {
      query: res.recall.query,
      seedIds,
      spreadIds,
      scoresById,
      highlightedEdgeKeys,
    };

    if (allActivated.size > 0) {
      const topId = [...seedIds][0] ?? [...spreadIds][0];
      if (topId) {
        const topNode = this.nodeById.get(topId);
        if (topNode) {
          this.selectedId = topId;
          this.callbacks.onSelectNode(topNode.data);
        }
      }
      this.fitNodes([...allActivated], true, this.width >= 760 ? 330 : 0);
    }
    this.ensureLoop();
  }

  getPprScoreFor(nodeId: string): { finalScore: number; via: string; isSeed: boolean } | null {
    return this.pprTrace?.scoresById.get(nodeId) ?? null;
  }

  getSelectedNodeId(): string | null {
    return this.selectedId;
  }

  selectAndFocusNode(nodeId: string): void {
    const node = this.nodeById.get(nodeId);
    if (!node) return;
    this.selectedId = nodeId;
    this.callbacks.onSelectNode(node.data);
    this.targetZoom = Math.max(this.zoom, 1.18);
    this.targetPanX = this.width * 0.42 - node.x * this.targetZoom;
    this.targetPanY = this.height * 0.5 - node.y * this.targetZoom;
    this.cameraAnimating = true;
    this.ensureLoop();
  }

  clearSelection(): void {
    this.selectedId = null;
    this.callbacks.onSelectNode(null);
    this.ensureLoop();
  }

  reheatLayout(): void {
    for (const n of this.nodes) {
      n.vx += (hashSeed(n.data.id + Math.random()) - 0.5) * 6;
      n.vy += (hashSeed(n.data.title + Math.random()) - 0.5) * 6;
    }
    this.alpha = 0.9;
    this.ensureLoop();
  }

  zoomBy(factor: number): void {
    const next = Math.max(0.35, Math.min(3.2, this.targetZoom * factor));
    const cx = this.width / 2;
    const cy = this.height / 2;
    const worldX = (cx - this.targetPanX) / this.targetZoom;
    const worldY = (cy - this.targetPanY) / this.targetZoom;
    this.targetZoom = next;
    this.targetPanX = cx - worldX * next;
    this.targetPanY = cy - worldY * next;
    this.cameraAnimating = true;
    this.ensureLoop();
  }

  fitToView(animate = true): void {
    this.fitNodes(
      this.nodes.map((n) => n.data.id),
      animate,
      this.selectedId && this.width >= 760 ? 330 : 0,
    );
  }

  private fitNodes(ids: string[], animate: boolean, rightReservePx = 0): void {
    const targets = ids.map((id) => this.nodeById.get(id)).filter((n): n is SimNode => Boolean(n));
    const usableW = Math.max(260, this.width - rightReservePx);
    const centerX = usableW / 2;
    if (targets.length === 0) {
      this.targetZoom = 1;
      this.targetPanX = centerX;
      this.targetPanY = this.height / 2;
    } else {
      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      for (const n of targets) {
        minX = Math.min(minX, n.x - n.radius - 46);
        maxX = Math.max(maxX, n.x + n.radius + 46);
        minY = Math.min(minY, n.y - n.radius - 58);
        maxY = Math.max(maxY, n.y + n.radius + 46);
      }
      const spanX = Math.max(220, maxX - minX);
      const spanY = Math.max(180, maxY - minY);
      const pad = 34;
      const scaleX = (usableW - pad * 2) / spanX;
      const scaleY = (this.height - pad * 2) / spanY;
      const nextZoom = Math.max(0.45, Math.min(1.52, Math.min(scaleX, scaleY)));
      const midX = (minX + maxX) / 2;
      const midY = (minY + maxY) / 2;
      this.targetZoom = nextZoom;
      this.targetPanX = centerX - midX * nextZoom;
      this.targetPanY = this.height / 2 - midY * nextZoom;
    }

    if (!animate) {
      this.zoom = this.targetZoom;
      this.panX = this.targetPanX;
      this.panY = this.targetPanY;
      this.cameraAnimating = false;
    } else {
      this.cameraAnimating = true;
    }
    this.ensureLoop();
  }

  destroy(): void {
    this.destroyed = true;
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.resizeObserver?.disconnect();
    this.themeObserver?.disconnect();
  }

  private screenToWorld(sx: number, sy: number): { x: number; y: number } {
    return {
      x: (sx - this.panX) / this.zoom,
      y: (sy - this.panY) / this.zoom,
    };
  }

  private hitTestNode(sx: number, sy: number): SimNode | null {
    const { x, y } = this.screenToWorld(sx, sy);
    for (let i = this.nodes.length - 1; i >= 0; i--) {
      const n = this.nodes[i];
      if (!n) continue;
      // Generous luminous hit area so delicate starlight cores remain effortless to click/drag
      const hitR = n.radius + 9.5 / Math.max(0.6, this.zoom);
      const dx = x - n.x;
      const dy = y - n.y;
      if (dx * dx + dy * dy <= hitR * hitR) {
        return n;
      }
    }
    return null;
  }

  private bindInputEvents(): void {
    const getLocalPos = (e: PointerEvent | WheelEvent | MouseEvent) => {
      const rect = this.canvas.getBoundingClientRect();
      return { x: e.clientX - rect.left, y: e.clientY - rect.top };
    };

    this.canvas.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      const pos = getLocalPos(e);
      this.pointerDownPos = pos;
      this.pointerMoved = false;
      this.cameraAnimating = false;
      const hit = this.hitTestNode(pos.x, pos.y);
      if (hit) {
        this.draggedNode = hit;
        this.canvas.setPointerCapture(e.pointerId);
        this.alpha = Math.max(this.alpha, 0.35);
      } else {
        this.isPanning = true;
        this.panStart = { x: pos.x - this.panX, y: pos.y - this.panY };
        this.canvas.setPointerCapture(e.pointerId);
      }
      this.canvas.style.cursor = 'grabbing';
      this.ensureLoop();
    });

    this.canvas.addEventListener('pointermove', (e) => {
      const pos = getLocalPos(e);
      if (Math.hypot(pos.x - this.pointerDownPos.x, pos.y - this.pointerDownPos.y) > 4) {
        this.pointerMoved = true;
      }

      if (this.draggedNode) {
        const w = this.screenToWorld(pos.x, pos.y);
        this.draggedNode.x = w.x;
        this.draggedNode.y = w.y;
        this.draggedNode.vx = 0;
        this.draggedNode.vy = 0;
        this.alpha = Math.max(this.alpha, 0.25);
        this.ensureLoop();
        return;
      }

      if (this.isPanning) {
        this.panX = pos.x - this.panStart.x;
        this.panY = pos.y - this.panStart.y;
        this.targetPanX = this.panX;
        this.targetPanY = this.panY;
        this.ensureLoop();
        return;
      }

      const hit = this.hitTestNode(pos.x, pos.y);
      const nextHover = hit ? hit.data.id : null;
      if (nextHover !== this.hoveredId) {
        this.hoveredId = nextHover;
        this.canvas.style.cursor = nextHover ? 'pointer' : 'grab';
        this.ensureLoop();
      }
    });

    const releasePointer = (e: PointerEvent) => {
      const pos = getLocalPos(e);
      const wasDragging = Boolean(this.draggedNode);
      const clickedNode = this.draggedNode;
      this.draggedNode = null;
      this.isPanning = false;

      if (!this.pointerMoved) {
        if (wasDragging && clickedNode) {
          this.selectedId = clickedNode.data.id;
          this.callbacks.onSelectNode(clickedNode.data);
        } else {
          const hit = this.hitTestNode(pos.x, pos.y);
          if (hit) {
            this.selectedId = hit.data.id;
            this.callbacks.onSelectNode(hit.data);
          } else if (this.selectedId) {
            this.selectedId = null;
            this.callbacks.onSelectNode(null);
          }
        }
      }

      const over = this.hitTestNode(pos.x, pos.y);
      this.canvas.style.cursor = over ? 'pointer' : 'grab';
      this.ensureLoop();
    };

    this.canvas.addEventListener('pointerup', releasePointer);
    this.canvas.addEventListener('pointercancel', releasePointer);
    this.canvas.addEventListener('pointerleave', () => {
      if (!this.draggedNode && !this.isPanning) {
        this.hoveredId = null;
        this.canvas.style.cursor = 'grab';
        this.ensureLoop();
      }
    });

    this.canvas.addEventListener('dblclick', (e) => {
      const pos = getLocalPos(e);
      const hit = this.hitTestNode(pos.x, pos.y);
      if (hit) {
        this.callbacks.onDoubleClickNode(hit.data);
      } else {
        this.fitToView(true);
      }
    });

    this.canvas.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        const pos = getLocalPos(e);
        const factor = e.deltaY < 0 ? 1.12 : 0.89;
        const nextZoom = Math.max(0.32, Math.min(3.2, this.zoom * factor));
        const wx = (pos.x - this.panX) / this.zoom;
        const wy = (pos.y - this.panY) / this.zoom;
        this.zoom = nextZoom;
        this.panX = pos.x - wx * nextZoom;
        this.panY = pos.y - wy * nextZoom;
        this.targetZoom = this.zoom;
        this.targetPanX = this.panX;
        this.targetPanY = this.panY;
        this.cameraAnimating = false;
        this.ensureLoop();
      },
      { passive: false },
    );
  }

  private stepPhysics(): void {
    const n = this.nodes.length;
    if (n === 0 || this.alpha < 0.004) return;

    const repulsion = 12200;
    const springBase = 166;
    const gravity = 0.017;
    const damping = 0.82;

    for (let i = 0; i < n; i++) {
      const a = this.nodes[i];
      if (!a) continue;
      for (let j = i + 1; j < n; j++) {
        const b = this.nodes[j];
        if (!b) continue;
        let dx = b.x - a.x;
        let dy = b.y - a.y;
        let distSq = dx * dx + dy * dy;
        if (distSq < 1) {
          dx = (hashSeed(a.data.id + b.data.id) - 0.5) * 2;
          dy = (hashSeed(b.data.id + a.data.id) - 0.5) * 2;
          distSq = dx * dx + dy * dy + 1;
        }
        const dist = Math.sqrt(distSq);
        const aTag = Boolean(a.data.isTag);
        const bTag = Boolean(b.data.isTag);
        const repScale = aTag && bTag ? 0.22 : aTag || bTag ? 0.48 : 1.0;
        const padDist = aTag && bTag ? 28 : aTag || bTag ? 44 : 76;
        const minDist = a.radius + b.radius + padDist;
        let force = ((repulsion * repScale) / distSq) * this.alpha;
        if (dist < minDist) {
          force += (minDist - dist) * (aTag || bTag ? 0.22 : 0.28) * this.alpha;
        }
        if (!aTag && !bTag && a.data.domain === b.data.domain && dist > 210) {
          force -= 0.0055 * this.alpha;
        }
        const fx = (dx / dist) * force;
        const fy = (dy / dist) * force;
        a.vx -= fx;
        a.vy -= fy;
        b.vx += fx;
        b.vy += fy;
      }
    }

    for (const edge of this.edges) {
      if (edge.data.kind === 'mention' && !this.showMentions) continue;
      const dx = edge.dst.x - edge.src.x;
      const dy = edge.dst.y - edge.src.y;
      const dist = Math.sqrt(dx * dx + dy * dy) || 1;
      const isTagEdge = edge.data.kind === 'tag';
      const targetLen = isTagEdge
        ? edge.dst.data.degree >= 2
          ? springBase * 0.68
          : springBase * 0.46
        : edge.data.kind === 'explicit'
          ? springBase + (edge.src.radius + edge.dst.radius) * 1.5
          : springBase * 1.48;
      const strength = isTagEdge
        ? edge.dst.data.degree >= 2
          ? 0.036
          : 0.024
        : edge.data.kind === 'explicit'
          ? 0.054
          : 0.012;
      const delta = (dist - targetLen) * strength * this.alpha;
      const fx = (dx / dist) * delta;
      const fy = (dy / dist) * delta;
      edge.src.vx += fx;
      edge.src.vy += fy;
      edge.dst.vx -= fx;
      edge.dst.vy -= fy;
    }

    for (const node of this.nodes) {
      if (node === this.draggedNode) continue;
      const pull = node.data.isTag
        ? gravity * 0.42
        : node.data.degree === 0
          ? gravity * 0.65
          : gravity;
      node.vx -= node.x * pull * this.alpha;
      node.vy -= node.y * pull * this.alpha;

      node.vx *= damping;
      node.vy *= damping;

      const maxSpeed = 16;
      const speed = Math.hypot(node.vx, node.vy);
      if (speed > maxSpeed) {
        node.vx = (node.vx / speed) * maxSpeed;
        node.vy = (node.vy / speed) * maxSpeed;
      }

      node.x += node.vx;
      node.y += node.vy;
    }

    this.alpha *= 0.985;
  }

  private stepCamera(): void {
    if (!this.cameraAnimating) return;
    const ease = 0.16;
    this.zoom += (this.targetZoom - this.zoom) * ease;
    this.panX += (this.targetPanX - this.panX) * ease;
    this.panY += (this.targetPanY - this.panY) * ease;

    if (
      Math.abs(this.targetZoom - this.zoom) < 0.0015 &&
      Math.abs(this.targetPanX - this.panX) < 0.4 &&
      Math.abs(this.targetPanY - this.panY) < 0.4
    ) {
      this.zoom = this.targetZoom;
      this.panX = this.targetPanX;
      this.panY = this.targetPanY;
      this.cameraAnimating = false;
    }
  }

  private ensureLoop(): void {
    if (this.destroyed || this.rafId !== null) return;
    this.rafId = requestAnimationFrame(this.tick);
  }

  private tick = (nowMs: number): void => {
    this.rafId = null;
    if (this.destroyed) return;

    this.stepPhysics();
    this.stepCamera();
    this.draw(nowMs);

    const reduced = prefersReducedMotion();
    const needsContinuousAnim =
      !reduced &&
      (this.animatePulses || Boolean(this.pprTrace) || Boolean(this.selectedId));

    if (this.alpha >= 0.004 || this.cameraAnimating || this.draggedNode || needsContinuousAnim) {
      this.rafId = requestAnimationFrame(this.tick);
    }
  };

  private isNodeMatchingSearch(node: GraphNodeView): boolean {
    if (!this.searchFilter) return true;
    const q = this.searchFilter;
    const qTag = q.startsWith('#') ? q.slice(1) : q;
    return (
      node.title.toLowerCase().includes(q) ||
      node.relPath.toLowerCase().includes(q) ||
      node.domain.toLowerCase().includes(q) ||
      node.summary.toLowerCase().includes(q) ||
      (qTag.length > 0 && node.tags.some((t) => t.toLowerCase().includes(qTag)))
    );
  }

  private draw(nowMs: number): void {
    const ctx = this.ctx;
    const w = this.width;
    const h = this.height;
    const dark = isDarkThemeActive();
    const reduced = prefersReducedMotion();
    const tSec = (nowMs - this.startTimeMs) / 1000;

    ctx.save();
    ctx.scale(this.dpr, this.dpr);

    // 1. Ethereal Atmosphere Backdrop: Dreamy Obsidian Aurora (dark) vs Morning Watercolor Opal (light)
    if (dark) {
      const bgGrad = ctx.createLinearGradient(0, 0, w, h);
      bgGrad.addColorStop(0, '#06040d');
      bgGrad.addColorStop(0.5, '#090616');
      bgGrad.addColorStop(1, '#05040b');
      ctx.fillStyle = bgGrad;
      ctx.fillRect(0, 0, w, h);

      // Gently drifting multi-hue aurora nebula veils (additive optical glow)
      const driftX = reduced ? 0 : Math.sin(tSec * 0.14) * 26;
      const driftY = reduced ? 0 : Math.cos(tSec * 0.11) * 18;

      ctx.save();
      ctx.globalCompositeOperation = 'lighter';

      const neb1 = ctx.createRadialGradient(
        w * 0.25 + driftX,
        h * 0.24 + driftY,
        8,
        w * 0.25 + driftX,
        h * 0.24 + driftY,
        Math.max(w, h) * 0.64,
      );
      neb1.addColorStop(0, 'rgba(139, 92, 246, 0.14)');
      neb1.addColorStop(0.45, 'rgba(168, 85, 247, 0.055)');
      neb1.addColorStop(1, 'rgba(7, 6, 13, 0)');
      ctx.fillStyle = neb1;
      ctx.fillRect(0, 0, w, h);

      const neb2 = ctx.createRadialGradient(
        w * 0.78 - driftX * 0.8,
        h * 0.72 - driftY * 0.6,
        8,
        w * 0.78 - driftX * 0.8,
        h * 0.72 - driftY * 0.6,
        Math.max(w, h) * 0.56,
      );
      neb2.addColorStop(0, 'rgba(56, 189, 248, 0.095)');
      neb2.addColorStop(0.5, 'rgba(129, 140, 248, 0.035)');
      neb2.addColorStop(1, 'rgba(7, 6, 13, 0)');
      ctx.fillStyle = neb2;
      ctx.fillRect(0, 0, w, h);

      const neb3 = ctx.createRadialGradient(
        w * 0.56 + driftY,
        h * 0.18 - driftX * 0.5,
        8,
        w * 0.56 + driftY,
        h * 0.18 - driftX * 0.5,
        Math.max(w, h) * 0.44,
      );
      neb3.addColorStop(0, 'rgba(244, 114, 182, 0.07)');
      neb3.addColorStop(0.5, 'rgba(196, 181, 253, 0.025)');
      neb3.addColorStop(1, 'rgba(7, 6, 13, 0)');
      ctx.fillStyle = neb3;
      ctx.fillRect(0, 0, w, h);

      // Twinkling multi-depth starfield & soft dreamy bokeh motes
      for (const s of this.stars) {
        const parallax = s.bokeh ? 0.1 : 0.055;
        const px = ((s.x * w + (this.panX - w / 2) * parallax) % w + w) % w;
        const py = ((s.y * h + (this.panY - h / 2) * parallax) % h + h) % h;
        const twinkle = reduced ? 1 : 0.62 + 0.38 * Math.sin(tSec * s.twinkleSpeed + s.phase);
        const a = s.alpha * twinkle;

        if (s.bokeh) {
          const bk = ctx.createRadialGradient(px, py, 0, px, py, s.r);
          bk.addColorStop(0, hexToRgba(s.hue, a * 1.4));
          bk.addColorStop(0.55, hexToRgba(s.hue, a * 0.45));
          bk.addColorStop(1, hexToRgba(s.hue, 0));
          ctx.fillStyle = bk;
          ctx.beginPath();
          ctx.arc(px, py, s.r, 0, Math.PI * 2);
          ctx.fill();
        } else {
          ctx.fillStyle = hexToRgba(s.hue, a);
          ctx.beginPath();
          ctx.arc(px, py, s.r, 0, Math.PI * 2);
          ctx.fill();
        }
      }
      ctx.restore();
    } else {
      // Morning Watercolor Opal Sky
      const bgGrad = ctx.createLinearGradient(0, 0, w, h);
      bgGrad.addColorStop(0, '#fbfaff');
      bgGrad.addColorStop(0.52, '#f8f6fe');
      bgGrad.addColorStop(1, '#f4f7fe');
      ctx.fillStyle = bgGrad;
      ctx.fillRect(0, 0, w, h);

      const wash1 = ctx.createRadialGradient(w * 0.24, h * 0.22, 10, w * 0.24, h * 0.22, Math.max(w, h) * 0.58);
      wash1.addColorStop(0, 'rgba(167, 139, 250, 0.12)');
      wash1.addColorStop(0.55, 'rgba(196, 181, 253, 0.04)');
      wash1.addColorStop(1, 'rgba(250, 249, 254, 0)');
      ctx.fillStyle = wash1;
      ctx.fillRect(0, 0, w, h);

      const wash2 = ctx.createRadialGradient(w * 0.8, h * 0.78, 10, w * 0.8, h * 0.78, Math.max(w, h) * 0.52);
      wash2.addColorStop(0, 'rgba(56, 189, 248, 0.085)');
      wash2.addColorStop(1, 'rgba(250, 249, 254, 0)');
      ctx.fillStyle = wash2;
      ctx.fillRect(0, 0, w, h);

      const wash3 = ctx.createRadialGradient(w * 0.72, h * 0.2, 10, w * 0.72, h * 0.2, Math.max(w, h) * 0.42);
      wash3.addColorStop(0, 'rgba(251, 113, 133, 0.065)');
      wash3.addColorStop(1, 'rgba(250, 249, 254, 0)');
      ctx.fillStyle = wash3;
      ctx.fillRect(0, 0, w, h);

      // Soft celestial stardust speckles (replaces stiff engineering grid)
      for (const s of this.stars) {
        if (s.bokeh) continue;
        const px = ((s.x * w + (this.panX - w / 2) * 0.05) % w + w) % w;
        const py = ((s.y * h + (this.panY - h / 2) * 0.05) % h + h) % h;
        ctx.fillStyle = `rgba(109, 40, 217, ${s.alpha * 0.22})`;
        ctx.beginPath();
        ctx.arc(px, py, s.r * 0.9, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    // 2. World-space transform + whisper-thin celestial ecliptic arcs (no radar crosshairs)
    ctx.save();
    ctx.translate(this.panX, this.panY);
    ctx.scale(this.zoom, this.zoom);

    ctx.save();
    ctx.setLineDash([2 / this.zoom, 9 / this.zoom]);
    ctx.strokeStyle = dark ? 'rgba(196, 181, 253, 0.065)' : 'rgba(109, 40, 217, 0.065)';
    ctx.lineWidth = 0.85 / this.zoom;
    for (const r of [145, 295]) {
      ctx.beginPath();
      ctx.arc(0, 0, r, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.restore();

    const focusId = this.hoveredId ?? this.selectedId;
    const focusNeighbors = focusId ? this.adjacency.get(focusId) ?? new Set<string>() : null;
    const hasFilter = Boolean(this.activeDomainFilter || this.searchFilter);
    const trace = this.pprTrace;

    const getNodeEmphasis = (node: SimNode): number => {
      const id = node.data.id;
      if (this.activeDomainFilter) {
        if (node.data.isTag) {
          const adj = this.adjacency.get(id);
          let touchesFiltered = false;
          if (adj) {
            for (const nid of adj) {
              if (this.nodeById.get(nid)?.data.domain === this.activeDomainFilter) {
                touchesFiltered = true;
                break;
              }
            }
          }
          if (!touchesFiltered) return 0.1;
          return 0.72;
        }
        if (node.data.domain !== this.activeDomainFilter) return 0.13;
      }
      if (this.searchFilter && !this.isNodeMatchingSearch(node.data)) return 0.13;
      if (trace) {
        if (trace.seedIds.has(id)) return 1.0;
        if (trace.spreadIds.has(id)) return 0.96;
        if (focusId && (id === focusId || focusNeighbors?.has(id))) return node.data.isTag ? 0.52 : 0.68;
        return node.data.isTag ? 0.12 : 0.18;
      }
      if (focusId) {
        if (id === focusId) return 1.0;
        if (focusNeighbors?.has(id)) return node.data.isTag ? 0.88 : 0.94;
        return node.data.isTag ? 0.13 : 0.18;
      }
      return 1.0;
    };

    // Track focused edges count so dense hubs avoid overlapping relation captions
    const focusEdgeCount = focusId ? (focusNeighbors?.size ?? 0) : 0;

    // 3. Draw luminous silk-thread gradient edges + shooting-star comet tails
    for (const edge of this.edges) {
      if (edge.data.kind === 'mention' && !this.showMentions) continue;
      const { src, dst } = edge;
      const eKey = `${edge.data.srcId}|${edge.data.dstId}`;
      const isPprEdge = Boolean(trace?.highlightedEdgeKeys.has(eKey));
      const isHoverEdge =
        Boolean(this.hoveredId) &&
        (edge.data.srcId === this.hoveredId || edge.data.dstId === this.hoveredId);
      const isFocusEdge =
        Boolean(focusId) && (edge.data.srcId === focusId || edge.data.dstId === focusId);
      const srcEmp = getNodeEmphasis(src);
      const dstEmp = getNodeEmphasis(dst);

      const isTagEdge = edge.data.kind === 'tag';
      let edgeAlpha: number;
      if (isPprEdge) {
        edgeAlpha = dark ? 0.78 : 0.74;
      } else if (isFocusEdge) {
        edgeAlpha = isTagEdge
          ? dark
            ? 0.56
            : 0.52
          : edge.data.kind === 'explicit'
            ? dark
              ? 0.7
              : 0.68
            : dark
              ? 0.45
              : 0.42;
      } else if (focusId || trace || hasFilter) {
        edgeAlpha = Math.min(srcEmp, dstEmp) * (isTagEdge ? 0.14 : edge.data.kind === 'explicit' ? 0.28 : 0.14);
      } else {
        edgeAlpha = isTagEdge
          ? dark
            ? 0.16
            : 0.17
          : edge.data.kind === 'explicit'
            ? dark
              ? 0.3
              : 0.3
            : dark
              ? 0.15
              : 0.18;
      }

      if (edgeAlpha < 0.025) continue;

      const dx = dst.x - src.x;
      const dy = dst.y - src.y;
      const dist = Math.hypot(dx, dy) || 1;
      const nx = -dy / dist;
      const ny = dx / dist;
      const bend = isTagEdge ? Math.min(18, edge.curveOffset * (dist / 220)) : Math.min(34, edge.curveOffset * (dist / 160));
      const cpx = (src.x + dst.x) / 2 + nx * bend;
      const cpy = (src.y + dst.y) / 2 + ny * bend;

      const srcCol = isPprEdge
        ? dark
          ? '#DDD6FE'
          : '#6D28D9'
        : getDomainColor(src.data.domain, dark);
      const dstCol = isPprEdge
        ? dark
          ? '#67E8F9'
          : '#0891B2'
        : getDomainColor(dst.data.domain, dark);

      const lineGrad = ctx.createLinearGradient(src.x, src.y, dst.x, dst.y);
      if (edge.data.kind === 'mention') {
        const mentionCol = dark ? '#94A3B8' : '#64748B';
        lineGrad.addColorStop(0, hexToRgba(mentionCol, edgeAlpha * 0.85));
        lineGrad.addColorStop(1, hexToRgba(mentionCol, edgeAlpha * 0.85));
      } else if (isTagEdge) {
        const tagCol = dark ? '#A7F3D0' : '#0D9488';
        lineGrad.addColorStop(0, hexToRgba(srcCol, edgeAlpha * 0.72));
        lineGrad.addColorStop(1, hexToRgba(tagCol, edgeAlpha));
      } else {
        lineGrad.addColorStop(0, hexToRgba(srcCol, edgeAlpha));
        lineGrad.addColorStop(0.5, hexToRgba(dark ? '#E9D5FF' : srcCol, edgeAlpha * (isPprEdge ? 1.0 : 0.78)));
        lineGrad.addColorStop(1, hexToRgba(dstCol, edgeAlpha));
      }

      const lw =
        (isPprEdge ? 1.55 : isFocusEdge ? (isTagEdge ? 1.05 : 1.35) : isTagEdge ? 0.68 : edge.data.kind === 'explicit' ? 0.95 : 0.75) /
        Math.max(0.75, Math.sqrt(this.zoom));

      ctx.save();
      if (dark && (isPprEdge || isFocusEdge)) {
        ctx.globalCompositeOperation = 'lighter';
      }
      if (isTagEdge) {
        ctx.setLineDash([2.2 / this.zoom, 3.8 / this.zoom]);
      } else if (edge.data.kind === 'mention' || edge.data.validUntil) {
        ctx.setLineDash([3.5 / this.zoom, 4.5 / this.zoom]);
      }

      // Gossamer luminous aurora veil behind active silk threads
      if ((isPprEdge || isFocusEdge) && edge.data.kind === 'explicit') {
        const veilGrad = ctx.createLinearGradient(src.x, src.y, dst.x, dst.y);
        veilGrad.addColorStop(0, hexToRgba(srcCol, dark ? 0.2 : 0.14));
        veilGrad.addColorStop(1, hexToRgba(dstCol, dark ? 0.2 : 0.14));
        ctx.strokeStyle = veilGrad;
        ctx.lineWidth = lw * 3.8;
        ctx.beginPath();
        ctx.moveTo(src.x, src.y);
        ctx.quadraticCurveTo(cpx, cpy, dst.x, dst.y);
        ctx.stroke();
      }

      // Fine silk filament
      ctx.strokeStyle = lineGrad;
      ctx.lineWidth = lw;
      ctx.beginPath();
      ctx.moveTo(src.x, src.y);
      ctx.quadraticCurveTo(cpx, cpy, dst.x, dst.y);
      ctx.stroke();
      ctx.restore();

      // Delicate open-chevron arrowhead near destination corona (no clunky solid triangle)
      if (edge.data.kind === 'explicit' && (isFocusEdge || isPprEdge || this.zoom >= 0.85)) {
        const tArrow = Math.max(0.58, 1 - (dst.radius * 1.9 + 7) / Math.max(dst.radius * 2 + 16, dist));
        const inv = 1 - tArrow;
        const ax = inv * inv * src.x + 2 * inv * tArrow * cpx + tArrow * tArrow * dst.x;
        const ay = inv * inv * src.y + 2 * inv * tArrow * cpy + tArrow * tArrow * dst.y;
        const tx = 2 * inv * (cpx - src.x) + 2 * tArrow * (dst.x - cpx);
        const ty = 2 * inv * (cpy - src.y) + 2 * tArrow * (dst.y - cpy);
        const ang = Math.atan2(ty, tx);
        const wing = (isFocusEdge || isPprEdge ? 5.6 : 4.2) / Math.max(0.85, Math.sqrt(this.zoom));

        ctx.save();
        ctx.strokeStyle = hexToRgba(dstCol, Math.min(0.9, edgeAlpha + 0.14));
        ctx.lineWidth = (isFocusEdge || isPprEdge ? 1.15 : 0.85) / Math.max(0.8, Math.sqrt(this.zoom));
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.beginPath();
        ctx.moveTo(ax - wing * Math.cos(ang - 0.5), ay - wing * Math.sin(ang - 0.5));
        ctx.lineTo(ax, ay);
        ctx.lineTo(ax - wing * Math.cos(ang + 0.5), ay - wing * Math.sin(ang + 0.5));
        ctx.stroke();
        ctx.restore();
      }

      // Shooting-star comet tail flowing along explicit / PPR silk edges
      if (!reduced && (isPprEdge || (this.animatePulses && edge.data.kind === 'explicit' && edgeAlpha > 0.18))) {
        const speed = isPprEdge ? 0.48 : edge.pulseSpeed;
        const headU = (tSec * speed + edge.pulseOffset) % 1;
        const pulseHex = isPprEdge ? (dark ? '#F5F3FF' : '#7C3AED') : srcCol;
        const tailSteps = isPprEdge || isFocusEdge ? 7 : 5;
        const tailSpan = isPprEdge ? 0.14 : 0.1;

        ctx.save();
        if (dark) ctx.globalCompositeOperation = 'lighter';

        for (let k = tailSteps; k >= 0; k--) {
          const frac = 1 - k / tailSteps; // 0 = faint tail tip, 1 = incandescent comet head
          const u = headU - (k / tailSteps) * tailSpan;
          if (u < 0 || u > 1) continue;
          const iu = 1 - u;
          const px = iu * iu * src.x + 2 * iu * u * cpx + u * u * dst.x;
          const py = iu * iu * src.y + 2 * iu * u * cpy + u * u * dst.y;

          const baseR = (isPprEdge ? 2.4 : isFocusEdge ? 1.9 : 1.45) * (0.28 + 0.72 * frac);
          const alphaStep = frac * frac * (isPprEdge ? 0.88 : isFocusEdge ? 0.68 : 0.48);

          if (k === 0) {
            const headGlow = ctx.createRadialGradient(px, py, 0, px, py, baseR * 3.8);
            headGlow.addColorStop(0, dark ? `rgba(255, 255, 255, ${Math.min(1, alphaStep * 1.15)})` : hexToRgba(pulseHex, alphaStep));
            headGlow.addColorStop(0.38, hexToRgba(pulseHex, alphaStep * 0.6));
            headGlow.addColorStop(1, hexToRgba(pulseHex, 0));
            ctx.fillStyle = headGlow;
            ctx.beginPath();
            ctx.arc(px, py, baseR * 3.8, 0, Math.PI * 2);
            ctx.fill();
          } else {
            ctx.fillStyle = hexToRgba(pulseHex, alphaStep * (dark ? 0.62 : 0.45));
            ctx.beginPath();
            ctx.arc(px, py, baseR, 0, Math.PI * 2);
            ctx.fill();
          }
        }
        ctx.restore();
      }

      // Subtle floating ghost relation caption (no heavy dark boxes colliding over clusters)
      const showEdgeCaption =
        !isTagEdge &&
        Boolean(edge.data.relationType) &&
        (isHoverEdge || (isFocusEdge && dist >= 105 && (focusEdgeCount <= 5 || edge.data.isTyped)));

      if (showEdgeCaption) {
        // Stagger caption position slightly along curve by edge index so adjacent hub edges stay airy
        const tLbl = focusEdgeCount > 4 ? (edge.edgeOrder % 2 === 0 ? 0.42 : 0.58) : 0.5;
        const il = 1 - tLbl;
        const mx = il * il * src.x + 2 * il * tLbl * cpx + tLbl * tLbl * dst.x;
        const my = il * il * src.y + 2 * il * tLbl * cpy + tLbl * tLbl * dst.y;
        const lbl = edge.data.kind === 'mention'
          ? `mentions${edge.data.matchCount && edge.data.matchCount > 1 ? ` ×${edge.data.matchCount}` : ''}`
          : edge.data.relationType;

        ctx.save();
        ctx.font = `500 ${Math.max(9, 10 / Math.sqrt(this.zoom))}px ui-monospace, Consolas, monospace`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.lineWidth = 3.6 / Math.max(0.75, Math.sqrt(this.zoom));
        ctx.strokeStyle = dark ? 'rgba(7, 5, 16, 0.82)' : 'rgba(250, 249, 255, 0.9)';
        ctx.strokeText(lbl, mx, my);
        ctx.fillStyle = dark ? 'rgba(221, 214, 254, 0.78)' : 'rgba(76, 29, 149, 0.78)';
        ctx.fillText(lbl, mx, my);
        ctx.restore();
      }
    }

    // 4. Draw Ethereal Celestial Star Nodes (tags first, small notes next, hubs & selected last)
    const sortedForDraw = [...this.nodes].sort((a, b) => {
      const aPri =
        (a.data.id === this.selectedId ? 4 : a.data.id === this.hoveredId ? 3 : a.data.isTag ? 0 : 1) * 100 +
        a.radius;
      const bPri =
        (b.data.id === this.selectedId ? 4 : b.data.id === this.hoveredId ? 3 : b.data.isTag ? 0 : 1) * 100 +
        b.radius;
      return aPri - bPri;
    });

    const noteOnlyCount = this.nodes.filter((n) => !n.data.isTag).length;

    for (const node of sortedForDraw) {
      const emp = getNodeEmphasis(node);
      const id = node.data.id;
      const color = getDomainColor(node.data.domain, dark);
      const glowTint = getDomainGlowTint(node.data.domain, dark);
      const isSelected = id === this.selectedId;
      const isHovered = id === this.hoveredId;
      const pprInfo = trace?.scoresById.get(id);
      const isSeed = Boolean(pprInfo?.isSeed);
      const isSpread = Boolean(pprInfo && !pprInfo.isSeed);
      const isInactive = node.data.status !== 'active';
      const isTagNode = Boolean(node.data.isTag);
      const isHub = !isTagNode && (node.data.degree >= 3 || node.data.pinned);
      const breath = reduced ? 1 : 0.91 + 0.09 * Math.sin(tSec * 1.25 + node.phase);

      ctx.save();
      ctx.globalAlpha = emp * (isInactive ? 0.56 : 1);

      // 4A. Optical Light Emission Layers
      ctx.save();
      if (dark) {
        ctx.globalCompositeOperation = 'lighter';
      }

      if (isTagNode) {
        // Delicate celestial 4-point diamond spark for virtual #tag nodes
        const auraR = node.radius * (isSelected || isHovered ? 4.4 : 3.2) * breath;
        const auraGrad = ctx.createRadialGradient(node.x, node.y, 0, node.x, node.y, auraR);
        auraGrad.addColorStop(0, hexToRgba(color, dark ? (isSelected || isHovered ? 0.42 : 0.24) : 0.24));
        auraGrad.addColorStop(0.45, hexToRgba(glowTint, dark ? 0.1 : 0.08));
        auraGrad.addColorStop(1, hexToRgba(color, 0));
        ctx.fillStyle = auraGrad;
        ctx.beginPath();
        ctx.arc(node.x, node.y, auraR, 0, Math.PI * 2);
        ctx.fill();

        // Concave 4-point starlight diamond body
        const dOuter = node.radius * (isSelected || isHovered ? 1.55 : 1.32);
        const dInner = dOuter * 0.36;
        ctx.fillStyle = dark
          ? isSelected || isHovered
            ? '#FFFFFF'
            : hexToRgba(color, 0.9)
          : hexToRgba(color, isSelected || isHovered ? 0.96 : 0.84);
        ctx.beginPath();
        ctx.moveTo(node.x, node.y - dOuter);
        ctx.quadraticCurveTo(node.x + dInner * 0.5, node.y - dInner * 0.5, node.x + dOuter, node.y);
        ctx.quadraticCurveTo(node.x + dInner * 0.5, node.y + dInner * 0.5, node.x, node.y + dOuter);
        ctx.quadraticCurveTo(node.x - dInner * 0.5, node.y + dInner * 0.5, node.x - dOuter, node.y);
        ctx.quadraticCurveTo(node.x - dInner * 0.5, node.y - dInner * 0.5, node.x, node.y - dOuter);
        ctx.closePath();
        ctx.fill();

        if (dark) {
          ctx.fillStyle = 'rgba(255, 255, 255, 0.92)';
          ctx.beginPath();
          ctx.arc(node.x, node.y, node.radius * 0.36, 0, Math.PI * 2);
          ctx.fill();
        }
      } else {

      // PPR expanding aurora resonance ripples (primary selected seed gets rich twin wave; others get airy single wave)
      if ((isSeed || isSpread) && !reduced) {
        const ringColor = isSeed ? (dark ? '#EDE9FE' : '#7C3AED') : dark ? '#67E8F9' : '#0891B2';
        const waveCount = isSelected ? 2 : 1;
        for (let k = 0; k < waveCount; k++) {
          const phase = (tSec * 0.54 + k * 0.5 + node.phase * 0.12) % 1;
          const rr = node.radius * 1.55 + 6 + phase * (isSelected ? 32 : isSeed ? 22 : 16);
          const fade = Math.pow(1 - phase, 1.5);
          const strength = isSelected ? 1.0 : 0.62;

          // Soft atmospheric outer glow of wave
          ctx.strokeStyle = hexToRgba(ringColor, fade * (dark ? 0.2 : 0.14) * strength);
          ctx.lineWidth = (isSelected ? 4.4 : 3.0) / Math.sqrt(this.zoom);
          ctx.beginPath();
          ctx.arc(node.x, node.y, rr, 0, Math.PI * 2);
          ctx.stroke();

          // Crisp luminous wave crest
          ctx.strokeStyle = hexToRgba(ringColor, fade * (isSeed ? 0.62 : 0.44) * strength);
          ctx.lineWidth = (isSelected ? 1.2 : 0.85) / Math.sqrt(this.zoom);
          ctx.beginPath();
          ctx.arc(node.x, node.y, rr, 0, Math.PI * 2);
          ctx.stroke();
        }
      }

      if (dark) {
        // Layer 1: Wide Gossamer Breathing Nebula Mist (dual-hue iridescent bloom)
        const mistR = node.radius * (isSelected || isSeed ? 6.6 : isHovered ? 5.6 : isHub ? 5.0 : 4.2) * breath;
        const mistGrad = ctx.createRadialGradient(node.x, node.y, 0, node.x, node.y, mistR);
        mistGrad.addColorStop(0, hexToRgba(color, isSelected || isSeed ? 0.42 : isHovered ? 0.34 : 0.25));
        mistGrad.addColorStop(0.28, hexToRgba(glowTint, isSelected || isSeed ? 0.19 : 0.11));
        mistGrad.addColorStop(0.62, hexToRgba(color, 0.035));
        mistGrad.addColorStop(1, hexToRgba(color, 0));
        ctx.fillStyle = mistGrad;
        ctx.beginPath();
        ctx.arc(node.x, node.y, mistR, 0, Math.PI * 2);
        ctx.fill();

        // Layer 2: Feathered Celestial Corona (pure centered light falloff, ZERO hard plastic edge!)
        const coronaR = node.radius * (isSelected || isSeed ? 2.4 : 2.1);
        const coronaGrad = ctx.createRadialGradient(node.x, node.y, 0, node.x, node.y, coronaR);
        coronaGrad.addColorStop(0, 'rgba(255, 255, 255, 0.96)');
        coronaGrad.addColorStop(0.26, hexToRgba(color, 0.88));
        coronaGrad.addColorStop(0.56, hexToRgba(color, 0.32));
        coronaGrad.addColorStop(0.82, hexToRgba(glowTint, 0.08));
        coronaGrad.addColorStop(1, hexToRgba(color, 0));
        ctx.fillStyle = coronaGrad;
        ctx.beginPath();
        ctx.arc(node.x, node.y, coronaR, 0, Math.PI * 2);
        ctx.fill();

        // Layer 3: Incandescent Pure White-Pearl Star Heart
        const heartR = node.radius * 0.72;
        const heartGrad = ctx.createRadialGradient(node.x, node.y, 0, node.x, node.y, heartR);
        heartGrad.addColorStop(0, 'rgba(255, 255, 255, 1)');
        heartGrad.addColorStop(0.48, 'rgba(255, 255, 255, 0.72)');
        heartGrad.addColorStop(1, hexToRgba(color, 0));
        ctx.fillStyle = heartGrad;
        ctx.beginPath();
        ctx.arc(node.x, node.y, heartR, 0, Math.PI * 2);
        ctx.fill();

        // Layer 4: Needle-Thin Tapered Diffraction Star Flare on Hubs / Selected / Hovered / Seeds
        if (isSelected || isHovered || isSeed || (isHub && node.radius >= 5.5)) {
          const flareLen = node.radius * (isSelected || isSeed ? 3.5 : isHovered ? 2.8 : 2.2) * breath;
          const flareAlpha = isSelected || isSeed ? 0.92 : isHovered ? 0.72 : 0.45;
          drawStarFlare(ctx, node.x, node.y, flareLen, color, flareAlpha, this.zoom, true);
        }
      } else {
        // Light Mode: Dreamy Translucent Watercolor Opal Star
        // Layer 1: Soft Pastel Watercolor Wash
        const washR = node.radius * (isSelected || isSeed ? 4.4 : isHovered ? 3.8 : 3.2) * breath;
        const washGrad = ctx.createRadialGradient(node.x, node.y, 0, node.x, node.y, washR);
        washGrad.addColorStop(0, hexToRgba(color, isSelected || isSeed ? 0.32 : 0.2));
        washGrad.addColorStop(0.4, hexToRgba(glowTint, 0.1));
        washGrad.addColorStop(1, hexToRgba(color, 0));
        ctx.fillStyle = washGrad;
        ctx.beginPath();
        ctx.arc(node.x, node.y, washR, 0, Math.PI * 2);
        ctx.fill();

        // Layer 2: Soft Feathered Opal Droplet (centered luminous heart -> translucent pastel -> soft edge)
        const opalR = node.radius * 1.22;
        const opalGrad = ctx.createRadialGradient(node.x, node.y, 0, node.x, node.y, opalR);
        opalGrad.addColorStop(0, 'rgba(255, 255, 255, 0.96)');
        opalGrad.addColorStop(0.32, hexToRgba(color, 0.76));
        opalGrad.addColorStop(0.74, hexToRgba(color, 0.92));
        opalGrad.addColorStop(0.92, hexToRgba(glowTint, 0.45));
        opalGrad.addColorStop(1, hexToRgba(color, 0));
        ctx.fillStyle = opalGrad;
        ctx.beginPath();
        ctx.arc(node.x, node.y, opalR, 0, Math.PI * 2);
        ctx.fill();

        // Layer 3: Subtle Tinted Optical Starlight Flare on Hubs / Selected / Seeds
        if (isSelected || isHovered || isSeed || (isHub && node.radius >= 5.5)) {
          const flareLen = node.radius * (isSelected || isSeed ? 2.9 : isHovered ? 2.4 : 1.9);
          const flareAlpha = isSelected || isSeed ? 0.85 : isHovered ? 0.62 : 0.38;
          drawStarFlare(ctx, node.x, node.y, flareLen, color, flareAlpha, this.zoom, false);
        }
      }

      // Layer 5: Whisper-Thin Broken Celestial Orbit Ring + Orbiting Micro-Sparks (Selected / Hovered focus star)
      if (isSelected || isHovered) {
        const orbitR = node.radius * 1.95 + (isSelected ? 7.5 : 5.5);
        const rot = reduced ? node.phase : tSec * 0.24 + node.phase;
        ctx.strokeStyle = hexToRgba(isSelected ? (dark ? '#F5F3FF' : color) : color, dark ? 0.5 : 0.46);
        ctx.lineWidth = 0.8 / Math.max(0.8, Math.sqrt(this.zoom));

        // Two graceful opposite hairline arcs
        ctx.beginPath();
        ctx.arc(node.x, node.y, orbitR, rot, rot + Math.PI * 0.68);
        ctx.stroke();

        ctx.beginPath();
        ctx.arc(node.x, node.y, orbitR, rot + Math.PI, rot + Math.PI * 1.68);
        ctx.stroke();

        // Two tiny orbiting stardust moons on the ring
        for (const offset of [0, Math.PI]) {
          const mx = node.x + Math.cos(rot + offset) * orbitR;
          const my = node.y + Math.sin(rot + offset) * orbitR;
          ctx.fillStyle = dark ? 'rgba(255, 255, 255, 0.9)' : hexToRgba(color, 0.85);
          ctx.beginPath();
          ctx.arc(mx, my, 1.35 / Math.max(0.8, Math.sqrt(this.zoom)), 0, Math.PI * 2);
          ctx.fill();
        }
      } else if (!isTagNode && node.data.degree === 0) {
        // Solitary wandering star faint dotted halo
        ctx.save();
        ctx.setLineDash([1.6, 4.2]);
        ctx.strokeStyle = hexToRgba(color, dark ? 0.32 : 0.36);
        ctx.lineWidth = 0.75 / Math.max(0.8, Math.sqrt(this.zoom));
        ctx.beginPath();
        ctx.arc(node.x, node.y, node.radius + 5.5, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
      }
      } // end !isTagNode branch

      ctx.restore(); // end light emission composite mode

      // 4B. Crisp Floating Node Title & Whisper-Light Glass PPR Micro-Tag (always standard source-over)
      const showLabel = isTagNode
        ? isSelected ||
          isHovered ||
          Boolean(focusId && focusNeighbors?.has(id)) ||
          Boolean(this.searchFilter && this.isNodeMatchingSearch(node.data)) ||
          (node.data.degree >= 2 && (this.nodes.length <= 80 || this.zoom >= 0.9)) ||
          this.zoom >= 1.32
        : isSelected ||
          isHovered ||
          Boolean(pprInfo) ||
          Boolean(focusId && focusNeighbors?.has(id)) ||
          Boolean(this.searchFilter && this.isNodeMatchingSearch(node.data)) ||
          node.data.degree >= 2 ||
          noteOnlyCount <= 28 ||
          this.zoom >= 1.05;

      if (showLabel && emp > 0.22) {
        const fontSize = Math.max(
          isTagNode ? 9.2 : 10.2,
          (isTagNode ? (isSelected || isHovered ? 11.2 : 9.6) : isSelected || isHovered ? 12.2 : 10.9) /
            Math.max(0.82, Math.sqrt(this.zoom)),
        );
        ctx.font = isTagNode
          ? `${isSelected || isHovered ? 600 : 500} ${fontSize}px ui-monospace, Consolas, monospace`
          : `${isSelected || isHovered || isSeed ? 600 : 500} ${fontSize}px "Segoe UI Variable", "PingFang SC", system-ui, sans-serif`;
        const maxChars = isSelected || isHovered ? 32 : isTagNode ? 18 : 20;
        const label =
          node.data.title.length > maxChars ? `${node.data.title.slice(0, maxChars - 1)}…` : node.data.title;
        const ly = node.y + node.radius * (isTagNode ? 1.65 : 1.45) + fontSize * 0.95 + (isTagNode ? 3 : 5);

        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.lineWidth = 3.4 / Math.max(0.75, Math.sqrt(this.zoom));
        ctx.strokeStyle = dark ? 'rgba(6, 4, 14, 0.88)' : 'rgba(250, 249, 255, 0.94)';
        ctx.strokeText(label, node.x, ly);

        ctx.fillStyle = isTagNode
          ? isSelected || isHovered
            ? dark
              ? '#D1FAE5'
              : '#0F766E'
            : dark
              ? 'rgba(167, 243, 208, 0.74)'
              : 'rgba(13, 148, 136, 0.8)'
          : isSelected || isHovered || isSeed
            ? dark
              ? '#FFFFFF'
              : '#16112B'
            : dark
              ? 'rgba(238, 234, 252, 0.88)'
              : 'rgba(24, 18, 46, 0.84)';
        ctx.fillText(label, node.x, ly);

        // Sleek frosted-glass PPR score micro-tag (whisper-light, zero bulky solid block)
        if (pprInfo) {
          const scoreText = `${isSeed ? '✦ ' : '◈ '}${pprInfo.finalScore.toFixed(3)}`;
          ctx.font = `550 ${Math.max(8.8, 9.5 / Math.sqrt(this.zoom))}px ui-monospace, Consolas, monospace`;
          const sw = ctx.measureText(scoreText).width + 10;
          const sh = 14.5 / Math.sqrt(this.zoom);
          const sy = node.y - node.radius * 1.85 - sh * 0.8 - 6;

          ctx.fillStyle = dark ? 'rgba(13, 9, 28, 0.72)' : 'rgba(255, 255, 255, 0.86)';
          ctx.strokeStyle = isSeed
            ? dark
              ? 'rgba(221, 214, 254, 0.58)'
              : 'rgba(124, 58, 237, 0.52)'
            : dark
              ? 'rgba(103, 232, 249, 0.52)'
              : 'rgba(8, 145, 178, 0.48)';
          ctx.lineWidth = 0.85 / Math.max(0.8, Math.sqrt(this.zoom));
          ctx.beginPath();
          ctx.roundRect(node.x - sw / 2, sy - sh / 2, sw, sh, 999);
          ctx.fill();
          ctx.stroke();

          ctx.fillStyle = isSeed
            ? dark
              ? '#EDE9FE'
              : '#5B21B6'
            : dark
              ? '#A5F3FC'
              : '#0E7490';
          ctx.fillText(scoreText, node.x, sy + 0.5);
        }
      }

      ctx.restore();
    }

    ctx.restore();
    ctx.restore();
  }
}
