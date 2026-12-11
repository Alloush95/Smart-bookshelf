-- CreateTable
CREATE TABLE "admin_sessions" (
    "session_id" UUID NOT NULL,
    "admin_id" UUID NOT NULL,
    "token_hash" TEXT NOT NULL,
    "issued_at" TIMESTAMPTZ(3) NOT NULL,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "revoked_at" TIMESTAMPTZ(3),

    CONSTRAINT "admin_sessions_pkey" PRIMARY KEY ("session_id"),
    CONSTRAINT "admin_sessions_token_hash_format_check"
        CHECK (char_length("token_hash") = 64 AND "token_hash" COLLATE "C" !~ '[^0-9a-f]'),
    CONSTRAINT "admin_sessions_expiration_after_issuance_check"
        CHECK ("expires_at" > "issued_at"),
    CONSTRAINT "admin_sessions_revocation_after_issuance_check"
        CHECK ("revoked_at" IS NULL OR "revoked_at" >= "issued_at")
);

-- CreateIndex
CREATE UNIQUE INDEX "admin_sessions_token_hash_key" ON "admin_sessions"("token_hash");

-- CreateIndex
CREATE INDEX "admin_sessions_admin_id_revoked_at_idx" ON "admin_sessions"("admin_id", "revoked_at");

-- CreateIndex
CREATE INDEX "admin_sessions_expires_at_idx" ON "admin_sessions"("expires_at");

-- AddForeignKey
ALTER TABLE "admin_sessions" ADD CONSTRAINT "admin_sessions_admin_id_fkey" FOREIGN KEY ("admin_id") REFERENCES "admins"("admin_id") ON DELETE RESTRICT ON UPDATE CASCADE;
