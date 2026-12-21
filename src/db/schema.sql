CREATE TABLE IF NOT EXISTS swarms (
  id             TEXT PRIMARY KEY,
  goal           TEXT NOT NULL,
  preset_name    TEXT NOT NULL,
  repo_root      TEXT NOT NULL,
  base_commit    TEXT NOT NULL,
  status         TEXT NOT NULL DEFAULT 'ACTIVE'
                 CHECK (status IN ('ACTIVE', 'COMPLETED', 'HALTED', 'FAILED')),
  halted_reason  TEXT,
  config_json    TEXT,
  archived_at    TEXT,
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS members (
  swarm_id       TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE,
  member_id      TEXT NOT NULL,
  role           TEXT NOT NULL CHECK (role IN ('coordinator', 'worker', 'verifier')),
  driver         TEXT NOT NULL CHECK (driver IN ('agy', 'claude', 'codex')),
  model          TEXT,
  effort         TEXT CHECK (effort IS NULL OR effort IN ('none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent')),
  mode           TEXT NOT NULL CHECK (mode IN ('write', 'readonly', 'verify')),
  status         TEXT NOT NULL DEFAULT 'waiting'
                 CHECK (status IN ('waiting', 'working', 'stopped', 'error')),
  session_id     TEXT,
  worktree_path  TEXT,
  branch_name    TEXT,
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (swarm_id, member_id)
);

CREATE TABLE IF NOT EXISTS board_events (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  swarm_id       TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE,
  sender_id      TEXT NOT NULL,
  target_id      TEXT,
  event_type     TEXT NOT NULL CHECK (event_type IN (
                   'message',
                   'blind_draft',
                   'blind_revealed',
                   'user_feedback',
                   'verdict_cast',
                   'member_switched',
                   'swarm_halted'
                 )),
  stage          TEXT NOT NULL DEFAULT 'default',
  round          INTEGER NOT NULL DEFAULT 1 CHECK (round >= 1),
  blind_group    TEXT,
  blind_locked   INTEGER NOT NULL DEFAULT 0 CHECK (blind_locked IN (0, 1)),
  payload_json   TEXT NOT NULL,
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK (event_type != 'blind_draft' OR blind_group IS NOT NULL)
);

CREATE TABLE IF NOT EXISTS audit_verdicts (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  swarm_id         TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE,
  stage            TEXT NOT NULL,
  round            INTEGER NOT NULL CHECK (round >= 1),
  reviewer_id      TEXT NOT NULL,
  target_member_id TEXT NOT NULL,
  verdict          TEXT NOT NULL CHECK (verdict IN ('ACCEPT_FIX', 'REJECT_OVERENGINEERING', 'DEFER', 'APPROVE')),
  reason           TEXT NOT NULL CHECK (length(trim(reason)) > 0),
  finding_ref      TEXT,
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_board_events_swarm_seq
  ON board_events (swarm_id, id);

CREATE INDEX IF NOT EXISTS idx_board_events_blind_group
  ON board_events (swarm_id, blind_group, blind_locked);

CREATE UNIQUE INDEX IF NOT EXISTS uq_blind_draft_member
  ON board_events (swarm_id, blind_group, sender_id)
  WHERE event_type = 'blind_draft';

CREATE TABLE IF NOT EXISTS run_usage (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  swarm_id              TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE,
  member_id             TEXT NOT NULL,
  run_id                TEXT NOT NULL,
  driver                TEXT NOT NULL,
  model                 TEXT,
  input_tokens          INTEGER NOT NULL DEFAULT 0,
  output_tokens         INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens     INTEGER NOT NULL DEFAULT 0,
  cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens          INTEGER NOT NULL DEFAULT 0,
  cost_usd              REAL,
  cost_source           TEXT NOT NULL DEFAULT 'unavailable',
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_audit_verdicts_stage_round
  ON audit_verdicts (swarm_id, stage, round);

CREATE INDEX IF NOT EXISTS idx_run_usage_swarm
  ON run_usage (swarm_id, member_id);
