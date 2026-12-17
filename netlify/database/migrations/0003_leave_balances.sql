CREATE TABLE IF NOT EXISTS leave_balances (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  year INTEGER NOT NULL CHECK (year BETWEEN 2000 AND 2200),
  remaining_days NUMERIC(7,2) NOT NULL DEFAULT 0,
  carryover_days NUMERIC(7,2) NOT NULL DEFAULT 0,
  carryover_expires_on TEXT,
  updated_at TEXT NOT NULL,
  updated_by TEXT REFERENCES users(id),
  PRIMARY KEY (user_id, year)
);

CREATE TABLE IF NOT EXISTS leave_balance_deductions (
  request_id TEXT NOT NULL REFERENCES leave_requests(id) ON DELETE CASCADE,
  year INTEGER NOT NULL CHECK (year BETWEEN 2000 AND 2200),
  remaining_days NUMERIC(7,2) NOT NULL DEFAULT 0,
  carryover_days NUMERIC(7,2) NOT NULL DEFAULT 0,
  PRIMARY KEY (request_id, year)
);

INSERT INTO leave_balances (user_id, year, remaining_days, updated_at)
SELECT id, 2026,
  CASE username
    WHEN 'altrim-e12' THEN 11
    WHEN 'hajdin-e11' THEN 11
    WHEN 'hamdi' THEN 6
    WHEN 'ernis' THEN 11
    WHEN 'rinesa' THEN 7
    WHEN 'fion' THEN 7
    WHEN 'adhurim' THEN 7
    WHEN 'orgesa-e07' THEN 5
    WHEN 'dion' THEN 7
    WHEN 'dorian' THEN 7
    WHEN 'rinor' THEN 5
    WHEN 'triumf' THEN 6
    WHEN 'ardit-kuci' THEN 0
    ELSE 0
  END,
  to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
FROM users
WHERE role = 'employee'
ON CONFLICT (user_id, year) DO NOTHING;
