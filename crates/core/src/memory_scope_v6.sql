-- Pre-VM memories stay local (NULL). An existing proposal inherits the
-- originating task's scope, even if its assistant has since changed binding.
ALTER TABLE memories ADD COLUMN environment_id TEXT;
UPDATE memories SET environment_id = (SELECT environment_id FROM tasks WHERE id=memories.task_id)
WHERE task_id IS NOT NULL;

-- Deleting an environment or reviewing a proposal never reassigns its data.
CREATE TRIGGER fixed_memory_environment BEFORE UPDATE OF environment_id ON memories
WHEN NEW.environment_id IS NOT OLD.environment_id
BEGIN SELECT RAISE(ABORT,'immutable memory environment'); END;
CREATE TRIGGER check_memory_environment BEFORE INSERT ON memories WHEN
    (NEW.task_id IS NOT NULL AND NEW.environment_id IS NOT
        (SELECT environment_id FROM tasks WHERE id=NEW.task_id))
    OR (NEW.task_id IS NULL AND NEW.environment_id IS NOT
        (SELECT id FROM pond_environments WHERE assistant_id=NEW.assistant_id))
BEGIN SELECT RAISE(ABORT,'memory environment mismatch'); END;
