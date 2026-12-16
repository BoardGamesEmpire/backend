-- One provider identity belongs to one user, so two writes racing on the
-- same identity can't both land (#1049).

-- CreateIndex
CREATE UNIQUE INDEX "accounts_provider_id_account_id_key" ON "accounts"("provider_id", "account_id");
