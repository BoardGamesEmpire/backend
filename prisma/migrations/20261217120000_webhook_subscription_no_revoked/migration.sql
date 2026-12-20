-- AlterEnum: remove `Revoked`, which nothing ever wrote. A creator who loses
-- the authority to receive keeps an Active subscription, and the API reads
-- say why (#727).
BEGIN;
ALTER TABLE "webhook_subscriptions" ALTER COLUMN "status" DROP DEFAULT;
CREATE TYPE "webhook_subscription_statuses_new" AS ENUM ('Active', 'Pending', 'Disabled', 'Failed');
ALTER TABLE "webhook_subscriptions" ALTER COLUMN "status" TYPE "webhook_subscription_statuses_new" USING ("status"::text::"webhook_subscription_statuses_new");
ALTER TYPE "webhook_subscription_statuses" RENAME TO "webhook_subscription_statuses_old";
ALTER TYPE "webhook_subscription_statuses_new" RENAME TO "webhook_subscription_statuses";
DROP TYPE "public"."webhook_subscription_statuses_old";
ALTER TABLE "webhook_subscriptions" ALTER COLUMN "status" SET DEFAULT 'Active';
COMMIT;
