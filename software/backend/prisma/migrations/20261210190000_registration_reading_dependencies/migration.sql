-- Keep the existing reading/weight pair and state checks in force.
ALTER TABLE "registration_sessions"
    ADD CONSTRAINT "registration_sessions_reading_dependencies_check"
    CHECK (
        ("completion_requested_at" IS NULL OR "before_reading_id" IS NOT NULL)
        AND ("after_reading_id" IS NULL OR "completion_requested_at" IS NOT NULL)
    );
