-- When each account's Steam password was last changed, as a Unix epoch (seconds).
-- Stamped by the credentials endpoint whenever steam_password is set — which is how
-- steam_change_password.py writes a rotated password back (POST
-- /api/accounts/<id>/credentials), so a rotation records its own "last changed" time.
-- NULL means the password has never been changed through the dashboard since this
-- column was added.
ALTER TABLE accounts ADD COLUMN steam_password_changed_at INTEGER;
CREATE INDEX IF NOT EXISTS idx_accounts_pw_changed ON accounts (steam_password_changed_at);
