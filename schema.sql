CREATE TABLE IF NOT EXISTS counters (
  counter_id BIGINT PRIMARY KEY,
  value BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS effects (
  effect_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  request_id TEXT NOT NULL,
  counter_id BIGINT NOT NULL,
  amount BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS completions (
  request_id TEXT PRIMARY KEY,
  payload_hash TEXT NOT NULL,
  result JSONB,
  completed_at TIMESTAMPTZ
);

INSERT INTO counters (counter_id, value)
VALUES (1, 0)
ON CONFLICT (counter_id) DO NOTHING;
