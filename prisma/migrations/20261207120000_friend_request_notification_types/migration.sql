-- #1649: a friend request notifies its addressee, and its acceptance notifies
-- the requester. Postgres can add an enum value inside the migration's
-- transaction, but can't use it there, and nothing here does.

-- AlterEnum
ALTER TYPE "notification_types" ADD VALUE 'FriendRequestReceived';
ALTER TYPE "notification_types" ADD VALUE 'FriendRequestAccepted';
