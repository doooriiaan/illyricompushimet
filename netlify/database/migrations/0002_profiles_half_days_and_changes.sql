ALTER TABLE users ADD COLUMN IF NOT EXISTS profile_photo_storage_name TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS profile_photo_content_type TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS profile_photo_updated_at TEXT;

ALTER TABLE leave_requests ADD COLUMN IF NOT EXISTS half_day_period TEXT
  CHECK (half_day_period IS NULL OR half_day_period IN ('morning', 'afternoon'));
ALTER TABLE leave_requests DROP CONSTRAINT IF EXISTS leave_requests_status_check;
ALTER TABLE leave_requests ADD CONSTRAINT leave_requests_status_check
  CHECK (status IN ('pending', 'approved', 'declined', 'cancelled'));

CREATE TABLE IF NOT EXISTS leave_change_requests (
  id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL REFERENCES leave_requests(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id),
  action TEXT NOT NULL CHECK (action IN ('edit', 'cancel')),
  new_start_date TEXT,
  new_end_date TEXT,
  new_type TEXT,
  new_note TEXT,
  new_half_day_period TEXT CHECK (new_half_day_period IS NULL OR new_half_day_period IN ('morning', 'afternoon')),
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'declined')),
  created_at TEXT NOT NULL,
  decided_at TEXT,
  decided_by TEXT REFERENCES users(id),
  admin_comment TEXT NOT NULL DEFAULT ''
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_one_pending_leave_change
  ON leave_change_requests(request_id) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_leave_changes_status ON leave_change_requests(status, created_at);

ALTER TABLE teams_calendar_sync DROP CONSTRAINT IF EXISTS teams_calendar_sync_status_check;
ALTER TABLE teams_calendar_sync ADD CONSTRAINT teams_calendar_sync_status_check
  CHECK (status IN ('synced', 'failed', 'deleted'));
