import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { MemoryStore } from '../src/memory/store.js';

interface BenchmarkCase {
  id: string;
  expected: string;
  query: string;
  kind: 'exact' | 'paraphrased' | 'cross_fact';
}

const CASES: BenchmarkCase[] = [
  { id: 'B01', expected: 'RC-0001', kind: 'exact', query: 'Customer paid UPI, no order created, AMOUNT_ERROR after changing delivery address' },
  { id: 'B02', expected: 'RC-0001', kind: 'paraphrased', query: 'Shopper got auto-refunded after switching shipping location on prepaid checkout' },
  { id: 'B03', expected: 'RC-0002', kind: 'exact', query: 'Webhook retry failed with MODE_MISMATCH and null=[CartAlteration' },
  { id: 'B04', expected: 'RC-0002', kind: 'cross_fact', query: 'Delayed callback broke during hydration across versions in order-worker SUP-089' },
  { id: 'B05', expected: 'RC-0003', kind: 'paraphrased', query: 'Active promo code disappears whenever cart qualifies for free delivery' },
  { id: 'B06', expected: 'RC-0003', kind: 'exact', query: 'CouponApplicator logged STACK_BLOCKED_BY_PRIORITY with DISCOUNT_STACK_CONFLICT' },
  { id: 'B07', expected: 'RC-0004', kind: 'paraphrased', query: 'Wallet balance deducted twice when shopper double-tapped submit button' },
  { id: 'B08', expected: 'RC-0004', kind: 'cross_fact', query: 'StoreCreditLedger saw LEDGER_LOCK_TIMEOUT on retry' },
  { id: 'B09', expected: 'RC-0005', kind: 'exact', query: 'Orders stuck pending after payment, HMAC_VERIFICATION_FAILED WEBHOOK_SIG_INVALID' },
  { id: 'B10', expected: 'RC-0006', kind: 'exact', query: 'Auto-pay renewal rejected with PDN_WINDOW_EXCEEDED around midnight' },
  { id: 'B11', expected: 'RC-0006', kind: 'cross_fact', query: 'PreDebitScheduler fired before bank lead time elapsed PR #482' },
  { id: 'B12', expected: 'RC-0007', kind: 'paraphrased', query: 'User cancelled autopay in bank app yet admin still shows live subscription' },
  { id: 'B13', expected: 'RC-0008', kind: 'exact', query: 'Cycle stuck pending after bank charged user, DEBIT_RECON_DRIFT' },
  { id: 'B14', expected: 'RC-0008', kind: 'cross_fact', query: 'CycleReconWorker emitted UPSTREAM_READ_TIMEOUT_PENDING_RECON' },
  { id: 'B15', expected: 'RC-0009', kind: 'paraphrased', query: 'Final partial refund rejected by 1 paisa on order with CGST and SGST breakdown' },
  { id: 'B16', expected: 'RC-0010', kind: 'exact', query: 'Slow 4G retries fail with MISSING_IDEMPOTENCY_KEY IDEMPOTENCY_HEADER_ABSENT' },
  { id: 'B17', expected: 'RC-0011', kind: 'paraphrased', query: 'Old promotional discount still appears for 10 minutes after campaign stopped' },
  { id: 'B18', expected: 'RC-0012', kind: 'exact', query: 'Database timeouts after gateway recovered, HIKARI_ACQUIRE_TIMEOUT POOL_EXHAUSTED' },
  { id: 'B19', expected: 'RC-0013', kind: 'paraphrased', query: 'Recurring plan checkout wrongly shows cash on delivery partial option' },
  { id: 'B20', expected: 'RC-0014', kind: 'exact', query: 'Accounting download crashes on rupee symbol CSV_ENCODING_FAIL' },
];

interface Metrics {
  label: string;
  top1: number;
  top3: number;
  mrr: number;
  avgMs: number;
  ranks: number[];
}

function evaluate(label: string, store: MemoryStore, bm25Only: boolean): Metrics {
  const graph = store.getGraph();
  let top1 = 0;
  let top3 = 0;
  let mrrSum = 0;
  const ranks: number[] = [];

  const start = performance.now();
  for (const tc of CASES) {
    const results = graph.search(tc.query, { topK: 3, forceBm25Only: bm25Only });
    const idx = results.findIndex((r) => r.id === tc.expected);
    const rank = idx >= 0 ? idx + 1 : 0;
    ranks.push(rank);
    if (rank === 1) top1 += 1;
    if (rank >= 1 && rank <= 3) top3 += 1;
    if (rank > 0) mrrSum += 1 / rank;
  }
  const elapsed = performance.now() - start;

  return {
    label,
    top1,
    top3,
    mrr: Number((mrrSum / CASES.length).toFixed(4)),
    avgMs: Number((elapsed / CASES.length).toFixed(3)),
    ranks,
  };
}

function main() {
  const knowledgeDir = path.resolve(process.cwd(), 'knowledge');
  const store = new MemoryStore(knowledgeDir);
  const rcCount = store.getAllDocs().length;

  const hybrid = evaluate('Graph + BM25 + RRF', store, false);
  const bm25 = evaluate('BM25 only', store, true);

  console.log(`\nRetrieval Benchmark (${CASES.length} queries across ${rcCount} root causes)\n`);
  console.log('| Method | Top-1 | Top-3 | MRR | Avg Latency |');
  console.log('|---|---|---|---|---|');
  for (const m of [hybrid, bm25]) {
    console.log(
      `| ${m.label} | ${m.top1}/${CASES.length} (${((m.top1 / CASES.length) * 100).toFixed(0)}%) | ${m.top3}/${CASES.length} (${((m.top3 / CASES.length) * 100).toFixed(0)}%) | ${m.mrr.toFixed(4)} | ${m.avgMs.toFixed(3)} ms |`,
    );
  }

  const wins: string[] = [];
  const misses: string[] = [];
  CASES.forEach((tc, i) => {
    const h = hybrid.ranks[i];
    const b = bm25.ranks[i];
    if (h > 0 && (b === 0 || h < b)) {
      wins.push(`- ${tc.id} (${tc.expected}, ${tc.kind}): hybrid=#${h} vs bm25=${b === 0 ? 'miss' : '#' + b}`);
    }
    if (h !== 1) {
      misses.push(`- ${tc.id} (${tc.expected}, ${tc.kind}): hybrid=${h === 0 ? 'miss' : '#' + h} ("${tc.query}")`);
    }
  });

  if (wins.length > 0) {
    console.log('\nCases where Graph + BM25 + RRF beat BM25-only:');
    wins.forEach((w) => console.log(w));
  }
  if (misses.length > 0) {
    console.log('\nCases where Graph + BM25 + RRF missed Top-1:');
    misses.forEach((m) => console.log(m));
  }

  const top1Pct = hybrid.top1 / CASES.length;
  if (top1Pct < 0.85) {
    console.error(`\nFAIL: Graph + BM25 + RRF Top-1 accuracy ${(top1Pct * 100).toFixed(0)}% is below 85% threshold.`);
    process.exit(1);
  }
  console.log('\nPASS: Retrieval benchmark met >= 85% Top-1 threshold.');
}

main();
