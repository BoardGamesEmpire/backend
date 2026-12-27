-- Deletes the quotas set for users who don't exist (#1919). Nothing checked the
-- user when a quota was set, and removing a user left theirs behind. They limit
-- nobody. The default for every user, stored under '*', stays.
DELETE FROM "quotas" q
WHERE q."scope" = 'User'
  AND q."scope_id" <> '*'
  AND NOT EXISTS (SELECT 1 FROM "users" u WHERE u."id" = q."scope_id");
