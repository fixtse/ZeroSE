-- Food tools moved from the Home Assistant capability to their own. Keep existing access.
UPDATE "access_profiles"
SET "capabilities" = "capabilities" || '["nutrition"]'::jsonb
WHERE "kind" = 'user'
  AND "capabilities" ? 'homeAssistant'
  AND NOT "capabilities" ? 'nutrition';
