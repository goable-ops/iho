-- Apply only to dedicated Iho resource sales D1 database, never an intake database.
CREATE TABLE IF NOT EXISTS rauemi_orders (
 session_id TEXT PRIMARY KEY,
 payment_intent TEXT NOT NULL UNIQUE,
 token_hash TEXT NOT NULL UNIQUE,
 delivery_id TEXT NOT NULL UNIQUE,
 created_at INTEGER NOT NULL,
 sent_at INTEGER,
 lease_until INTEGER
);
CREATE TABLE IF NOT EXISTS rauemi_revocations (
 payment_intent TEXT PRIMARY KEY
);
