-- Host external-service relay calls made by sandboxes (GitHub fetch/push, etc.).
CREATE TABLE external_access (
 id TEXT NOT NULL PRIMARY KEY,
 sandbox_id TEXT NOT NULL,
 service TEXT NOT NULL,
 action TEXT NOT NULL,
 target TEXT NOT NULL,
 allowed INTEGER NOT NULL CHECK (allowed IN (0,1)),
 status INTEGER NOT NULL,
 detail TEXT,
 created_at_ms INTEGER NOT NULL CHECK (typeof(created_at_ms)='integer')
);
CREATE INDEX external_access_sandbox ON external_access(sandbox_id, created_at_ms DESC);
