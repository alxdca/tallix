ALTER TABLE users
  ADD COLUMN is_admin boolean NOT NULL DEFAULT false,
  ADD COLUMN session_version integer NOT NULL DEFAULT 0;
--> statement-breakpoint
-- The old first-run form was labelled "Admin account setup". Only that first
-- account can inherit the role. Never promote a demo, placeholder or tied row.
UPDATE users SET is_admin = true, session_version = 1
WHERE created_at = (SELECT min(created_at) FROM users)
  AND (SELECT count(*) FROM users WHERE created_at = (SELECT min(created_at) FROM users)) = 1
  AND lower(email) NOT IN ('demo@tallix.org', 'default@tallix.local');
--> statement-breakpoint
-- Deleting a collaborator fires the creator FK's ON DELETE SET NULL action.
-- Continue rejecting direct edits to transaction attribution.
CREATE OR REPLACE FUNCTION preserve_transaction_creator() RETURNS trigger AS $$
BEGIN
  IF NEW.created_by_user_id IS DISTINCT FROM OLD.created_by_user_id
     AND NOT (NEW.created_by_user_id IS NULL AND pg_trigger_depth() > 1) THEN
    RAISE EXCEPTION 'Transaction creator cannot be changed';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
