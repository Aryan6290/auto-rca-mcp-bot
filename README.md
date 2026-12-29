# auto-rca

Standalone, clean-room TypeScript implementation of an automated root-cause analysis assistant with:

1. **Two-pass Automatic RCA Pipeline** — investigates tickets using read-only tools, re-checks every piece of evidence in an independent verifier pass, enforces deterministic guardrails in code, and outputs dual comments (plain-language Support summary + technical Engineering breakdown with evidence table).
2. **MCP Investigation Toolbox (14 read-only tools)** — exposes 14 read-only tools (including `get_top_subscriptable_items` for subscription lookback analytics) and 2 built-in prompts (`investigate_ticket`, `query`) over both **Streamable HTTP** (`/mcp` + `/join`, per-user hashed bearer tokens, 60 req/min rate limiting, NDJSON audit logging) and local **Stdio** (`mcp-stdio`).
3. **Git-Tracked Team Memory & Knowledge Graph** — pure in-memory weighted bipartite graph + Personalized PageRank (40 iterations, `alpha = 0.25`) combined with BM25 via Reciprocal Rank Fusion over 15 synthetic Markdown/YAML root-cause cards.
4. **Nightly Learning Loop** — deterministic fast path (0 LLM calls for clear matches), compact cluster grading (`match` / `partial` / `miss`), 1-line lessons (FIFO cap of 5), secret scanning, and PR-only updates via an isolated GitHub writer client.

## Architecture

```
                         ┌──────────────────────────────┐
                         │           auto-rca           │
                         └──────────────────────────────┘
  Linear webhook/CLI ──► │  1. Two-pass RCA pipeline    │
  HTTP / Stdio MCP   ──► │  2. 14-tool MCP server       │ ◄── /join onboarding
  10 PM cron job     ──► │  3. Nightly memory learner   │
                         └──────────────┬───────────────┘
                                        │
                  ┌─────────────────────┴─────────────────────┐
                  ▼                                           ▼
     14 Read-Only Tools                            In-Memory Memory Engine
     • Local dual-version code repos               • knowledge/root-causes/*.md (15 cards)
       (latest & stable, rg + TS fallback)         • Weighted Bipartite Graph (IDF)
     • Production logs API                         • Personalized PageRank (α=0.25)
     • Merchant settings (GET only)                • BM25 + RRF Ranker (sub-ms)
     • Storefront GraphQL (query only)             • PII & Secret Scrubber
     • Warehouse SQL (single SELECT only)
     • Subscriptions analytics (GET only)
```

## Quick Start (Offline Demo Mode)

```bash
npm install
npm run setup-demo
npm run cli -- search "Customer paid UPI no order AMOUNT_ERROR"
npm run cli -- investigate SUP-101
npm run cli -- investigate SUP-102
npm run cli -- investigate SUP-103
npm run cli -- top-subscriptions 1
npm run cli -- top-subscriptions 2 --merchant "Solis Coffee" --sort revenue
npm run cli -- nightly
npm run serve
```

Then open `http://localhost:3100/join` with an `@acme.com` email and invite code `demo-invite-2026` (or configure `.env` from `.env.example`).

For local MCP clients (Stdio transport, no background server required):

```bash
node dist/cli.js mcp-stdio
```

## Retrieval Benchmark

Run `npm run benchmark` to evaluate **20 synthetic queries** (exact, paraphrased, and cross-fact) across the 15 root-cause cards in `knowledge/root-causes/`:

| Method | Top-1 | Top-3 | MRR | Avg Latency |
|---|---|---|---|---|
| Graph + BM25 + RRF | 19/20 (95%) | 20/20 (100%) | 0.9750 | 0.416 ms |
| BM25 only | 19/20 (95%) | 20/20 (100%) | 0.9750 | 0.021 ms |

*Engineering note:* Building the benchmark caught a scoring bug where `seenBoost`/`recencyBoost` exceeded the RRF rank-1 vs rank-2 gap (`1/61 − 1/62 ≈ 0.000265`), dropping hybrid Top-1 to 80%. Rescaling both boosts as gentle tie-breakers lifted Top-1 from 80% to 95% (100% Top-3). On this small 15-card synthetic corpus BM25 ties on Top-1/Top-3; the bipartite graph adds deterministic fact-link traversal and match explainability (`matchedFacts`) without embeddings or an external DB.

## Optional Neo4j Backend (GitOps Sync)

`knowledge/root-causes/*.md` in git remains the single source of truth. Nightly updates still flow through human-reviewed `memory/*` pull requests—the LLM never writes directly to Neo4j. When `NEO4J_URI` is configured, Neo4j is synced idempotently (`MERGE` + stale node/edge pruning) on server startup or on demand via `npm run cli -- sync-graph`. If Neo4j is unset or unreachable, retrieval falls back automatically to the in-memory PPR + BM25 engine.

```bash
docker compose up --build
```

Open Neo4j Browser at `http://localhost:7474` and visualize the synced bipartite graph:

```cypher
MATCH (rc:RootCause)-[r:HAS_FACT]->(f:Fact)
RETURN rc, r, f
LIMIT 100
```

Manual resync (e.g. after merging a `memory/*` PR):

```bash
NEO4J_URI=bolt://localhost:7687 NEO4J_PASSWORD=auto-rca-local-dev npm run cli -- sync-graph
```

## Docker

```bash
docker build -t auto-rca .
docker run --rm -p 3100:3100 auto-rca
```

The image uses a multi-stage `node:22-alpine` build, runs as non-root `node`, and exposes a `/health` check on port `3100`.

## CI

[`.github/workflows/ci.yml`](./.github/workflows/ci.yml) runs `typecheck`, `build`, `vitest`, `setup-demo`, and `benchmark` on Node 20 and 22 for every push and PR to `main`.

## Codebase Structure (DDD / Hexagonal)

- `src/domain/` — Pure ports (`CodeRepositoryPort`, `TicketTrackerPort`, `LlmToolLoopPort`, `LlmJsonCompletionPort`, etc.), RCA policy invariants (`rcaPolicy.ts`), and `RootCause` aggregate logic (`rootCauseEntity.ts`).
- `src/shared/` — Atomic JSON/NDJSON persistence (`persistence.ts`) and SHA-256/HMAC timing-safe crypto (`crypto.ts`).
- `src/security/` — Read-only guards, PII/secret scrubber, and SRP-split `userAuthStore.ts`, `rateLimiter.ts`, `auditLogger.ts`.
- `src/memory/` — Shared RRF ranking (`ranking.ts`), bipartite PPR graph (`graph.ts`), optional GitOps Neo4j backend (`neo4jGraph.ts`), BM25, and Markdown/YAML parser/store.
- `src/tools/` — Open/closed `ToolRegistry` wired from 7 domain tool modules under `src/tools/domains/`.
- `src/agent/` & `src/nightly/` — Port-injected investigator, strategy-map verifier, pipeline orchestrator, and nightly learner.
- `src/adapters/` & `src/mcp/` — Concrete read-only/mock adapters, Streamable HTTP (`/mcp`, `/join`, `/webhooks/linear`) with extracted helpers/view, and `mcp-stdio` server.

## Scripts

- `npm run typecheck` — TypeScript type check (`tsc --noEmit`)
- `npm run build` — Compile to `dist/`
- `npm test` — Run Vitest test suite (9 suites, 36 tests)
- `npm run benchmark` — Run 20-case retrieval benchmark (BM25 vs. Graph+BM25+RRF)
- `npm run setup-demo` — Create synthetic dual-version git repos under `demo-repos/`
- `npm run serve` — Start HTTP server (`/mcp`, `/join`, `/webhooks/linear`, `/health`, `/admin/status`)

## Security Guardrails

- **Read-only everywhere:** SQL allows only a single `SELECT`/`WITH ... SELECT`; GraphQL blocks `mutation`/`subscription`; admin and subscriptions APIs allow only `GET`/`HEAD`; path traversal and `.env`/`.git` reads are blocked; mutating tools and chained shell commands are blocked.
- **Deterministic RCA invariants:** unverified code locations are programmatically demoted to *suspected*; confidence is forced to `low` when status is `cannot_verify` or `needs_info`; fenced code blocks and unified diffs are stripped before posting.
- **PII & Secret protection:** emails and phone numbers are masked; secret patterns are redacted in outputs and block nightly memory PRs if found.
- **Least-privilege memory bot:** `IsolatedGitHubMemoryWriter` only writes under `knowledge/` on `memory/*` branches and never merges.
