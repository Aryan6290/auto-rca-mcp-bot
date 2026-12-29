# auto-rca

[![CI](https://github.com/Aryan6290/auto-rca-mcp-bot/actions/workflows/ci.yml/badge.svg)](https://github.com/Aryan6290/auto-rca-mcp-bot/actions/workflows/ci.yml)

**Evidence-backed L2 root-cause analysis engine & 15-tool read-only MCP server with two-pass verification, PPR/Neo4j + BM25 memory, and GitOps learning.**

Built in TypeScript using **DDD / Hexagonal Architecture (Ports & Adapters)**, with hard safety invariants enforced in code rather than prompts.

## Core Capabilities

1. **Two-pass Automatic RCA Pipeline** — investigates tickets using read-only tools (`bug`, `config`, and `enhancement` routing), independently re-verifies every citation in a second fresh-context pass, enforces deterministic invariants in code, and produces dual comments (plain-language Support summary + technical Engineering breakdown with evidence table).
2. **15-tool Read-Only MCP Server (HTTP + Stdio)** — exposes investigation, memory, code, database/schema, formatting, and subscriptions-analytics tools plus 2 built-in prompts (`investigate_ticket`, `query`) over **Streamable HTTP** (`/mcp` + `/join` onboarding with hashed bearer keys, 60 req/min rate limiting, and NDJSON audit logs) and local **Stdio** (`mcp-stdio`). All tools declare `readOnlyHint: true`.
3. **Hybrid Knowledge Graph Memory (In-Memory PPR or Neo4j)** — git-tracked Markdown/YAML root-cause cards (`knowledge/root-causes/`, 15 synthetic cards) indexed into a weighted bipartite graph (IDF × fact-type weights, Personalized PageRank `α = 0.25`, 40 iterations) fused with BM25 via Reciprocal Rank Fusion. Optionally mirrors to **Neo4j 5 Community** via idempotent GitOps sync with automatic in-memory fallback.
4. **Nightly Learning Loop (PR-Gated)** — free deterministic fast path for known causes, fact-based ticket clustering, compact LLM grading (`match` / `partial` / `miss`), FIFO-5 lessons, secret scanning gate, and PR-only updates restricted to `knowledge/` on `memory/*` branches.

## Architecture

```
                         ┌──────────────────────────────────┐
                         │             auto-rca             │
                         └──────────────────────────────────┘
  Linear webhook/CLI ──► │  1. Two-pass RCA pipeline        │
  HTTP / Stdio MCP   ──► │  2. 15-tool read-only MCP server │ ◄── /join onboarding
  10 PM cron job     ──► │  3. Nightly GitOps learner       │
                         └────────────────┬─────────────────┘
                                          │
                ┌─────────────────────────┴─────────────────────────┐
                ▼                                                   ▼
   Domain Ports & 14 Tools                            Hybrid Memory Engine
   • Dual-version repos (latest/stable)               • knowledge/root-causes/*.md (15 cards)
     rg + pure-TS search fallback                     • In-memory Bipartite PPR (α=0.25)
   • Production logs & merchant admin (GET)           • Optional Neo4j 5 GitOps mirror
   • Storefront GraphQL (query only)                  • BM25 + RRF Ranker (sub-ms)
   • Warehouse SQL (single SELECT only)               • PII & Secret Scrubber
   • Subscriptions analytics (GET only)
```

## 15 Read-Only MCP Tools

| Domain | Tool | Purpose | Key Guardrail |
|---|---|---|---|
| **Tickets** | `get_auto_rca` | Fetch a saved automatic RCA draft | `readOnlyHint: true` |
| **Tickets** | `get_ticket` | Read ticket description, labels, comments | PII scrubbed |
| **Memory** | `find_similar` | Query Neo4j or in-memory PPR + BM25 + RRF graph | Automatic fallback |
| **Memory** | `reference` | Playbook, API catalogue, table map, pattern router | Static read-only |
| **Observability** | `search_logs` | Search logs by service, version, merchant, window | `GET`-only + scrubbed |
| **Code** | `search_code` | Cross-repo search (`latest`/`stable`, `rg` or TS) | Blocks `.env`/`.git` |
| **Code** | `read_code` | Bounded numbered line range from repo version | Path + symlink guard |
| **Code** | `code_history` | Recent commits / `git log -S` lookup | `execFile` (no shell) |
| **Commerce** | `merchant_settings_get` | Read coupons, automations, webhook versions | `GET`/`HEAD` only |
| **Commerce** | `storefront_graphql` | Query storefront products/discounts | Mutations blocked |
| **Commerce** | `warehouse_sql` | Order, ledger, and event history | Single `SELECT`, allowlist + row cap |
| **Commerce** | `describe_tables` | Columns, types, and indexed flags | Allowlisted tables only |
| **Subscriptions** | `get_top_subscriptable_items` | Top subscribed items over `N` months/days | `GET`-only |
| **Formatting** | `format_rca` | Enforce invariants + render dual comments | Diffs stripped |
| **Formatting** | `format_answer` | 5-part plain-language `/query` output | Tech details stripped |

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

Open `http://localhost:3100/join` with any `@acme.com` email and invite code `demo-invite-2026` (configure real credentials via `.env` from `.env.example`).

For local MCP clients using Stdio transport (no background server required):

```bash
node dist/cli.js mcp-stdio
```

## Retrieval Benchmark

Run `npm run benchmark` to evaluate **20 synthetic queries** (exact, paraphrased, and cross-fact) across the 15 root-cause cards in `knowledge/root-causes/`:

| Method | Top-1 | Top-3 | MRR | Avg Latency |
|---|---|---|---|---|
| Graph + BM25 + RRF | 19/20 (95%) | 20/20 (100%) | 0.9750 | 0.440 ms |
| BM25 only | 19/20 (95%) | 20/20 (100%) | 0.9750 | 0.019 ms |

*Engineering note:* Building the benchmark caught a scoring bug where `seenBoost`/`recencyBoost` exceeded the RRF rank-1 vs rank-2 gap (`1/61 − 1/62 ≈ 0.000265`), dropping hybrid Top-1 to 80%. Rescaling both boosts as gentle tie-breakers lifted Top-1 from 80% to 95% (100% Top-3). On this small 15-card synthetic corpus BM25 ties on Top-1/Top-3; the bipartite graph adds deterministic fact-link traversal and match explainability (`matchedFacts`) without embeddings.

## Optional Neo4j Backend (GitOps Sync)

`knowledge/root-causes/*.md` in git remains the single source of truth. Nightly updates flow through human-reviewed `memory/*` pull requests—the LLM never writes directly to Neo4j. When `NEO4J_URI` is configured, Neo4j is synced idempotently (`MERGE` + stale node/edge pruning) on server startup or on demand via `npm run cli -- sync-graph`. If Neo4j is unset or unreachable, retrieval falls back automatically to the in-memory PPR + BM25 engine.

```bash
docker compose up --build
```

Open Neo4j Browser at `http://localhost:7474` and visualize the synced bipartite graph:

```cypher
MATCH (rc:RootCause)-[r:HAS_FACT]->(f:Fact)
RETURN rc, r, f
LIMIT 100
```

![Neo4j Bipartite Knowledge Graph](./docs/assets/neo4j-knowledge-graph.jpg)

*Synced Neo4j Browser view showing `:RootCause` nodes (pink) linked via `:HAS_FACT` edges to `:Fact` nodes (teal), displayed with their node weights.*

Manual resync (e.g. after merging a `memory/*` PR):

```bash
NEO4J_URI=bolt://localhost:7687 NEO4J_PASSWORD=auto-rca-local-dev npm run cli -- sync-graph
```

## AWS CloudWatch Logs (Multi-Env)

Configure `AWS_REGION` and `AWS_LOG_GROUPS_JSON` (with IAM role or standard AWS SDK v3 credentials) to enable read-only CloudWatch log queries across environments:

```json
{"prod":{"checkout-api":"/ecs/prod/checkout-api","order-worker":"/ecs/prod/order-worker"},"staging":{"checkout-api":"/ecs/staging/checkout-api"}}
```

- **Least-privilege IAM:** grant only `logs:FilterLogEvents` (read-only) scoped to the allowlisted log-group ARNs.
- **Allowlist enforcement:** `search_logs` defaults `env` to `prod` and rejects any unconfigured `env`, `service`, or `logGroup`.
- **4-tier incident time window (`src/domain/logWindow.ts`):** anchors log searches to when the incident *actually* happened (never blindly `Date.now()`):
  1. Exact `created_at` from `warehouse_sql` (`±15 min`)
  2. Explicit/relative timestamps parsed from ticket text & comments (`IST → UTC`, `±30 min`)
  3. `ticket.createdAt` (`-2h .. +15m`)
  4. `now - 60m` only for ad-hoc live MCP queries with no ticket
- Single-query window *width* is clamped to `CLOUDWATCH_MAX_WINDOW_MINUTES` (default `360`) to cap scan cost without blocking historical dates.

## Read-Only Database Scanning (PostgreSQL)

Set `DATABASE_READONLY_URL` (pointing to a **read replica** with a dedicated read-only DB role) to enable direct PostgreSQL scanning with defense-in-depth guardrails:

- `assertSafeDatabaseSql()` enforces single `SELECT` / `WITH ... SELECT`, blocks dangerous functions/catalogs (`pg_sleep`, `pg_read_file`, `dblink`, `pg_shadow`, etc.), and restricts `FROM`/`JOIN` tables to `DB_ALLOWED_TABLES` (CTE aliases allowed).
- Every query is wrapped with `LIMIT DB_MAX_ROWS` (default `100`) and executed inside `BEGIN TRANSACTION READ ONLY` with `SET LOCAL statement_timeout` (default `5000ms`), `SET LOCAL lock_timeout = '1000ms'`, and guaranteed `ROLLBACK`.
- Pool concurrency is capped via `DB_POOL_MAX` (default `4`).
- `describe_tables` exposes columns, types, and indexed flags for allowlisted tables so the agent filters on indexed keys.

## Live Local E2E Stack (Postgres + LocalStack + Neo4j)

Test the full pipeline with `DEMO_MODE=false` and `MODE=live` against real **PostgreSQL 16** (read-only role `auto_rca_ro` + restricted `api_keys` table), **LocalStack CloudWatch Logs** (no AWS credentials needed), **Neo4j 5 Community**, and a local Linear GraphQL HTTP stub:

```bash
docker compose up -d --wait postgres localstack neo4j
npm run e2e:local
```

Verified locally end-to-end: Neo4j sync (`15` causes / `114` facts / `145` edges), Postgres `describe_tables` + `api_keys` rejection, LocalStack CloudWatch `prod` log fetch + forbidden log-group block, two-pass verified `SUP-101` (4/4 `✅`, PII-masked comments, duplicate skip), `SUP-103` `Enhancement` label mutation, and `/join` + `/mcp` (15 tools) + HMAC webhook.

## Docker

```bash
docker build -t auto-rca .
docker run --rm -p 3100:3100 auto-rca
```

Multi-stage `node:22-alpine` build, non-root `node` user, built-in `/health` check on port `3100`.

## Codebase Structure (DDD / Hexagonal)

- `src/domain/` — Pure ports (`CodeRepositoryPort`, `TicketTrackerPort`, `LlmToolLoopPort`, `LlmJsonCompletionPort`, etc.), RCA policy invariants (`rcaPolicy.ts`), and `RootCause` aggregate logic (`rootCauseEntity.ts`).
- `src/shared/` — Atomic JSON/NDJSON persistence (`persistence.ts`) and SHA-256/HMAC timing-safe crypto (`crypto.ts`).
- `src/security/` — Read-only guards, PII/secret scrubber, and SRP-split `userAuthStore.ts`, `rateLimiter.ts`, `auditLogger.ts`.
- `src/memory/` — Shared RRF ranking (`ranking.ts`), bipartite PPR graph (`graph.ts`), optional GitOps Neo4j backend (`neo4jGraph.ts`), BM25, and Markdown/YAML parser/store.
- `src/tools/` — Open/closed `ToolRegistry` wired from 7 domain tool modules under `src/tools/domains/`.
- `src/agent/` & `src/nightly/` — Port-injected investigator, strategy-map verifier, pipeline orchestrator, and nightly learner.
- `src/adapters/` & `src/mcp/` — Concrete read-only/mock adapters, Streamable HTTP (`/mcp`, `/join`, `/webhooks/linear`) with extracted helpers/view, and `mcp-stdio` server.

## Security Guardrails

- **Read-only everywhere:** SQL allows only a single `SELECT`/`WITH ... SELECT`; GraphQL blocks `mutation`/`subscription`; admin and subscriptions APIs allow only `GET`/`HEAD`; path traversal and `.env`/`.git` reads are blocked; mutating tools and chained shell commands are blocked.
- **Deterministic RCA invariants:** unverified code locations are programmatically demoted to *suspected*; confidence is forced to `low` when status is `cannot_verify` or `needs_info`; fenced code blocks and unified diffs are stripped before posting.
- **PII & Secret protection:** emails and phone numbers are masked; secret patterns are redacted in outputs and block nightly memory PRs if found.
- **Least-privilege memory bot:** `IsolatedGitHubMemoryWriter` only writes under `knowledge/` on `memory/*` branches and never merges.

## Scripts & CI

- `npm run typecheck` — TypeScript type check (`tsc --noEmit`)
- `npm run build` — Compile to `dist/`
- `npm test` — Run Vitest test suite (11 suites, 47 tests)
- `npm run benchmark` — Run 20-case retrieval benchmark (BM25 vs. Graph+BM25+RRF)
- `npm run setup-demo` — Create synthetic dual-version git repos under `demo-repos/`
- `npm run serve` — Start HTTP server (`/mcp`, `/join`, `/webhooks/linear`, `/health`, `/admin/status`)

GitHub Actions ([`.github/workflows/ci.yml`](./.github/workflows/ci.yml)) runs `typecheck`, `build`, `vitest`, `setup-demo`, and `benchmark` on Node 20 and 22 for every push and PR to `main`.

## Roadmap

- Live adapter for CubeAPM (AWS CloudWatch multi-env Logs adapter is implemented)
- RS256 GitHub App JWT minting for automated `latest`/`stable` repo sync and `memory/*` PR creation
- Ticket attachment screenshot fetching (multimodal vision blocks) and polling/retry worker
- Google OAuth SSO on `/join`
