-- Keep detachment and deletion inside one SQLite statement, including on
-- pooled connections with foreign key enforcement disabled.
CREATE TRIGGER IF NOT EXISTS detach_profession
AFTER DELETE ON professions
BEGIN
    UPDATE clients SET profession_id = NULL WHERE profession_id = OLD.id;
END;
