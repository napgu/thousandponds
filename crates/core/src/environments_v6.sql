-- A deleted machine must never turn an old session into a local one.
-- Keep historical IDs on sessions/tasks even after the disk is erased.
CREATE TABLE pond_environments (
    id TEXT PRIMARY KEY,
    assistant_id TEXT UNIQUE NOT NULL REFERENCES assistants,
    template TEXT NOT NULL CHECK(template IN ('debian13','debian13-shell')),
    accelerator TEXT NOT NULL CHECK(accelerator IN ('kvm','whpx','tcg')),
    cpus INTEGER NOT NULL CHECK(cpus BETWEEN 1 AND 4),
    memory_mib INTEGER NOT NULL CHECK(memory_mib BETWEEN 1024 AND 4096),
    disk_gib INTEGER NOT NULL CHECK(disk_gib BETWEEN 1 AND 32)
) STRICT;
ALTER TABLE tasks ADD COLUMN environment_id TEXT;
ALTER TABLE sessions ADD COLUMN environment_id TEXT;
CREATE TRIGGER fixed_task_environment BEFORE UPDATE OF environment_id ON tasks
WHEN NEW.environment_id IS NOT OLD.environment_id
BEGIN SELECT RAISE(ABORT,'immutable execution environment'); END;
CREATE TRIGGER fixed_session_environment BEFORE UPDATE OF environment_id ON sessions
WHEN NEW.environment_id IS NOT OLD.environment_id
BEGIN SELECT RAISE(ABORT,'immutable execution environment'); END;
CREATE TRIGGER check_task_environment BEFORE INSERT ON tasks WHEN
    (NEW.parent_id IS NOT NULL AND NEW.environment_id IS NOT
        (SELECT environment_id FROM tasks WHERE id=NEW.parent_id))
    OR (NEW.session_id IS NOT NULL AND NEW.environment_id IS NOT
        (SELECT environment_id FROM sessions WHERE id=NEW.session_id))
    OR (NEW.parent_id IS NULL AND NEW.environment_id IS NOT
        (SELECT id FROM pond_environments WHERE assistant_id=NEW.assistant_id))
BEGIN SELECT RAISE(ABORT,'execution environment mismatch'); END;
PRAGMA user_version=6;
