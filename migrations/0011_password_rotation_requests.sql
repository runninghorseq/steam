-- Queue of admin-requested Steam password rotations. The dashboard enqueues a
-- row when the operator clicks "Change pass"; steam_change_password.py drains
-- pending rows (--drain-requests) and rotates each to a fresh random password,
-- because Steam has no password-change API — only that selenium flow can do it.
-- status: pending -> processing -> done | failed. result holds the rotation's
-- outcome string (OK / LOGIN_FAILED / ...), mirrored from the script.
CREATE TABLE IF NOT EXISTS password_rotation_requests (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    steam_id      TEXT,
    account_name  TEXT NOT NULL,
    status        TEXT NOT NULL DEFAULT 'pending',
    requested_at  INTEGER NOT NULL,
    processed_at  INTEGER,
    result        TEXT,
    source        TEXT
);
CREATE INDEX IF NOT EXISTS idx_prr_status ON password_rotation_requests (status, requested_at);
-- One open request per login: clicking twice reuses the pending/processing row
-- rather than stacking duplicate rotations for the same account.
CREATE UNIQUE INDEX IF NOT EXISTS idx_prr_open_login
    ON password_rotation_requests (account_name)
    WHERE status IN ('pending', 'processing');
