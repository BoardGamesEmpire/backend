-- #876: following the server's logs is a grant of its own,
-- `manage:server_log`, on a resource type with no table behind it. A direct
-- user permission or an API key scope names the resource type, so the enum
-- needs the value.

-- AlterEnum
ALTER TYPE "resource_types" ADD VALUE 'ServerLog';
