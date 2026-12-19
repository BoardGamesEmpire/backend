-- A chat message's revision, increased on every edit and delete, so a client can tell its copies apart (#1546).
ALTER TABLE "event_chat_messages" ADD COLUMN "revision" INTEGER NOT NULL DEFAULT 1;
