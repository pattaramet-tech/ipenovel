-- IPE-PLUGIN-002E: retain proof of publication across an application rollback.
-- The pre-0084 writer can change isPublished without setting firstPublishedAt.
-- Only tracked rows depend on absence of this marker as proof of a draft.
-- Do not backfill, rewrite existing rows, or change the legacy default.
-- Keep this trigger installed when rolling back only the application binary.
CREATE TRIGGER IF NOT EXISTS ipe_episode_first_published_bu
BEFORE UPDATE ON episodes
FOR EACH ROW
SET NEW.firstPublishedAt = CASE
  WHEN OLD.draftProvenance = 'tracked' OR NEW.draftProvenance = 'tracked'
    THEN COALESCE(OLD.firstPublishedAt, NEW.firstPublishedAt,
      CASE WHEN OLD.isPublished = 1 OR NEW.isPublished = 1
        OR OLD.publishedAt IS NOT NULL OR NEW.publishedAt IS NOT NULL
        THEN CURRENT_TIMESTAMP ELSE NULL END)
  ELSE NEW.firstPublishedAt
END;
