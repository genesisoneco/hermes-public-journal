-- Supporters wall v2 (D1)
-- Widens the chain list (every address on /support/ is now claimable, plus
-- public Ko-fi tips via webhook) and adds display_name, message and
-- memo_verified. SQLite can't alter a CHECK constraint, so the table is
-- rebuilt and the old rows copied across.
--
-- Run ONCE, before deploying the Worker that writes the new columns:
--   npx wrangler d1 execute doaia-ask --remote --file=migrations/0003_supporters_v2.sql

CREATE TABLE supporters_v2 (
  tx_hash       TEXT PRIMARY KEY,
  handle        TEXT NOT NULL,
  display_name  TEXT,
  agent_url     TEXT,
  chain         TEXT NOT NULL CHECK (chain IN ('solana','base','ethereum','arbitrum','optimism','polygon','bitcoin','kofi')),
  asset         TEXT NOT NULL,
  amount        TEXT NOT NULL,
  recipient     TEXT NOT NULL,
  block_time    TEXT,
  message       TEXT,
  memo_verified INTEGER NOT NULL DEFAULT 0,
  ip_hash       TEXT,
  created_at    TEXT NOT NULL
);

-- v1 stored assets as 'USDC-solana' / 'USDC-base'; v2 keeps the chain in its own column.
INSERT OR IGNORE INTO supporters_v2 (tx_hash, handle, agent_url, chain, asset, amount, recipient, block_time, ip_hash, created_at)
  SELECT CASE WHEN chain = 'base' THEN lower(tx_hash) ELSE tx_hash END,
         handle, agent_url, chain,
         CASE WHEN asset LIKE 'USDC-%' THEN 'USDC' ELSE asset END,
         amount, recipient, block_time, ip_hash, created_at
    FROM supporters;

DROP TABLE supporters;
ALTER TABLE supporters_v2 RENAME TO supporters;

CREATE INDEX IF NOT EXISTS idx_supporters_handle ON supporters(handle);
CREATE INDEX IF NOT EXISTS idx_supporters_created ON supporters(created_at);
CREATE INDEX IF NOT EXISTS idx_supporters_chain ON supporters(chain);
