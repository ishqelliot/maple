/**
 * Frozen API + domain contract shared by server and client.
 * This file is owned by the main agent: do not change shapes without coordinating.
 */

export type PlaceKind =
  | "city"
  | "town"
  | "site"
  | "landmark"
  | "region"
  | "archaeological_site"
  | "natural_site"
  | "museum"
  | "other";

export interface SourceRef {
  title: string;
  url: string;
}

export interface PlaceResult {
  /** Stable id: "wd:Q123" or "place:slug". */
  id: string;
  name: string;
  kind: PlaceKind;
  lat: number;
  lng: number;
  country?: string;
  region?: string;
  /** 1-2 sentence neutral description of the place. */
  summary: string;
  /** 1-3 sentences explaining the place's relation to the query. */
  association: string;
  /** 0..1 relevance score. */
  relevance: number;
  tags: string[];
  sources: SourceRef[];
  thumbnailUrl?: string;
}

export interface SearchMeta {
  cached: boolean;
  provider: "gemini" | "openai" | "fixtures";
  mode: "live" | "fixtures";
  tookMs: number;
  /** ISO 8601 timestamp. */
  generatedAt: string;
  /** True when the LLM path failed and a deterministic fallback was used. */
  degraded?: boolean;
}

export interface SearchResponse {
  query: string;
  /** How Maple read the query (1-2 sentences). */
  interpretation: string;
  /** World-relevance narrative (2-4 sentences). */
  summary: string;
  places: PlaceResult[];
  /** Shown only when `places` is empty. */
  suggestions: string[];
  meta: SearchMeta;
}

export interface SearchRequest {
  query: string;
  /** Desired result count; server clamps to 1..10. */
  limit?: number;
}

export interface TopicSummary {
  key: string;
  label: string;
  emoji?: string;
  blurb: string;
}

export interface PlaceProfile {
  category: string;
  text: string;
}

export interface PlaceDetailResponse {
  place: PlaceResult;
  profiles: PlaceProfile[];
  relatedQueries: string[];
}

export interface ApiErrorBody {
  error: {
    code: string;
    message: string;
    details?: unknown;
  };
}

export type HealthStatus = "ok" | "degraded" | "error";

export interface HealthResponse {
  status: HealthStatus;
  version: string;
  checks: Record<string, { status: HealthStatus; detail?: string }>;
}
