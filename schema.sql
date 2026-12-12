CREATE EXTENSION IF NOT EXISTS postgis;
CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pg_trgm; -- Useful for fuzzy fallback name matching

CREATE TABLE regions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    osm_id BIGINT UNIQUE,                 -- Link back to OpenStreetMap
    name TEXT NOT NULL,                   -- e.g., "Koregaon Park"
    admin_level INT NOT NULL,             -- e.g., 2=Country, 4=State, 8=City, 10=Neighborhood
    parent_id UUID REFERENCES regions(id),
    
    -- Rich metadata for UI cards & filtering
    metadata JSONB DEFAULT '{}',          -- e.g., {"population": 45000, "city": "Pune"}
    
    -- Spatial Columns (SRID 4326 = standard GPS lat/lng)
    geom GEOMETRY(MultiPolygon, 4326) NOT NULL,
    geom_simplified GEOMETRY(MultiPolygon, 4326), -- Pre-simplified via ST_SimplifyPreserveTopology
    centroid GEOMETRY(Point, 4326) GENERATED ALWAYS AS (ST_Centroid(geom)) STORED,
    
    created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Spatial GIST indexes for instant viewport & intersection queries
CREATE INDEX idx_regions_geom ON regions USING GIST (geom);
CREATE INDEX idx_regions_admin_level ON regions (admin_level);
CREATE INDEX idx_regions_name_trgm ON regions USING GIN (name gin_trgm_ops);

CREATE TABLE region_profiles (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    region_id UUID NOT NULL REFERENCES regions(id) ON DELETE CASCADE,
    
    category TEXT NOT NULL,               -- e.g., 'culture', 'food', 'history', 'economy', 'vibe'
    summary_text TEXT NOT NULL,           -- Human-readable text used to generate the embedding
    source_tags TEXT[],                   -- e.g., ['tree-lined avenues', 'boutique cafes', 'expat hub']
    
    -- Adjust dimension to match your embedding model (e.g., 768 for Gemini text-embedding-004, 1536 for OpenAI)
    embedding VECTOR(768) NOT NULL,
    
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- HNSW index for sub-millisecond approximate nearest neighbor (ANN) vector search
CREATE INDEX idx_profiles_embedding ON region_profiles 
USING hnsw (embedding vector_cosine_ops)
WITH (m = 16, ef_construction = 64);

CREATE INDEX idx_profiles_region_id ON region_profiles (region_id);
