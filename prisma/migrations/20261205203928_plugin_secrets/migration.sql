-- CreateTable
CREATE TABLE "plugin_secrets" (
    "plugin_id" TEXT NOT NULL,
    "scope_type" "PluginGrantScope" NOT NULL,
    "scope_id" TEXT NOT NULL DEFAULT '',
    "household_id" TEXT,
    "user_id" TEXT,
    "name" TEXT NOT NULL,
    "ciphertext" TEXT NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "plugin_secrets_pkey" PRIMARY KEY ("plugin_id","scope_type","scope_id","name")
);

-- CreateIndex
CREATE INDEX "plugin_secrets_household_id_idx" ON "plugin_secrets"("household_id");

-- CreateIndex
CREATE INDEX "plugin_secrets_user_id_idx" ON "plugin_secrets"("user_id");

-- AddForeignKey
ALTER TABLE "plugin_secrets" ADD CONSTRAINT "plugin_secrets_plugin_id_fkey" FOREIGN KEY ("plugin_id") REFERENCES "plugins"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "plugin_secrets" ADD CONSTRAINT "plugin_secrets_household_id_fkey" FOREIGN KEY ("household_id") REFERENCES "households"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "plugin_secrets" ADD CONSTRAINT "plugin_secrets_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- #581: keep a secret's consent unit and its foreign key in step.
--
-- A secret names its unit twice (why: the model's doc in
-- prisma/models/plugin/plugin-secret.prisma). These refuse a row where the
-- two disagree, from every writer: the secret service, a seed, a script, or
-- SQL. A row whose key disagreed would outlive the household or user it was
-- entered for, or be deleted with the wrong one.
--
-- The Household and User checks say IS NOT NULL out loud. A CHECK passes when
-- its expression is NULL, so "user_id" = "scope_id" alone would accept a User
-- row with no user_id, which nothing would then delete with the user.
--
-- Prisma cannot express CHECK constraints in the schema, so they are written
-- here by hand.

-- CheckConstraint
ALTER TABLE "plugin_secrets"
  ADD CONSTRAINT "plugin_secrets_server_scope"
  CHECK ("scope_type" <> 'Server' OR ("scope_id" = '' AND "household_id" IS NULL AND "user_id" IS NULL));

-- CheckConstraint
ALTER TABLE "plugin_secrets"
  ADD CONSTRAINT "plugin_secrets_household_scope"
  CHECK ("scope_type" <> 'Household' OR ("household_id" IS NOT NULL AND "household_id" = "scope_id" AND "user_id" IS NULL));

-- CheckConstraint
ALTER TABLE "plugin_secrets"
  ADD CONSTRAINT "plugin_secrets_user_scope"
  CHECK ("scope_type" <> 'User' OR ("user_id" IS NOT NULL AND "user_id" = "scope_id" AND "household_id" IS NULL));
