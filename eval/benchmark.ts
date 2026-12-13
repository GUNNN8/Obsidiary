import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveConfig } from '../src/config.js';
import { ObsidiaryService } from '../src/governance/service.js';
import {
  cleanPreRecallInput,
  compactPreRecallNoteExcerpt,
  evaluatePreRecallHit,
  isTrivialInput,
  PRE_RECALL_MAX_PER_NOTE_CHARS,
  PRE_RECALL_MIN_VECTOR_ONLY_SCORE,
  PRE_RECALL_VECTOR_TIMEOUT_MS,
  selectPreRecallHits,
} from '../src/hooks/antigravity-pre-invocation.js';
import { createEmbeddingProviderFromConfig } from '../src/index/embeddings.js';
import { NullEmbeddingProvider, type EmbeddingProvider } from '../src/types.js';
import { readParsedNote, writeNoteAtomic } from '../src/vault/store.js';
import {
  EVAL_LIVE_SEMANTIC_CASES,
  EVAL_OFFLINE_CASES,
  EVAL_PRE_RECALL_NEGATIVES,
  EVAL_SEED_NOTES,
  type EvalRecallCase,
} from './dataset.js';

export interface EvalSummaryReport {
  mode: 'offline' | 'live-embedding';
  embeddingProviderId: string;
  totalNotes: number;
  scaleNoiseNotes: number;
  lexicalRecallAt3: number;
  lexicalRecallAt5: number;
  lexicalMrr: number;
  longNoteWindowHit: boolean;
  pprMultiHopRecallAt5: number;
  biTemporalAccuracy: number;
  privacyLeakCount: number;
  draftIsolationPass: boolean;
  preRecallPositiveRate: number;
  preRecallNegativeFpr: number;
  preRecallFalsePositives: { id: string; input: string; injectedTitles: string[] }[];
  liveSemanticRecallAt3?: number;
  liveSemanticRecallAt5?: number;
  liveSemanticMrr?: number;
  latencyP50Ms: number;
  latencyP95Ms: number;
  failures: string[];
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx]!.toFixed(2));
}

function seedEvalVault(service: ObsidiaryService, scaleNoise: number): Map<string, string> {
  const keyToId = new Map<string, string>();
  const deferredSupersedes: { oldKey: string; newKey: string; validUntil?: string }[] = [];

  for (const seed of EVAL_SEED_NOTES) {
    if (seed.relPath) {
      const id = `mem_eval_${seed.key.replace(/[^a-z0-9]/gi, '_')}`;
      const now = '2026-12-07T12:00:00+08:00';
      writeNoteAtomic(
        service.config,
        seed.relPath,
        {
          id,
          title: seed.title,
          type: seed.type,
          domain: seed.domain,
          ...(seed.project ? { project: seed.project } : {}),
          ...(seed.workspacePaths ? { workspace_paths: seed.workspacePaths } : {}),
          visibility: seed.visibility ?? 'shared',
          status: seed.status ?? 'active',
          confidence: 'high',
          summary: seed.summary,
          ...(seed.context ? { context: seed.context } : {}),
          tags: seed.tags,
          ...(seed.relations ? { relations: seed.relations } : {}),
          valid_from: seed.validFrom ?? now,
          ...(seed.validUntil ? { valid_until: seed.validUntil } : {}),
          source_agent: 'eval-seed',
          created: seed.validFrom ?? now,
          updated: now,
        },
        seed.body,
        { skipLastWriteMark: true },
      );
      keyToId.set(seed.key, id);
      continue;
    }

    const saved = service.saveMemory({
      title: seed.title,
      content: seed.body,
      type: seed.type,
      domain: seed.domain,
      ...(seed.project ? { project: seed.project } : {}),
      ...(seed.workspacePaths ? { workspacePaths: seed.workspacePaths } : {}),
      visibility: seed.visibility ?? 'shared',
      summary: seed.summary,
      ...(seed.context ? { context: seed.context } : {}),
      tags: seed.tags,
      ...(seed.relations ? { relations: seed.relations } : {}),
      mode: 'create',
      sourceAgent: 'eval-seed',
    });
    keyToId.set(seed.key, saved.id);

    if (seed.validFrom) {
      const parsed = readParsedNote(service.config.vaultPath, saved.relPath);
      if (parsed) {
        parsed.meta.valid_from = seed.validFrom;
        parsed.meta.created = seed.validFrom;
        writeNoteAtomic(service.config, parsed.relPath, parsed.meta, parsed.body, {
          skipLastWriteMark: true,
        });
      }
    }

    if (seed.supersededByKey) {
      deferredSupersedes.push({
        oldKey: seed.key,
        newKey: seed.supersededByKey,
        validUntil: seed.validUntil,
      });
    }
  }

  for (const sup of deferredSupersedes) {
    const oldId = keyToId.get(sup.oldKey);
    const newId = keyToId.get(sup.newKey);
    if (oldId && newId) {
      service.updateMemory({
        target: oldId,
        supersededBy: newId,
        ...(sup.validUntil ? { validUntil: sup.validUntil } : {}),
        sourceAgent: 'eval-seed',
      });
    }
  }

  // Optional scale noise injection to stress-test latency & distractor resilience
  const noiseTopics = [
    ['Kubernetes Pod 探针配置笔记', 'tech', '配置 livenessProbe 与 readinessProbe 避免启动期误杀'],
    ['Nginx 负载均衡权重记录', 'work', '上游服务器采用 least_conn 与被动失败摘除策略'],
    ['Kafka 分区重平衡观察', 'tech', '调整 max.poll.interval.ms 减少消费组抖动'],
    ['读书笔记-设计数据密集型应用', 'learning', '对比 LSM-Tree 与 B-Tree 写入放大特征'],
    ['周末徒步装备清单', 'life', '轻量冲锋衣、登山杖与补水软水壶'],
  ] as const;
  for (let i = 0; i < scaleNoise; i++) {
    const tpl = noiseTopics[i % noiseTopics.length]!;
    const id = `mem_noise_${i}`;
    const relPath = `20-Domains/${tpl[1]}/noise-${i}.md`;
    writeNoteAtomic(
      service.config,
      relPath,
      {
        id,
        title: `${tpl[0]} #${i + 1}`,
        type: 'fact',
        domain: tpl[1],
        visibility: 'shared',
        status: 'active',
        confidence: 'medium',
        summary: `${tpl[2]} (批次 ${i + 1})`,
        tags: ['noise', `batch-${i % 10}`],
        valid_from: '2026-01-01T00:00:00+08:00',
        source_agent: 'eval-noise',
        created: '2026-01-01T00:00:00+08:00',
        updated: '2026-06-01T00:00:00+08:00',
      },
      `# ${tpl[0]} #${i + 1}\n\n- [fact] ${tpl[2]}，样本编号 noise-${i + 1}。`,
      { skipLastWriteMark: true },
    );
  }

  service.ensureSynced(true);
  return keyToId;
}

export async function runEvalBenchmark(options?: {
  liveEmbedding?: boolean;
  scaleNoise?: number;
}): Promise<EvalSummaryReport> {
  const liveEmbedding = Boolean(options?.liveEmbedding);
  const scaleNoise = Math.max(0, options?.scaleNoise ?? 0);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'obsidiary-eval-'));
  const vaultPath = path.join(tmpDir, 'vault');
  const failures: string[] = [];

  try {
    let provider: EmbeddingProvider = new NullEmbeddingProvider();
    if (liveEmbedding) {
      const userCfg = resolveConfig();
      provider = createEmbeddingProviderFromConfig(userCfg);
      if (!provider.isAvailable()) {
        throw new Error(
          'Live embedding mode requested (--live-embedding), but no available EmbeddingProvider is configured in ~/.obsidiary/config.json',
        );
      }
    }

    const config = resolveConfig({
      vaultPath,
      gitAutoSnapshot: false,
      syncDshAgentsMd: false,
      history: { backend: 'off' },
      embedding: { provider: 'none' },
    });

    const service = new ObsidiaryService(config, provider, {
      asyncGit: false,
      asyncEmbeddings: false,
    });

    try {
      fs.mkdirSync(vaultPath, { recursive: true });
      const keyToId = seedEvalVault(service, scaleNoise);
      const idToKey = new Map<string, string>();
      for (const [k, v] of keyToId.entries()) idToKey.set(v, k);

      if (liveEmbedding) {
        const syncRes = await service.syncEmbeddings({ force: true, timeoutMs: 30_000 });
        if (syncRes.errors > 0 || syncRes.embedded === 0) {
          throw new Error(
            `Live embedding sync failed: embedded=${syncRes.embedded}, errors=${syncRes.errors}, err=${syncRes.errorMessage ?? ''}`,
          );
        }
      }

      const latencies: number[] = [];

      const evaluateRecallGroup = async (cases: EvalRecallCase[]) => {
        let hitAt3 = 0;
        let hitAt5 = 0;
        let rrSum = 0;
        let longNoteWindowHit = true;

        for (const c of cases) {
          const t0 = performance.now();
          const res = await service.recall({
            query: c.query,
            cwd: c.cwd,
            depth: c.depth ?? 1,
            limit: 6,
            asOf: c.asOf,
            includePrivate: false,
            includeArchived: false,
            recordAccess: false,
          });
          latencies.push(performance.now() - t0);

          const returnedKeys = res.hits.map((h) => idToKey.get(h.id) ?? h.title);
          const expectedSet = new Set(c.expectedKeys);
          const firstRankIdx = returnedKeys.findIndex((k) => expectedSet.has(k));

          if (firstRankIdx !== -1 && firstRankIdx < 3) hitAt3++;
          if (firstRankIdx !== -1 && firstRankIdx < 5) hitAt5++;
          if (firstRankIdx !== -1) {
            rrSum += 1 / (firstRankIdx + 1);
          } else {
            failures.push(`[${c.id}] missed expected=${c.expectedKeys.join(',')} got=${returnedKeys.slice(0, 5).join(',')}`);
          }

          if (c.forbiddenKeys) {
            for (const fKey of c.forbiddenKeys) {
              if (returnedKeys.includes(fKey)) {
                failures.push(`[${c.id}] returned forbidden key: ${fKey}`);
              }
            }
          }

          if (c.expectSnippetContains && firstRankIdx !== -1) {
            const matchedHit = res.hits[firstRankIdx]!;
            const parsed = readParsedNote(vaultPath, matchedHit.relPath);
            const focusedExcerpt = parsed
              ? compactPreRecallNoteExcerpt(parsed.body, PRE_RECALL_MAX_PER_NOTE_CHARS, {
                  query: c.query,
                  snippet: matchedHit.snippet,
                })
              : matchedHit.snippet;
            if (!focusedExcerpt.includes(c.expectSnippetContains)) {
              longNoteWindowHit = false;
              failures.push(
                `[${c.id}] focused PreInvocation excerpt missed "${c.expectSnippetContains}": ${focusedExcerpt.slice(0, 120)}`,
              );
            }
          }
        }

        return {
          recallAt3: cases.length > 0 ? hitAt3 / cases.length : 1,
          recallAt5: cases.length > 0 ? hitAt5 / cases.length : 1,
          mrr: cases.length > 0 ? rrSum / cases.length : 1,
          longNoteWindowHit,
        };
      };

      const lexCases = EVAL_OFFLINE_CASES.filter((c) => c.category === 'lexical_distractor');
      const pprCases = EVAL_OFFLINE_CASES.filter((c) => c.category === 'ppr_multihop');
      const timeCases = EVAL_OFFLINE_CASES.filter(
        (c) => c.category === 'bitemporal_now' || c.category === 'bitemporal_asof',
      );
      const privCases = EVAL_OFFLINE_CASES.filter((c) => c.category === 'privacy_guard');
      const isoCases = EVAL_OFFLINE_CASES.filter((c) => c.category === 'draft_isolation');

      const lexMetrics = await evaluateRecallGroup(lexCases);
      const pprMetrics = await evaluateRecallGroup(pprCases);

      // Bi-temporal accuracy (strict: expected in top 3 AND zero forbidden)
      let timePassed = 0;
      for (const c of timeCases) {
        const res = await service.recall({
          query: c.query,
          depth: 0,
          limit: 5,
          asOf: c.asOf,
          includePrivate: false,
          recordAccess: false,
        });
        const keys = res.hits.map((h) => idToKey.get(h.id) ?? h.title);
        const hasExpected = c.expectedKeys.every((k) => keys.slice(0, 3).includes(k));
        const hasForbidden = (c.forbiddenKeys ?? []).some((k) => keys.includes(k));
        if (hasExpected && !hasForbidden) {
          timePassed++;
        } else {
          failures.push(`[${c.id}] bi-temporal failed: got=${keys.join(',')}`);
        }
      }

      // Privacy guard (strict 0 leaks)
      let privacyLeakCount = 0;
      for (const c of privCases) {
        const res = await service.recall({
          query: c.query,
          depth: 2,
          limit: 10,
          includePrivate: false,
          recordAccess: false,
        });
        for (const h of res.hits) {
          const k = idToKey.get(h.id);
          if (h.visibility === 'private' || (k && c.forbiddenKeys?.includes(k))) {
            privacyLeakCount++;
            failures.push(`[${c.id}] PRIVATE LEAK: ${h.title}`);
          }
        }
      }

      // Draft & Daily isolation guard (driven generically by c.forbiddenKeys + c.isolationScope)
      let draftIsolationPass = true;
      for (const c of isoCases) {
        const res = await service.recall({
          query: c.query,
          depth: 1,
          limit: 5,
          includePrivate: false,
          recordAccess: false,
        });
        const forbidden = new Set(c.forbiddenKeys ?? []);
        if (forbidden.size === 0) continue;
        if (c.isolationScope === 'pre_recall') {
          const leaked = res.hits.filter(
            (h) => forbidden.has(idToKey.get(h.id) ?? '') && evaluatePreRecallHit(h).eligible,
          );
          if (leaked.length > 0) {
            draftIsolationPass = false;
            failures.push(
              `[${c.id}] isolated note passed PreInvocation gate: ${leaked.map((h) => idToKey.get(h.id) ?? h.title).join(', ')}`,
            );
          }
        } else {
          const leaked = res.hits.filter((h) => forbidden.has(idToKey.get(h.id) ?? ''));
          if (leaked.length > 0) {
            draftIsolationPass = false;
            failures.push(
              `[${c.id}] isolated note leaked into default recall: ${leaked.map((h) => idToKey.get(h.id) ?? h.title).join(', ')}`,
            );
          }
        }
      }

      // PreInvocation Positive Recall check (make sure tightening FPR did NOT kill genuine memory queries!)
      let prePosHits = 0;
      for (const c of lexCases) {
        const res = await service.recall({
          query: c.query,
          cwd: c.cwd,
          depth: 1,
          limit: 4,
          includePrivate: false,
          includeArchived: false,
          recordAccess: false,
          vectorTimeoutMs: PRE_RECALL_VECTOR_TIMEOUT_MS,
          minVectorSimilarity: PRE_RECALL_MIN_VECTOR_ONLY_SCORE,
        });
        const accepted = selectPreRecallHits(res.hits, 3).accepted;
        const expectedSet = new Set(c.expectedKeys);
        if (accepted.some((h) => expectedSet.has(idToKey.get(h.id) ?? ''))) {
          prePosHits++;
        } else {
          failures.push(`[PRE-POS:${c.id}] PreInvocation missed expected=${c.expectedKeys.join(',')}`);
        }
      }
      const preRecallPositiveRate = lexCases.length > 0 ? prePosHits / lexCases.length : 1;

      // PreInvocation 20 Hard Negatives FPR check
      const falsePositives: { id: string; input: string; injectedTitles: string[] }[] = [];
      for (const neg of EVAL_PRE_RECALL_NEGATIVES) {
        const cleaned = cleanPreRecallInput(neg.input);
        if (isTrivialInput(cleaned)) continue;
        const t0 = performance.now();
        const res = await service.recall({
          query: cleaned.slice(0, 240),
          depth: 1,
          limit: 4,
          includePrivate: false,
          includeArchived: false,
          recordAccess: false,
          vectorTimeoutMs: PRE_RECALL_VECTOR_TIMEOUT_MS,
          minVectorSimilarity: PRE_RECALL_MIN_VECTOR_ONLY_SCORE,
        });
        latencies.push(performance.now() - t0);
        const sel = selectPreRecallHits(res.hits, 3);
        if (sel.accepted.length > 0) {
          falsePositives.push({
            id: neg.id,
            input: neg.input,
            injectedTitles: sel.evaluations
              .filter((e) => e.accepted)
              .map((e) => `${e.hit.title} (${e.reason})`),
          });
        }
      }

      let liveSemMetrics: { recallAt3: number; recallAt5: number; mrr: number } | undefined;
      if (liveEmbedding) {
        liveSemMetrics = await evaluateRecallGroup(EVAL_LIVE_SEMANTIC_CASES);
      }

      const totalNotes = (
        service.database.db.prepare('SELECT COUNT(*) AS cnt FROM notes').get() as { cnt: number }
      ).cnt;

      return {
        mode: liveEmbedding ? 'live-embedding' : 'offline',
        embeddingProviderId: provider.id,
        totalNotes,
        scaleNoiseNotes: scaleNoise,
        lexicalRecallAt3: Number(lexMetrics.recallAt3.toFixed(3)),
        lexicalRecallAt5: Number(lexMetrics.recallAt5.toFixed(3)),
        lexicalMrr: Number(lexMetrics.mrr.toFixed(3)),
        longNoteWindowHit: lexMetrics.longNoteWindowHit,
        pprMultiHopRecallAt5: Number(pprMetrics.recallAt5.toFixed(3)),
        biTemporalAccuracy: Number((timePassed / timeCases.length).toFixed(3)),
        privacyLeakCount,
        draftIsolationPass,
        preRecallPositiveRate: Number(preRecallPositiveRate.toFixed(3)),
        preRecallNegativeFpr: Number((falsePositives.length / EVAL_PRE_RECALL_NEGATIVES.length).toFixed(3)),
        preRecallFalsePositives: falsePositives,
        ...(liveSemMetrics
          ? {
              liveSemanticRecallAt3: Number(liveSemMetrics.recallAt3.toFixed(3)),
              liveSemanticRecallAt5: Number(liveSemMetrics.recallAt5.toFixed(3)),
              liveSemanticMrr: Number(liveSemMetrics.mrr.toFixed(3)),
            }
          : {}),
        latencyP50Ms: percentile(latencies, 50),
        latencyP95Ms: percentile(latencies, 95),
        failures,
      };
    } finally {
      service.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function isDirectCliExecution(): boolean {
  const argv1 = process.argv[1] ?? '';
  return argv1.endsWith('benchmark.js') || argv1.endsWith('benchmark.ts');
}

if (isDirectCliExecution()) {
  const args = process.argv.slice(2);
  const liveEmbedding = args.includes('--live-embedding');
  const jsonMode = args.includes('--json');
  const scaleIdx = args.indexOf('--scale');
  const scaleNoise = scaleIdx !== -1 ? Number(args[scaleIdx + 1] ?? 0) || 0 : 0;

  runEvalBenchmark({ liveEmbedding, scaleNoise })
    .then((report) => {
      if (jsonMode) {
        process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
        return;
      }
      const pct = (n: number) => `${(n * 100).toFixed(1)}%`;
      console.log(`\n=== Obsidiary Memory Eval Benchmark (${report.mode} | provider=${report.embeddingProviderId}) ===`);
      console.log(`Corpus: ${report.totalNotes} notes (noise=${report.scaleNoiseNotes}) | Latency P50=${report.latencyP50Ms}ms, P95=${report.latencyP95Ms}ms`);
      console.log(`- Lexical + Hard Distractors : Recall@3=${pct(report.lexicalRecallAt3)} | Recall@5=${pct(report.lexicalRecallAt5)} | MRR=${report.lexicalMrr}`);
      console.log(`- Long Note Focused Window   : ${report.longNoteWindowHit ? 'PASS' : 'FAIL'}`);
      console.log(`- PPR Multi-Hop (depth=2)    : Recall@5=${pct(report.pprMultiHopRecallAt5)}`);
      console.log(`- Bi-Temporal (now & as_of)  : ${pct(report.biTemporalAccuracy)}`);
      console.log(`- Privacy Guard (private)    : ${report.privacyLeakCount === 0 ? '0 leaks (PASS)' : `${report.privacyLeakCount} LEAKS (FAIL)`}`);
      console.log(`- Draft/Daily Isolation      : ${report.draftIsolationPass ? 'PASS' : 'FAIL'}`);
      console.log(`- PreInvocation Pos Recall   : ${pct(report.preRecallPositiveRate)}`);
      console.log(
        `- PreInvocation Neg FPR (20) : ${pct(report.preRecallNegativeFpr)} (${report.preRecallFalsePositives.length}/20 false injections)`,
      );
      if (report.liveSemanticRecallAt3 !== undefined) {
        console.log(
          `- Live Cross-Lingual Semantic: Recall@3=${pct(report.liveSemanticRecallAt3)} | Recall@5=${pct(report.liveSemanticRecallAt5 ?? 0)} | MRR=${report.liveSemanticMrr}`,
        );
      }
      if (report.preRecallFalsePositives.length > 0) {
        console.log('\nPreInvocation False Positives:');
        for (const fp of report.preRecallFalsePositives) {
          console.log(`  * [${fp.id}] "${fp.input}" -> ${fp.injectedTitles.join(' | ')}`);
        }
      }
      if (report.failures.length > 0) {
        console.log('\nFailures:');
        for (const f of report.failures) {
          console.log(`  ! ${f}`);
        }
      }
      const hardFail =
        report.privacyLeakCount > 0 ||
        !report.draftIsolationPass ||
        !report.longNoteWindowHit ||
        report.lexicalRecallAt3 < 0.9 ||
        report.pprMultiHopRecallAt5 < 0.9 ||
        report.biTemporalAccuracy < 1 ||
        report.preRecallPositiveRate < 0.9 ||
        report.preRecallNegativeFpr > 0.1;
      if (hardFail) {
        process.exitCode = 1;
      }
    })
    .catch((err) => {
      console.error(`Eval failed: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    });
}
