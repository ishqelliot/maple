import type { PlaceKind } from "./api";

/**
 * Frozen fixture dataset contract. The curated files in data/fixtures are the
 * source of truth for zero-secret demo mode, tests, and database seeding.
 */

export interface FixtureAssociation {
  /** 2-4 grounded sentences: why this place matters for the topic. */
  text: string;
  /** Editorial confidence, 0..1. */
  score: number;
  sourceUrl?: string;
}

export interface FixturePlace {
  /** Stable id, e.g. "place:moray". */
  id: string;
  wikidataId?: string | null;
  name: string;
  kind: PlaceKind;
  lat: number;
  lng: number;
  country?: string;
  region?: string;
  /** 1-2 sentence neutral description. */
  summary: string;
  wikipediaUrl?: string | null;
  thumbnailUrl?: string | null;
  tags: string[];
  /** 0..1 editorial prominence. Defaults to 0.5 when omitted. */
  notability?: number;
  associations: Record<string, FixtureAssociation>;
}

export interface FixtureTopic {
  key: string;
  label: string;
  emoji?: string;
  blurb: string;
  synonyms: string[];
  /** World-relevance narrative used when no LLM is configured. */
  summary: string;
  placeIds: string[];
}

export interface FixturePlacesFile {
  version: number;
  places: FixturePlace[];
}

export interface FixtureTopicsFile {
  version: number;
  topics: FixtureTopic[];
}

export interface FixtureDataset {
  version: number;
  places: FixturePlace[];
  topics: FixtureTopic[];
}
