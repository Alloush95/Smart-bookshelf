ALTER TABLE "sections" ADD COLUMN "max_weight_g" DECIMAL(65,30),
  ADD COLUMN "weight_evidence_after" TIMESTAMPTZ(3);

ALTER TABLE "sections" ADD CONSTRAINT "sections_max_weight_check"
  CHECK ("max_weight_g" IS NULL OR
    ("max_weight_g" > 0 AND "max_weight_g" <= 999999999.999
      AND "max_weight_g" = trunc("max_weight_g", 3)));
