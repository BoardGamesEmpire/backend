-- #1577: the client request id a product was made under, so a retried create
-- answers the product it made. Null on a version and on an imported product.

-- AlterTable
ALTER TABLE "products" ADD COLUMN     "client_request_id" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "product_created_by_client_request_id_unique" ON "products"("created_by_id", "client_request_id");
