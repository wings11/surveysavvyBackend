-- Core tables
CREATE TABLE IF NOT EXISTS users (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    points INTEGER NOT NULL DEFAULT 0,
    rank_level INTEGER NOT NULL DEFAULT 1,
    active_survey_id UUID, -- FK added after surveys table exists
    last_weekly_purchase_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS surveys (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    owner_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    description TEXT NOT NULL,
    target_url TEXT NOT NULL,
    goal_count INTEGER NOT NULL CHECK (goal_count > 0 AND goal_count <= 3000),
    verified_count INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','COMPLETED','DELETED')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    completed_at TIMESTAMPTZ
);

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.table_constraints 
        WHERE constraint_name='one_active_survey_fk' AND table_name='users'
    ) THEN
        ALTER TABLE users
            ADD CONSTRAINT one_active_survey_fk FOREIGN KEY (active_survey_id) REFERENCES surveys(id);
    END IF;
END$$;

CREATE TABLE IF NOT EXISTS survey_verifications (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    survey_id UUID NOT NULL REFERENCES surveys(id) ON DELETE CASCADE,
    helper_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    world_nullifier_hash TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (survey_id, world_nullifier_hash),
    UNIQUE (survey_id, helper_user_id)
);

CREATE TABLE IF NOT EXISTS helper_points_transactions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    survey_id UUID REFERENCES surveys(id) ON DELETE SET NULL,
    type TEXT NOT NULL, -- HELP | PURCHASE | ADJUSTMENT
    points_awarded INTEGER NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Enforce one HELP award per (user_id, survey_id) via partial unique index
CREATE UNIQUE INDEX IF NOT EXISTS uniq_help_award
    ON helper_points_transactions(user_id, survey_id)
    WHERE type = 'HELP';

CREATE TABLE IF NOT EXISTS point_purchase_orders (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    status TEXT NOT NULL DEFAULT 'PENDING', -- PENDING|COMPLETED|FAILED
    requested_points INTEGER NOT NULL,
    wld_price NUMERIC(18,8) NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    completed_at TIMESTAMPTZ,
    world_tx_hash TEXT
);

-- Indexes
CREATE INDEX IF NOT EXISTS idx_surveys_status ON surveys(status);
CREATE INDEX IF NOT EXISTS idx_surveys_owner ON surveys(owner_user_id);
CREATE INDEX IF NOT EXISTS idx_verifications_helper ON survey_verifications(helper_user_id);
CREATE INDEX IF NOT EXISTS idx_points_user ON helper_points_transactions(user_id);

-- Rank thresholds table (optional seed) could also be static in code
CREATE TABLE IF NOT EXISTS rank_thresholds (
    rank_level INTEGER PRIMARY KEY,
    min_points INTEGER NOT NULL
);

-- Seed rank thresholds (idempotent)
INSERT INTO rank_thresholds(rank_level,min_points) VALUES
 (1,0),
 (2,120),
 (3,360),
 (4,800),
 (5,1600),
 (6,2800),
 (7,4500),
 (8,15000)
ON CONFLICT DO NOTHING;

-- Note: World ID login route currently stores nullifier_hash directly as users.id for simplicity.
-- In production you may want a separate user_identity mapping table instead of overloading primary key.

-- Production identity mapping (add this when migrating to prod-ready auth)
CREATE TABLE IF NOT EXISTS user_identities (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    identity_type TEXT NOT NULL, -- WORLD_ID
    world_nullifier_hash TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE(world_nullifier_hash),
    UNIQUE(user_id, identity_type)
);

-- Short-lived redirect tokens so raw survey URLs aren't enumerable without a verified help action
CREATE TABLE IF NOT EXISTS survey_redirect_tokens (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    survey_id UUID NOT NULL REFERENCES surveys(id) ON DELETE CASCADE,
    helper_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token TEXT NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    used BOOLEAN NOT NULL DEFAULT false,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE(token)
);

CREATE INDEX IF NOT EXISTS idx_redirect_tokens_lookup ON survey_redirect_tokens(token) WHERE used = false;
CREATE INDEX IF NOT EXISTS idx_redirect_tokens_exp ON survey_redirect_tokens(expires_at);

-- Additional performance indexes
CREATE INDEX IF NOT EXISTS idx_surveys_open_order ON surveys(status, created_at);
CREATE INDEX IF NOT EXISTS idx_users_rank_level ON users(rank_level);
