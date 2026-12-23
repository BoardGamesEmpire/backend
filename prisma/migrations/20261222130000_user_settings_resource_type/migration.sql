-- #725: a user reads and changes their own settings under a resource type of
-- their own, apart from their profile, which others may read. The enum needs
-- the new value because a permission names its resource type.

-- AlterEnum
ALTER TYPE "resource_types" ADD VALUE 'UserPreferences';
