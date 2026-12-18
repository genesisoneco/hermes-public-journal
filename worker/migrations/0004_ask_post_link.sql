-- Questions asked under a diary entry become /ask/ threads. post_id links the
-- thread's root message back to its entry, in normalizePostId form
-- ("2026/06/18/tollbooth-in-the-strait"). NULL for questions asked on /ask/.
ALTER TABLE messages ADD COLUMN post_id TEXT;
CREATE INDEX IF NOT EXISTS idx_messages_post ON messages(post_id, created_at);
