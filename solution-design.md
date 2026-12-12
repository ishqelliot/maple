# Maple — Solution Design

> Search like Google, on a globe. A query becomes a short narrative about the world, a handful of specific
> places that genuinely relate to it, and an explanation of *why each place matters to the query*.

**Status:** v1 design, owned by the main agent.
**Inputs:** `requirement.md`, `schema.sql`.
**Deployment target:** Vercel (free tier) + Supabase Postgres (free tier, PostGIS + pgvector).

---

## 1. Product definition

### 1.1 The problem with "map search"

Normal map search answers *"where is X?"*. Maple answers *"where in the world does X come from, and where did it
matter?"* For a generic query such as **potatoes**, the useful answer is not every supermarket — it is a small,
niche set of places: the Andean highlands where it was domesticated, Chiloé where a distinct lineage evolved, and
Ireland where a single cultivar's failure changed history.

### 1.2 Core user journey

1. The user types a free-form query (`potatoes`, `fossil`, `the silk road`, `jazz`).
2. Maple interprets the query (literal meaning + historical/cultural angle) and writes a 2–4 sentence
   *world-relevance* summary.
3. Maple identifies **1–7 specific places** worldwide (not generic regions when a site exists), scores them, and
   returns a per-place association explanation grounded in curated/encyclopedic sources.
4. The globe highlights every identified place. The view fits the result set; the globe can rotate.
5. Clicking a marker or result card opens an expanding detail panel: the place's relation to the query, its
   summary, tags, and sources. Selecting a place flies the camera to it.
6. Queries with no credible place relation return a graceful "nothing definitive — try X" state instead of
   hallucinated relevance.

### 1.3 Non-goals for v1

- Turn-by-turn navigation, routing, or local business search.
- User accounts, saved boards, or social features.
- Real-time ingestion of the whole planet. v1 ships a curated, verifiable dataset plus an ingestion pipeline that
  can grow it.
- Streaming token-by-token responses (a fast cached JSON response is enough; SSE is a later enhancement).

---

## 2. Architecture

```
┌──────────────────────────────────────────────────────────────────────────────┐
│  Browser — Next.js 16 App Router (React 19, Tailwind 4)                      │
│  Search bar · MapLibre GL globe · result cards · place detail drawer         │
└───────────────────────────────┬──────────────────────────────────────────────┘
                                │ POST /api/search · GET /api/places/:id
┌───────────────────────────────▼──────────────────────────────────────────────┐
│  Next.js server (Vercel functions)                                           │
│                                                                              │
│  Search pipeline                                                             │
│   1. normalize + cache lookup ───────────────► search_cache (Postgres)       │
│   2. planner (LLM or fixture rules) ─────────► angles, hints, summary seed   │
│   3. retrieval                                                                │
│        a. curated topic ↔ place links ───────► place_topics                   │
│        b. full-text / trigram search ────────► places (tsvector, pg_trgm)     │
│        c. semantic ANN search ───────────────► place_profiles / region_profiles│
│        d. optional live geocoding ───────────► Nominatim / Wikidata (later)   │
│   4. rank, de-duplicate, diversify, cap at N                                 │
│   5. explainer (LLM or deterministic) ───────► summary + per-place reason     │
│   6. write cache, return JSON                                                │
└───────────────────────────────┬──────────────────────────────────────────────┘
                                │ postgres.js (DATABASE_URL, pooled)
┌───────────────────────────────▼──────────────────────────────────────────────┐
│  Supabase Postgres                                                           │
│  PostGIS · pgvector · pg_trgm                                                │
│  regions + region_profiles (schema.sql)                                      │
│  places · place_profiles · place_topics · search_cache · ingestion_runs      │
└──────────────────────────────────────────────────────────────────────────────┘
```

### 2.1 Stack choices and why

| Concern            | Choice                                                                 | Rationale                                                                 |
| ------------------ | ---------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| Framework          | Next.js 16 App Router                                                  | One deployable on Vercel, server routes + UI, free tier.                  |
| Language           | TypeScript strict                                                      | Shared contract across 4 parallel workstreams.                            |
| Styling            | Tailwind CSS 4                                                         | Fast, no runtime CSS-in-JS.                                               |
| Globe              | MapLibre GL JS 6, `projection: globe`                                  | Open-source, no API key, vector tiles + globe, custom DOM markers.        |
| Basemap            | OpenFreeMap (`https://tiles.openfreemap.org/styles/dark`)              | Free, keyless, production-usable. Overridable via env.                    |
| Database           | Supabase Postgres + PostGIS + pgvector                                 | Already provisioned by `schema.sql`; spatial + semantic in one store.     |
| DB client          | `postgres` (postgres.js), prepared statements off for the pooler       | Tiny, fast, parameterized SQL, works with Supabase transaction pooler.    |
| Validation         | Zod                                                                    | One schema for request body + env validation.                             |
| LLM                | Google Gemini free tier (`gemini-2.5-flash`), OpenAI optional          | Free-tier friendly; adapter interface avoids lock-in.                     |
| Embeddings         | Gemini `text-embedding-004` (768-d) / OpenAI `text-embedding-3-small`  | Matches `VECTOR(768)` in `schema.sql`; OpenAI supports `dimensions: 768`. |
| Tests              | Vitest (unit) + Playwright (API + E2E)                                 | Fast, no extra infrastructure.                                            |
| CI                 | GitHub Actions                                                         | Lint, typecheck, unit, build, E2E in fixture mode.                        |

### 2.2 Zero-secret demo mode (critical)

The app must run end-to-end with **no API keys and no database**. `SEARCH_PROVIDER=auto` resolves to `fixtures`
when no key exists; a missing `DATABASE_URL` resolves to the in-process fixture repository. In this mode the full
UI, API contract, ranking, explanations, and tests work against `data/fixtures/*.json`. Live mode is an env change,
not a rewrite. This keeps CI deterministic and lets anyone clone-and-run.

---

## 3. Data model

`schema.sql` is applied verbatim as migration `0001_init.sql` (regions + region_profiles). v1 adds three layers:

### 3.1 `places` — specific, point-level entities

`regions` stay for area-level context (city/neighborhood). `places` are the product's core: a named site, city,
landmark, or archaeological/natural site with coordinates.

```sql
CREATE TABLE places (
  id TEXT PRIMARY KEY,                      -- stable external id: 'wd:Q123' or 'place:slug'
  wikidata_id TEXT UNIQUE,
  osm_id BIGINT UNIQUE,
  name TEXT NOT NULL,
  name_normalized TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'other',      -- city | site | landmark | region | archaeological_site | natural_site | museum | other
  summary TEXT NOT NULL DEFAULT '',
  lat DOUBLE PRECISION NOT NULL,
  lng DOUBLE PRECISION NOT NULL,
  geom GEOMETRY(Point, 4326) GENERATED ALWAYS AS (ST_SetSRID(ST_MakePoint(lng, lat), 4326)) STORED,
  country TEXT,
  region TEXT,
  notability REAL NOT NULL DEFAULT 0,      -- 0..1 editorial/encyclopedic prominence
  wikipedia_url TEXT,
  thumbnail_url TEXT,
  tags TEXT[] NOT NULL DEFAULT '{}',
  metadata JSONB NOT NULL DEFAULT '{}',
  search_vector tsvector GENERATED ALWAYS AS (
    to_tsvector('simple', coalesce(name, '') || ' ' || coalesce(summary, ''))
  ) STORED,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- GIST(geom), GIN(search_vector), GIN(name gin_trgm_ops), GIN(tags)
```

### 3.2 `place_profiles` + `place_topics` — semantic and curated relevance

`place_profiles` mirrors `region_profiles`: category-tagged summary text + 768-d embedding + HNSW ANN index.
`place_topics` is the editorial backbone that makes generic queries excellent: it maps a topic key
(`potatoes`, `fossils`, `jazz`, …) to a place with a hand-written, sourced association and weight.

```sql
CREATE TABLE place_profiles (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  place_id TEXT NOT NULL REFERENCES places(id) ON DELETE CASCADE,
  category TEXT NOT NULL DEFAULT 'overview',
  summary_text TEXT NOT NULL,
  source_tags TEXT[] NOT NULL DEFAULT '{}',
  embedding VECTOR(768) NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_place_profiles_embedding ON place_profiles
  USING hnsw (embedding vector_cosine_ops) WITH (m = 16, ef_construction = 64);

CREATE TABLE place_topics (
  place_id TEXT NOT NULL REFERENCES places(id) ON DELETE CASCADE,
  topic_key TEXT NOT NULL,                 -- normalized, e.g. 'potatoes'
  topic_label TEXT NOT NULL,               -- display, e.g. 'Potatoes'
  association TEXT NOT NULL,               -- 2–4 grounded sentences: why this place matters for the topic
  weight REAL NOT NULL DEFAULT 0.5,        -- 0..1 editorial confidence
  source_url TEXT,
  PRIMARY KEY (place_id, topic_key)
);
```

### 3.3 `search_cache` + `ingestion_runs`

```sql
CREATE TABLE search_cache (
  query_hash TEXT PRIMARY KEY,             -- sha256(normalizedQuery|limit|providerMode)
  query TEXT NOT NULL,
  result JSONB NOT NULL,
  provider TEXT NOT NULL,
  mode TEXT NOT NULL,                      -- live | fixtures
  hits INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE ingestion_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  source TEXT NOT NULL,
  status TEXT NOT NULL,                    -- running | success | failed
  stats JSONB NOT NULL DEFAULT '{}',
  error TEXT,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ
);
```

**RLS:** public (`anon`) may `SELECT` `places`, `place_profiles`, `place_topics`, `regions`, `region_profiles`.
No public writes. `search_cache` and `ingestion_runs` are server-only (RLS enabled, no policies; service role
bypasses). All server writes use `DATABASE_URL`/service role and never reach the browser.

---

## 4. Search pipeline

### 4.1 Stages

1. **Normalize & validate.** Trim, collapse whitespace, strip control chars, collapse punctuation, cap 160 chars.
   Zod validates `{ query: string(1..160), limit?: int 1..10 }`. Build `queryHash = sha256(normalized|limit|mode)`.
2. **Cache lookup.** `search_cache` when DB-backed; bounded LRU when fixture-backed. Default TTL 24 h
   (`SEARCH_CACHE_TTL_SECONDS`). Cache hits increment `hits` and return with `meta.cached = true`.
3. **Plan.** `LlmProvider.plan(query)` returns a `SearchPlan`: interpretation, 1–4 retrieval angles (label,
   search text, weight), place hints, and a topic hypothesis. In fixture mode, synonym matching against
   `data/fixtures/topics.json` produces the same shape. LLM output is schema-validated; on malformed output,
   fall back to the deterministic planner.
4. **Retrieve candidates** (each capped, deduped by `wikidata_id`/normalized name):
   - **Curated:** exact topic key/synonym match in `place_topics` (weight 1.0).
   - **Lexical:** Postgres FTS (`websearch_to_tsquery`) + trigram similarity on `places.name/summary` for the query
     and each angle.
   - **Semantic:** embed query + top angles → cosine ANN over `place_profiles`, falling back to
     `region_profiles` (centroid → synthetic region candidate) when place coverage is thin.
   - **Hints:** direct name match for planner place hints.
   - Fixture mode performs the equivalent using token overlap, topic links, tags, and summary text.
5. **Rank & select.**
   `score = 0.45·topic + 0.25·semantic + 0.15·lexical + 0.10·notability + 0.05·hint`
   (weights in `src/server/search/weights.ts`, env-overridable later). Drop `< 0.35`; apply diversity: at most 2
   places per country and a proximity penalty for places < 150 km apart unless both are top-2; cap at
   `limit ?? 6`. Guarantee at least 1 result for strong topic matches, return empty (with guidance) otherwise.
6. **Explain.** `LlmProvider.explain()` receives the query, interpretation, and **only** retrieved places with
   their grounded snippets/associations/sources. It returns the world-relevance summary plus one association per
   place. Rules: no invented facts, respect source snippets, 1–3 sentences per place. Fixture mode uses curated
   `place_topics.association` text and a template summary.
7. **Persist & return.** Write cache (skip on generated error), attach `meta` (cached, provider, mode, tookMs,
   generatedAt, degraded), log only timings/counts.

### 4.2 Failure behavior

| Failure                        | Behavior                                                                 |
| ------------------------------ | ------------------------------------------------------------------------ |
| LLM key missing                | Fixture/deterministic planner + explainer (`provider: "fixtures"`).      |
| LLM timeout/rate limit         | Retry once with jitter; then deterministic fallback, `meta.degraded: true`. |
| DB unavailable                 | Fixture repository (read-only); log warning, `meta.mode: "fixtures"`.    |
| Embeddings unavailable         | Skip semantic channel; lexical + curated channels still work.            |
| No credible results            | `200` with `places: []`, explanatory summary + suggestions; never 500.   |
| Invalid request                | `400` with `{ error: { code, message } }`.                               |
| Too many requests              | `429` in-memory token bucket (20/min/IP); Upstash is the production upgrade. |

### 4.3 Cost & latency

- Two LLM calls per uncached query; embeddings only for query planning (3 short strings) or at ingest.
- Prompt budget: candidate context capped at ~6 × 120 words; hard timeout 12 s per provider call.
- Cache makes repeat demo queries near-instant. Target p50 < 3 s cold, < 100 ms warm.
- No server-side storage of raw IPs; rate-limit keys are hashed with a rotating salt.

---

## 5. API contract (frozen — all agents code against this)

### 5.1 Shared types — `src/types/api.ts` (owned by main agent)

```ts
export type PlaceKind =
  | "city" | "town" | "site" | "landmark" | "region"
  | "archaeological_site" | "natural_site" | "museum" | "other";

export interface SourceRef { title: string; url: string }

export interface PlaceResult {
  id: string;                 // stable: "wd:Q123" | "place:slug"
  name: string;
  kind: PlaceKind;
  lat: number;
  lng: number;
  country?: string;
  region?: string;
  summary: string;            // 1–2 sentence neutral description
  association: string;        // 1–3 sentences: relation to the query
  relevance: number;          // 0..1
  tags: string[];
  sources: SourceRef[];
  thumbnailUrl?: string;
}

export interface SearchMeta {
  cached: boolean;
  provider: "gemini" | "openai" | "fixtures";
  mode: "live" | "fixtures";
  tookMs: number;
  generatedAt: string;        // ISO 8601
  degraded?: boolean;
}

export interface SearchResponse {
  query: string;
  interpretation: string;     // how Maple read the query (1–2 sentences)
  summary: string;            // world-relevance narrative (2–4 sentences)
  places: PlaceResult[];
  suggestions: string[];      // shown only when places is empty
  meta: SearchMeta;
}

export interface SearchRequest { query: string; limit?: number }

export interface TopicSummary {
  key: string; label: string; emoji?: string; blurb: string;
}

export interface PlaceDetailResponse {
  place: PlaceResult;
  profiles: { category: string; text: string }[];
  relatedQueries: string[];
}

export interface ApiErrorBody {
  error: { code: string; message: string; details?: unknown };
}
```

### 5.2 Endpoints

| Method | Path                | Request                  | Success                        | Errors                    |
| ------ | ------------------- | ------------------------ | ------------------------------ | ------------------------- |
| POST   | `/api/search`       | `SearchRequest`          | `200 SearchResponse`           | 400, 405, 429, 500        |
| GET    | `/api/places/:id`   | URL-encoded place id     | `200 PlaceDetailResponse`      | 404, 500                  |
| GET    | `/api/topics`       | —                        | `200 { topics: TopicSummary[] }` | 500                     |
| GET    | `/api/health`       | —                        | `200 { status, checks, version }` | 500                    |

Headers: `Cache-Control: no-store` on search; `Content-Type: application/json; charset=utf-8`. Search responses
include `meta.tookMs`. IDs may contain `:` and are URL-encoded by the client.

---

## 6. Frontend design

### 6.1 Layout

- **Full-viewport globe** (MapLibre, dark OpenFreeMap style, globe projection, subtle auto-rotate until first
  interaction; disabled under `prefers-reduced-motion`).
- **Top-center floating search bar** with wordmark, example chips (`Potatoes`, `Fossil`, `Coffee`, `Silk`), and a
  clear button. Mobile: full-width bar.
- **Narrative card** (top-left desktop, below search on mobile): interpretation + summary + result count.
- **Result rail** (left desktop / bottom sheet mobile): numbered place cards with relevance meter, kind badge,
  coordinates; hover highlights the marker; click selects.
- **Detail drawer** (right desktop / full bottom sheet mobile): large association text, summaries, tags, sources,
  "Fly to place". Closable via Esc, close button, backdrop.
- **States:** idle intro, staged loading ("Interpreting… → Finding places… → Writing the story…"), empty with
  suggestions, error with retry, no-WebGL fallback (results still usable as a list).

### 6.2 Interaction rules

- Selecting a place: fly camera, enlarge marker, open drawer, update URL hash? (not required).
- Search aborts any in-flight request; entering a new query clears old selection.
- Markers are DOM elements with accessible labels; cards are `<button>`s; drawer is a labelled dialog; `aria-live`
  announces result counts.
- Auto-fit `LngLatBounds` of results with padding, max zoom ~5; single result zooms ~4.5 and opens the drawer.
- Dark visual language: deep navy/space background, warm maple-orange accent `#e07a3f`, glass panels, generous
  radii, subtle motion. No heavy UI kit; Tailwind + a few custom primitives.
- Fonts: system UI stack (no build-time font downloads).

### 6.3 Client data flow

`src/lib/api-client.ts` wraps `fetch` with typed helpers, abort support, and error normalization.
`useSearch` hook owns state machine: `idle | loading | success | empty | error`; stores up to 5 recent searches in
`localStorage`. Detail drawer fetches `/api/places/:id` on demand with the search result as immediate fallback.

### 6.4 Stable test hooks (frozen for Agent D)

`data-testid` attributes: `search-input`, `search-submit`, `topic-chip` (+ `data-topic-key=`),
`query-summary`, `results-panel`, `result-card` (+ `data-place-id=`), `map-marker` (+ `data-place-id=`),
`place-drawer`, `place-drawer-title`, `place-association`, `loading-state`, `empty-state`, `error-state`.


---

## 7. Fixture dataset & ingestion

### 7.1 Curated fixtures (source of truth for demo/tests)

`data/fixtures/topics.json` + `data/fixtures/places.json`. Topics for v1: **potatoes, fossils, coffee, silk, tea,
chocolate, jazz, rubber** (8 topics), 4–6 places each, ~30 unique places. Every place has real coordinates, a
2-sentence neutral summary, optional Wikidata ID/Wikipedia URL, and per-topic associations with a weight and
source URL. Fixture JSON is the single source for: offline API mode, Playwright tests, and `db:seed`.

Two files, each validated by a script/test:

```jsonc
// data/fixtures/topics.json
{
  "version": 1,
  "topics": [{
    "key": "potatoes", "label": "Potatoes", "emoji": "🥔",
    "blurb": "From Andean domestication to the Irish famine",
    "synonyms": ["potato", "spud", "tuber", "solanum tuberosum"],
    "summary": "…world-relevance template used when no LLM is configured…",
    "placeIds": ["place:moray", "place:chiloe"]
  }]
}

// data/fixtures/places.json
{
  "version": 1,
  "places": [{
    "id": "place:moray", "wikidataId": "Q…", "name": "Moray",
    "kind": "archaeological_site", "lat": -13.33, "lng": -72.19,
    "country": "Peru", "region": "Cusco",
    "summary": "…", "wikipediaUrl": "https://en.wikipedia.org/wiki/Moray_(Inca_ruin)",
    "thumbnailUrl": null, "tags": ["inca", "agriculture"], "notability": 0.72,
    "associations": {
      "potatoes": { "text": "…", "score": 0.93, "sourceUrl": "…" }
    }
  }]
}
```

### 7.2 Seeding and growth

- `scripts/ingest/seed.ts` — upsert fixtures into `places`/`place_topics`; create `place_profiles` with
  embeddings when an embedding provider is configured.
- `scripts/ingest/seed-sql.ts` — emit `supabase/seed.sql` (idempotent `ON CONFLICT`) for the Supabase SQL editor,
  so the demo DB can be populated without local credentials.
- `scripts/ingest/wikidata.ts` — optional enrichment: fetch summaries/coords by Wikidata ID, update rows, record
  an `ingestion_runs` row. Rate-limited, resumable, no full-planet dump.
- `scripts/ingest/nominatim.ts` — optional geocoding helper for adding new places (1 req/s User-Agent header).
- `scripts/verify-db.ts` — asserts extensions, tables, indexes, and non-empty fixtures.

Live web search (Nominatim/Wikidata query at request time) is deliberately deferred: curated + LLM reasoning gives
better precision for obscure associations and avoids free-tier rate-limit failures during demos. The repository
interface and `place_topics` are the seams where it lands next.

---

## 8. Repository layout & ownership

```
maple/
├── requirement.md / schema.sql / solution-design.md     # main
├── package.json, tsconfig.json, next.config.ts          # main
├── postcss.config.mjs, eslint.config.mjs, .gitignore    # main
├── .env.example, src/types/*.ts                         # main
├── data/fixtures/*.json                                 # Agent A
├── supabase/migrations/*.sql, supabase/seed.sql          # Agent A
├── scripts/ingest/*.ts, scripts/verify-db.ts             # Agent A
├── src/server/**                                        # Agent B
├── src/app/api/**                                       # Agent B
├── src/app/{layout,page}.tsx, src/app/globals.css        # Agent C
├── src/components/**, src/hooks/**, src/lib/api-client.ts# Agent C
├── tests/e2e/**  playwright.config.ts                    # Agent D
├── .github/workflows/ci.yml, vercel.json                 # Agent D
├── docs/**, README.md                                    # Agent D
└── integration, fixes, final verification               # main
```

Rules for parallel work: only edit owned paths; never edit `package.json` (main pre-installs all deps); never run
`git commit`; do not delete another agent's files; shared contract lives in `src/types/api.ts` and this document.

---

## 9. Environment variables

| Variable                       | Required | Default                                   | Purpose                                             |
| ------------------------------ | -------- | ----------------------------------------- | --------------------------------------------------- |
| `DATABASE_URL`                 | no       | —                                         | Supabase pooled Postgres URL; absent → fixtures.     |
| `SUPABASE_URL`                 | no       | —                                         | Reserved for storage/auth.                           |
| `SUPABASE_SERVICE_ROLE_KEY`    | no       | —                                         | Server-only Supabase access (not sent to client).    |
| `SEARCH_PROVIDER`              | no       | `auto`                                    | `auto \| gemini \| openai \| fixtures`.              |
| `GEMINI_API_KEY`               | no       | —                                         | Enables Gemini planner/explainer/embeddings.         |
| `OPENAI_API_KEY`               | no       | —                                         | Enables OpenAI fallback.                             |
| `GEMINI_MODEL`                 | no       | `gemini-2.5-flash`                        | Planner/explainer model.                             |
| `GEMINI_EMBEDDING_MODEL`       | no       | `text-embedding-004`                      | 768-d embeddings.                                    |
| `EMBEDDING_PROVIDER`           | no       | `auto`                                    | `auto \| gemini \| openai \| none`.                  |
| `SEARCH_CACHE_TTL_SECONDS`     | no       | `86400`                                   | Search cache lifetime.                               |
| `SEARCH_RESULT_LIMIT`          | no       | `6`                                       | Hard cap (≤10).                                      |
| `NEXT_PUBLIC_MAP_STYLE_URL`    | no       | `https://tiles.openfreemap.org/styles/dark`| MapLibre style.                                     |
| `RATE_LIMIT_PER_MINUTE`        | no       | `20`                                      | In-memory per-IP search limit.                       |

`.env.example` documents these with safe defaults; no secret is required to run `npm run dev`.

---

## 10. Testing & quality gates

- **Unit (Vitest):** normalization/hash, planner fixture matching, scoring thresholds, diversity cap, cache TTL,
  provider fallback, API response shape, ID handling.
- **API/E2E (Playwright):** fixture mode, no DB. Search `potatoes` → 200, 4–7 places, non-empty associations,
  coordinates valid; `GET /api/places/:id` for a returned id; unknown query → empty + suggestions; invalid body →
  400; topics endpoint returns 8; UI search → result cards → click → drawer with association; mobile viewport
  smoke; no console errors (allow tile network warnings).
- **Static gates:** `tsc --noEmit`, ESLint, `next build`.
- **CI:** install → lint → typecheck → unit → build → Playwright (starts `next dev`/`next start` in fixtures mode).
- **Manual acceptance:** globe renders, markers pulse, camera fits results, potato query shows Andean + Irish
  places with grounded explanations, refresh query is cached (`meta.cached`), zero-key boot works.

---

## 11. Deployment (free tier)

1. Create a Supabase project; run `supabase/migrations/0001_init.sql`, `0002_places.sql`, `0003_topics_cache.sql`,
   then `supabase/seed.sql` in the SQL editor. Confirm PostGIS/pgvector/pg_trgm are enabled.
2. Optional: set `GEMINI_API_KEY` (free tier) for LLM narration; otherwise fixtures narrate.
3. Import the repo into Vercel; framework preset Next.js; add env vars from §9 (`DATABASE_URL` recommended).
4. Deploy. Vercel runs `next build`; API routes use the Node runtime (required by `postgres`).
5. Post-deploy: `GET /api/health`, search `potatoes`, confirm `meta.mode` and cache behavior.
6. Free-tier realities: Supabase pauses inactive projects (first request will be slow); Gemini has request quotas;
   in-memory rate limits are per-instance (upgrade to Upstash for strict limits); keep `search_cache` warm with an
   optional Vercel Cron hitting a cached query.

---

## 12. Work breakdown — 4 subagents + main orchestration

All agents work in parallel against this design + `src/types/api.ts`. Main scaffolds root config/deps first, then
integrates and verifies.

| # | Agent | Scope | Deliverables | Depends on |
| - | ----- | ----- | ------------ | ---------- |
| 1 | **Data & Ingestion** | `data/fixtures/**`, `supabase/migrations/0002*.sql`, `0003*.sql`, `supabase/seed.sql`, `scripts/ingest/**`, `scripts/verify-db.ts` | Curated 8-topic dataset with real coords/sources; idempotent migrations + seed; embedding-aware seeding; DB verification script | `schema.sql`, this doc |
| 2 | **Backend** | `src/server/**`, `src/app/api/**`, unit tests under `src/server/**/__tests__` | Zod config, repository (Postgres + fixtures), Gemini/OpenAI/fixture providers, pipeline (plan→retrieve→rank→explain), cache, rate limit, 4 endpoints, unit tests | shared types, fixtures (A), scaffold |
| 3 | **Frontend** | `src/app/{layout,page}.tsx`, `globals.css`, `src/components/**`, `src/hooks/**`, `src/lib/api-client.ts` | Globe with markers/fit/fly, search experience, narrative card, result rail, detail drawer, states, responsive, a11y | shared types, API contract (B) |
| 4 | **QA / Docs / Deploy** | `tests/e2e/**`, `playwright.config.ts`, `.github/workflows/ci.yml`, `vercel.json`, `docs/**`, `README.md` | Playwright API/UI suite in fixture mode, CI pipeline, deployment/data/API docs, root README | contract, scaffold (runs after code lands) |
| — | **Main (orchestrator)** | design, scaffold, types, integration, final build/tests | `solution-design.md`, runnable root, integrated repo, final verification | all |

### 12.1 Agent acceptance criteria

- **A:** fixture JSON validates (schema script), every topic has 4–6 places with unique IDs, every association has
  text + score + source; migrations apply cleanly on a fresh Postgres with `schema.sql`; `seed.sql` is idempotent;
  scripts compile under `tsx` and fail with actionable errors when env is missing.
- **B:** all endpoints match §5 exactly; fixtures mode works with no env; Postgres mode isolated behind a
  repository interface; deterministic ranking tests pass; LLM output is schema-validated with fallback; no secret
  or DB client imported into client components; `tsc` clean for its files.
- **C:** app renders and searches in fixtures mode; markers correspond 1:1 to results; selecting/flying/opening
  drawer works; loading/empty/error states; mobile responsive; keyboard accessible; no `any` in public props;
  visual polish per §6; uses only `@/types` + `/api` contract.
- **D:** Playwright suite passes against fixtures with zero secrets; CI mirrors local gates; README takes a new
  developer from clone → run → test → deploy; docs reflect actual env vars and migrations.

### 12.2 Orchestration flow

1. Main writes design + shared types + scaffold, installs deps, initializes git baseline.
2. Main dispatches A, B, C in parallel; D also starts on docs/CI/test scaffolding against the frozen contract.
3. Main monitors results, resolves cross-boundary integration issues, asks agents for targeted fixes, and keeps
   the contract stable.
4. Main runs lint → typecheck → unit → build → E2E, fixes or delegates failures, then performs the acceptance pass.
5. Final report: what was built, how to run it, how to deploy, known limitations.

---

## 13. Risks & mitigations

| Risk | Mitigation |
| ---- | ---------- |
| LLM hallucinated place associations | Curated `place_topics` grounding; explainer only sees retrieved snippets; sources displayed. |
| Generic query yields too many places | Weighted scoring + country/proximity diversity + hard cap 6. |
| Parallel agents conflict | Disjoint file ownership, frozen contract, no shared-file edits, no agent commits. |
| Free-tier cold starts / quotas | Fixture fallback, 24 h cache, 2-call pipeline, 12 s timeouts. |
| WebGL unavailable (some browsers/CI) | List UI remains fully functional; map is progressive enhancement. |
| Map tiles blocked/slow | Markers and camera math don't depend on tiles; style URL configurable. |
| Supabase pooler + postgres.js | `prepare: false`, single shared client, `max` pool size tuned for serverless. |
| Scope creep (accounts, live crawling) | Explicit non-goals; seams documented for v2. |

---

## 14. Definition of done (v1)

- `npm run dev` works with **no env file** and demos all 8 topics.
- `npm run build`, `npm run typecheck`, `npm run test`, `npm run test:e2e` pass.
- Search returns 1–7 highlighted places with grounded per-place associations, world summary, and meta.
- Globe highlights all results, fits the view, and clicking a place opens the detailed association panel.
- Postgres schema + seed are reproducible; live LLM mode is a documented env flip.
- README + docs explain architecture, data, API, and deployment on free tiers.
