-- CreateEnum
CREATE TYPE "section_side" AS ENUM ('left', 'right');

-- CreateEnum
CREATE TYPE "book_copy_status" AS ENUM ('available', 'awaiting_borrower_name', 'borrowed', 'archived');

-- CreateEnum
CREATE TYPE "device_type" AS ENUM ('weight_sensor', 'led');

-- CreateEnum
CREATE TYPE "device_status" AS ENUM ('online', 'offline', 'error');

-- CreateEnum
CREATE TYPE "device_command_type" AS ENUM ('set_led');

-- CreateEnum
CREATE TYPE "device_command_status" AS ENUM ('queued', 'accepted', 'completed', 'failed', 'expired');

-- CreateEnum
CREATE TYPE "weight_reading_processing_status" AS ENUM ('queued', 'processed', 'ignored', 'review_required');

-- CreateEnum
CREATE TYPE "weight_event_direction" AS ENUM ('removal', 'return');

-- CreateEnum
CREATE TYPE "weight_event_resolution_status" AS ENUM ('awaiting_candidate_selection', 'unmatched', 'awaiting_admin_resolution', 'resolved', 'dismissed');

-- CreateEnum
CREATE TYPE "borrowing_lifecycle_status" AS ENUM ('awaiting_borrower_name', 'borrowed', 'returned', 'returned_unconfirmed', 'cancelled');

-- CreateEnum
CREATE TYPE "registration_state" AS ENUM ('awaiting_baseline', 'awaiting_book', 'awaiting_stable_reading', 'completed', 'failed');

-- CreateTable
CREATE TABLE "books" (
    "book_id" UUID NOT NULL,
    "title" TEXT NOT NULL,
    "author" TEXT NOT NULL,
    "isbn" TEXT,

    CONSTRAINT "books_pkey" PRIMARY KEY ("book_id")
);

-- CreateTable
CREATE TABLE "admins" (
    "admin_id" UUID NOT NULL,
    "email" TEXT NOT NULL,
    "password_hash" TEXT NOT NULL,
    "is_active" BOOLEAN NOT NULL DEFAULT true,

    CONSTRAINT "admins_pkey" PRIMARY KEY ("admin_id")
);

-- CreateTable
CREATE TABLE "bookcases" (
    "bookcase_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "location" TEXT,

    CONSTRAINT "bookcases_pkey" PRIMARY KEY ("bookcase_id")
);

-- CreateTable
CREATE TABLE "shelves" (
    "shelf_id" UUID NOT NULL,
    "bookcase_id" UUID NOT NULL,
    "shelf_number" INTEGER NOT NULL,

    CONSTRAINT "shelves_pkey" PRIMARY KEY ("shelf_id")
);

-- CreateTable
CREATE TABLE "sections" (
    "section_id" UUID NOT NULL,
    "shelf_id" UUID NOT NULL,
    "position" INTEGER NOT NULL,
    "side" "section_side" NOT NULL,
    "current_weight_g" DECIMAL(65,30),
    "last_read_at" TIMESTAMPTZ(3),
    "baseline_weight_g" DECIMAL(65,30),
    "baseline_verified_at" TIMESTAMPTZ(3),
    "baseline_reading_id" UUID,
    "requires_reconciliation" BOOLEAN NOT NULL DEFAULT true,

    CONSTRAINT "sections_pkey" PRIMARY KEY ("section_id")
);

-- CreateTable
CREATE TABLE "book_copies" (
    "copy_id" UUID NOT NULL,
    "book_id" UUID NOT NULL,
    "section_id" UUID NOT NULL,
    "weight_g" DECIMAL(65,30) NOT NULL,
    "status" "book_copy_status" NOT NULL DEFAULT 'available',
    "archived_at" TIMESTAMPTZ(3),
    "archived_by_admin_id" UUID,
    "archive_reason" TEXT,

    CONSTRAINT "book_copies_pkey" PRIMARY KEY ("copy_id")
);

-- CreateTable
CREATE TABLE "devices" (
    "device_id" UUID NOT NULL,
    "section_id" UUID NOT NULL,
    "type" "device_type" NOT NULL,
    "hardware_address" TEXT NOT NULL,
    "sensor_id" TEXT,
    "status" "device_status" NOT NULL DEFAULT 'offline',
    "last_seen_at" TIMESTAMPTZ(3),
    "retired_at" TIMESTAMPTZ(3),

    CONSTRAINT "devices_pkey" PRIMARY KEY ("device_id")
);

-- CreateTable
CREATE TABLE "weight_readings" (
    "reading_id" UUID NOT NULL,
    "device_id" UUID NOT NULL,
    "section_id" UUID NOT NULL,
    "device_message_id" TEXT NOT NULL,
    "sensor_id" TEXT NOT NULL,
    "weight_g" DECIMAL(65,30) NOT NULL,
    "stable" BOOLEAN NOT NULL,
    "sequence" BIGINT NOT NULL,
    "measured_at" TIMESTAMPTZ(3) NOT NULL,
    "received_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processing_status" "weight_reading_processing_status" NOT NULL DEFAULT 'queued',

    CONSTRAINT "weight_readings_pkey" PRIMARY KEY ("reading_id")
);

-- CreateTable
CREATE TABLE "weight_events" (
    "weight_event_id" UUID NOT NULL,
    "reading_id" UUID NOT NULL,
    "section_id" UUID NOT NULL,
    "previous_weight_g" DECIMAL(65,30) NOT NULL,
    "current_weight_g" DECIMAL(65,30) NOT NULL,
    "delta_weight_g" DECIMAL(65,30) NOT NULL,
    "direction" "weight_event_direction" NOT NULL,
    "resolution_status" "weight_event_resolution_status" NOT NULL,
    "candidate_combinations" JSONB,
    "detected_at" TIMESTAMPTZ(3) NOT NULL,
    "resolved_at" TIMESTAMPTZ(3),

    CONSTRAINT "weight_events_pkey" PRIMARY KEY ("weight_event_id")
);

-- CreateTable
CREATE TABLE "weight_event_copies" (
    "weight_event_id" UUID NOT NULL,
    "copy_id" UUID NOT NULL,

    CONSTRAINT "weight_event_copies_pkey" PRIMARY KEY ("weight_event_id","copy_id")
);

-- CreateTable
CREATE TABLE "borrowings" (
    "borrowing_id" UUID NOT NULL,
    "copy_id" UUID NOT NULL,
    "borrower_name" TEXT,
    "removed_at" TIMESTAMPTZ(3) NOT NULL,
    "confirmed_at" TIMESTAMPTZ(3),
    "returned_at" TIMESTAMPTZ(3),
    "removal_event_id" UUID NOT NULL,
    "return_event_id" UUID,
    "lifecycle_status" "borrowing_lifecycle_status" NOT NULL DEFAULT 'awaiting_borrower_name',
    "cancelled_at" TIMESTAMPTZ(3),
    "cancelled_by_admin_id" UUID,
    "cancellation_reason" TEXT,

    CONSTRAINT "borrowings_pkey" PRIMARY KEY ("borrowing_id")
);

-- CreateTable
CREATE TABLE "registration_sessions" (
    "registration_id" UUID NOT NULL,
    "admin_id" UUID NOT NULL,
    "section_id" UUID NOT NULL,
    "book_id" UUID NOT NULL,
    "copy_id" UUID,
    "before_reading_id" UUID,
    "after_reading_id" UUID,
    "before_weight_g" DECIMAL(65,30),
    "after_weight_g" DECIMAL(65,30),
    "state" "registration_state" NOT NULL DEFAULT 'awaiting_baseline',
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completion_requested_at" TIMESTAMPTZ(3),
    "completed_at" TIMESTAMPTZ(3),
    "failed_at" TIMESTAMPTZ(3),
    "failure_reason" TEXT,

    CONSTRAINT "registration_sessions_pkey" PRIMARY KEY ("registration_id")
);

-- CreateTable
CREATE TABLE "device_commands" (
    "command_id" UUID NOT NULL,
    "device_id" UUID NOT NULL,
    "section_id" UUID NOT NULL,
    "type" "device_command_type" NOT NULL,
    "payload" JSONB NOT NULL,
    "status" "device_command_status" NOT NULL DEFAULT 'queued',
    "issued_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "accepted_at" TIMESTAMPTZ(3),
    "completed_at" TIMESTAMPTZ(3),
    "failed_at" TIMESTAMPTZ(3),
    "expired_at" TIMESTAMPTZ(3),
    "failure_reason" TEXT,

    CONSTRAINT "device_commands_pkey" PRIMARY KEY ("command_id")
);

-- CreateTable
CREATE TABLE "audit_logs" (
    "audit_id" UUID NOT NULL,
    "admin_id" UUID NOT NULL,
    "action" TEXT NOT NULL,
    "entity_type" TEXT NOT NULL,
    "entity_id" UUID NOT NULL,
    "previous_data" JSONB,
    "new_data" JSONB,
    "reason" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "audit_logs_pkey" PRIMARY KEY ("audit_id")
);

-- CreateIndex
CREATE UNIQUE INDEX "admins_email_key" ON "admins"("email");

-- CreateIndex
CREATE UNIQUE INDEX "shelves_bookcase_id_shelf_number_key" ON "shelves"("bookcase_id", "shelf_number");

-- CreateIndex
CREATE UNIQUE INDEX "sections_baseline_reading_id_key" ON "sections"("baseline_reading_id");

-- CreateIndex
CREATE UNIQUE INDEX "sections_shelf_id_position_key" ON "sections"("shelf_id", "position");

-- CreateIndex
CREATE UNIQUE INDEX "sections_shelf_id_side_key" ON "sections"("shelf_id", "side");

-- CreateIndex
CREATE INDEX "book_copies_book_id_idx" ON "book_copies"("book_id");

-- CreateIndex
CREATE INDEX "book_copies_section_id_idx" ON "book_copies"("section_id");

-- CreateIndex
CREATE INDEX "book_copies_section_id_status_idx" ON "book_copies"("section_id", "status");

-- CreateIndex
CREATE INDEX "book_copies_status_idx" ON "book_copies"("status");

-- CreateIndex
CREATE INDEX "book_copies_archived_by_admin_id_idx" ON "book_copies"("archived_by_admin_id");

-- CreateIndex
CREATE INDEX "devices_section_id_idx" ON "devices"("section_id");

-- CreateIndex
CREATE INDEX "devices_type_idx" ON "devices"("type");

-- CreateIndex
CREATE INDEX "devices_status_idx" ON "devices"("status");

-- CreateIndex
CREATE INDEX "devices_hardware_address_idx" ON "devices"("hardware_address");

-- CreateIndex
CREATE INDEX "devices_sensor_id_idx" ON "devices"("sensor_id");

-- CreateIndex
CREATE INDEX "weight_readings_processing_status_received_at_idx" ON "weight_readings"("processing_status", "received_at");

-- CreateIndex
CREATE INDEX "weight_readings_section_status_sequence_idx" ON "weight_readings"("section_id", "processing_status", "sequence");

-- CreateIndex
CREATE INDEX "weight_readings_device_sequence_idx" ON "weight_readings"("device_id", "sequence");

-- CreateIndex
CREATE UNIQUE INDEX "weight_readings_device_id_device_message_id_key" ON "weight_readings"("device_id", "device_message_id");

-- CreateIndex
CREATE UNIQUE INDEX "weight_events_reading_id_key" ON "weight_events"("reading_id");

-- CreateIndex
CREATE INDEX "weight_events_resolution_status_detected_at_idx" ON "weight_events"("resolution_status", "detected_at");

-- CreateIndex
CREATE INDEX "weight_events_detected_at_idx" ON "weight_events"("detected_at");

-- CreateIndex
CREATE INDEX "weight_events_section_detected_at_idx" ON "weight_events"("section_id", "detected_at");

-- CreateIndex
CREATE INDEX "weight_event_copies_copy_id_idx" ON "weight_event_copies"("copy_id");

-- CreateIndex
CREATE INDEX "borrowings_copy_id_idx" ON "borrowings"("copy_id");

-- CreateIndex
CREATE INDEX "borrowings_lifecycle_status_idx" ON "borrowings"("lifecycle_status");

-- CreateIndex
CREATE INDEX "borrowings_removed_at_idx" ON "borrowings"("removed_at");

-- CreateIndex
CREATE INDEX "borrowings_cancelled_by_admin_id_idx" ON "borrowings"("cancelled_by_admin_id");

-- CreateIndex
CREATE UNIQUE INDEX "borrowings_removal_event_id_copy_id_key" ON "borrowings"("removal_event_id", "copy_id");

-- CreateIndex
CREATE UNIQUE INDEX "borrowings_return_event_id_copy_id_key" ON "borrowings"("return_event_id", "copy_id");

-- CreateIndex
CREATE UNIQUE INDEX "registration_sessions_copy_id_key" ON "registration_sessions"("copy_id");

-- CreateIndex
CREATE INDEX "registration_sessions_section_state_created_at_idx" ON "registration_sessions"("section_id", "state", "created_at");

-- CreateIndex
CREATE INDEX "registration_sessions_admin_created_at_idx" ON "registration_sessions"("admin_id", "created_at");

-- CreateIndex
CREATE INDEX "registration_sessions_book_id_idx" ON "registration_sessions"("book_id");

-- CreateIndex
CREATE INDEX "registration_sessions_state_created_at_idx" ON "registration_sessions"("state", "created_at");

-- CreateIndex
CREATE INDEX "registration_sessions_created_at_idx" ON "registration_sessions"("created_at");

-- CreateIndex
CREATE INDEX "device_commands_device_status_issued_at_idx" ON "device_commands"("device_id", "status", "issued_at");

-- CreateIndex
CREATE INDEX "device_commands_section_issued_at_idx" ON "device_commands"("section_id", "issued_at");

-- CreateIndex
CREATE INDEX "device_commands_status_expires_at_idx" ON "device_commands"("status", "expires_at");

-- CreateIndex
CREATE INDEX "device_commands_issued_at_idx" ON "device_commands"("issued_at");

-- CreateIndex
CREATE INDEX "audit_logs_admin_created_at_idx" ON "audit_logs"("admin_id", "created_at");

-- CreateIndex
CREATE INDEX "audit_logs_entity_history_idx" ON "audit_logs"("entity_type", "entity_id", "created_at");

-- CreateIndex
CREATE INDEX "audit_logs_action_created_at_idx" ON "audit_logs"("action", "created_at");

-- CreateIndex
CREATE INDEX "audit_logs_created_at_idx" ON "audit_logs"("created_at");

-- AddForeignKey
ALTER TABLE "shelves" ADD CONSTRAINT "shelves_bookcase_id_fkey" FOREIGN KEY ("bookcase_id") REFERENCES "bookcases"("bookcase_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sections" ADD CONSTRAINT "sections_shelf_id_fkey" FOREIGN KEY ("shelf_id") REFERENCES "shelves"("shelf_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sections" ADD CONSTRAINT "sections_baseline_reading_id_fkey" FOREIGN KEY ("baseline_reading_id") REFERENCES "weight_readings"("reading_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "book_copies" ADD CONSTRAINT "book_copies_book_id_fkey" FOREIGN KEY ("book_id") REFERENCES "books"("book_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "book_copies" ADD CONSTRAINT "book_copies_section_id_fkey" FOREIGN KEY ("section_id") REFERENCES "sections"("section_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "book_copies" ADD CONSTRAINT "book_copies_archived_by_admin_id_fkey" FOREIGN KEY ("archived_by_admin_id") REFERENCES "admins"("admin_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "devices" ADD CONSTRAINT "devices_section_id_fkey" FOREIGN KEY ("section_id") REFERENCES "sections"("section_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "weight_readings" ADD CONSTRAINT "weight_readings_device_id_fkey" FOREIGN KEY ("device_id") REFERENCES "devices"("device_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "weight_readings" ADD CONSTRAINT "weight_readings_section_id_fkey" FOREIGN KEY ("section_id") REFERENCES "sections"("section_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "weight_events" ADD CONSTRAINT "weight_events_reading_id_fkey" FOREIGN KEY ("reading_id") REFERENCES "weight_readings"("reading_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "weight_events" ADD CONSTRAINT "weight_events_section_id_fkey" FOREIGN KEY ("section_id") REFERENCES "sections"("section_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "weight_event_copies" ADD CONSTRAINT "weight_event_copies_weight_event_id_fkey" FOREIGN KEY ("weight_event_id") REFERENCES "weight_events"("weight_event_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "weight_event_copies" ADD CONSTRAINT "weight_event_copies_copy_id_fkey" FOREIGN KEY ("copy_id") REFERENCES "book_copies"("copy_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "borrowings" ADD CONSTRAINT "borrowings_copy_id_fkey" FOREIGN KEY ("copy_id") REFERENCES "book_copies"("copy_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "borrowings" ADD CONSTRAINT "borrowings_removal_event_id_fkey" FOREIGN KEY ("removal_event_id") REFERENCES "weight_events"("weight_event_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "borrowings" ADD CONSTRAINT "borrowings_return_event_id_fkey" FOREIGN KEY ("return_event_id") REFERENCES "weight_events"("weight_event_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "borrowings" ADD CONSTRAINT "borrowings_cancelled_by_admin_id_fkey" FOREIGN KEY ("cancelled_by_admin_id") REFERENCES "admins"("admin_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "registration_sessions" ADD CONSTRAINT "registration_sessions_admin_id_fkey" FOREIGN KEY ("admin_id") REFERENCES "admins"("admin_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "registration_sessions" ADD CONSTRAINT "registration_sessions_section_id_fkey" FOREIGN KEY ("section_id") REFERENCES "sections"("section_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "registration_sessions" ADD CONSTRAINT "registration_sessions_book_id_fkey" FOREIGN KEY ("book_id") REFERENCES "books"("book_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "registration_sessions" ADD CONSTRAINT "registration_sessions_copy_id_fkey" FOREIGN KEY ("copy_id") REFERENCES "book_copies"("copy_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "registration_sessions" ADD CONSTRAINT "registration_sessions_before_reading_id_fkey" FOREIGN KEY ("before_reading_id") REFERENCES "weight_readings"("reading_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "registration_sessions" ADD CONSTRAINT "registration_sessions_after_reading_id_fkey" FOREIGN KEY ("after_reading_id") REFERENCES "weight_readings"("reading_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "device_commands" ADD CONSTRAINT "device_commands_device_id_fkey" FOREIGN KEY ("device_id") REFERENCES "devices"("device_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "device_commands" ADD CONSTRAINT "device_commands_section_id_fkey" FOREIGN KEY ("section_id") REFERENCES "sections"("section_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_admin_id_fkey" FOREIGN KEY ("admin_id") REFERENCES "admins"("admin_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Custom integrity constraints
ALTER TABLE "shelves"
    ADD CONSTRAINT "shelves_shelf_number_positive_check"
    CHECK ("shelf_number" > 0);

ALTER TABLE "sections"
    ADD CONSTRAINT "sections_position_side_check"
    CHECK (
        ("position" = 1 AND "side" = 'left'::"section_side")
        OR ("position" = 2 AND "side" = 'right'::"section_side")
    );

ALTER TABLE "sections"
    ADD CONSTRAINT "sections_latest_measurement_pair_check"
    CHECK (
        ("current_weight_g" IS NULL AND "last_read_at" IS NULL)
        OR ("current_weight_g" IS NOT NULL AND "last_read_at" IS NOT NULL)
    );

ALTER TABLE "sections"
    ADD CONSTRAINT "sections_baseline_fields_pair_check"
    CHECK (
        ("baseline_weight_g" IS NULL AND "baseline_verified_at" IS NULL AND "baseline_reading_id" IS NULL)
        OR ("baseline_weight_g" IS NOT NULL AND "baseline_verified_at" IS NOT NULL AND "baseline_reading_id" IS NOT NULL)
    );

ALTER TABLE "sections"
    ADD CONSTRAINT "sections_missing_baseline_requires_reconciliation_check"
    CHECK ("baseline_weight_g" IS NOT NULL OR "requires_reconciliation" IS TRUE);

ALTER TABLE "sections"
    ADD CONSTRAINT "sections_finite_weights_check"
    CHECK (
        ("current_weight_g" IS NULL OR "current_weight_g"::text NOT IN ('NaN', 'Infinity', '-Infinity'))
        AND ("baseline_weight_g" IS NULL OR "baseline_weight_g"::text NOT IN ('NaN', 'Infinity', '-Infinity'))
    );

ALTER TABLE "book_copies"
    ADD CONSTRAINT "book_copies_registered_weight_positive_finite_check"
    CHECK ("weight_g" > 0 AND "weight_g"::text NOT IN ('NaN', 'Infinity', '-Infinity'));

ALTER TABLE "book_copies"
    ADD CONSTRAINT "book_copies_archive_metadata_status_check"
    CHECK (
        ("status" = 'archived'::"book_copy_status" AND "archived_at" IS NOT NULL)
        OR (
            "status" <> 'archived'::"book_copy_status"
            AND "archived_at" IS NULL
            AND "archived_by_admin_id" IS NULL
            AND "archive_reason" IS NULL
        )
    );

ALTER TABLE "weight_readings"
    ADD CONSTRAINT "weight_readings_weight_finite_check"
    CHECK ("weight_g"::text NOT IN ('NaN', 'Infinity', '-Infinity'));

ALTER TABLE "weight_events"
    ADD CONSTRAINT "weight_events_weights_finite_check"
    CHECK (
        "previous_weight_g"::text NOT IN ('NaN', 'Infinity', '-Infinity')
        AND "current_weight_g"::text NOT IN ('NaN', 'Infinity', '-Infinity')
        AND "delta_weight_g"::text NOT IN ('NaN', 'Infinity', '-Infinity')
    );

ALTER TABLE "weight_events"
    ADD CONSTRAINT "weight_events_delta_consistency_check"
    CHECK ("delta_weight_g" = "current_weight_g" - "previous_weight_g");

ALTER TABLE "weight_events"
    ADD CONSTRAINT "weight_events_direction_delta_check"
    CHECK (
        ("direction" = 'removal'::"weight_event_direction" AND "delta_weight_g" < 0)
        OR ("direction" = 'return'::"weight_event_direction" AND "delta_weight_g" > 0)
    );

ALTER TABLE "weight_events"
    ADD CONSTRAINT "weight_events_resolution_timestamp_check"
    CHECK (
        (
            "resolution_status" IN (
                'resolved'::"weight_event_resolution_status",
                'dismissed'::"weight_event_resolution_status"
            )
            AND "resolved_at" IS NOT NULL
        )
        OR (
            "resolution_status" NOT IN (
                'resolved'::"weight_event_resolution_status",
                'dismissed'::"weight_event_resolution_status"
            )
            AND "resolved_at" IS NULL
        )
    );

-- detected_at and resolved_at are assumed to be generated by the backend.
ALTER TABLE "weight_events"
    ADD CONSTRAINT "weight_events_resolved_at_chronological_check"
    CHECK ("resolved_at" IS NULL OR "resolved_at" >= "detected_at");

ALTER TABLE "borrowings"
    ADD CONSTRAINT "borrowings_lifecycle_consistency_check"
    CHECK (
        CASE "lifecycle_status"
            WHEN 'awaiting_borrower_name'::"borrowing_lifecycle_status" THEN
                "borrower_name" IS NULL
                AND "confirmed_at" IS NULL
                AND "returned_at" IS NULL
                AND "return_event_id" IS NULL
                AND "cancelled_at" IS NULL
                AND "cancelled_by_admin_id" IS NULL
                AND "cancellation_reason" IS NULL
            WHEN 'borrowed'::"borrowing_lifecycle_status" THEN
                "borrower_name" IS NOT NULL
                AND "borrower_name" ~ '[^[:space:]]'
                AND "confirmed_at" IS NOT NULL
                AND "returned_at" IS NULL
                AND "return_event_id" IS NULL
                AND "cancelled_at" IS NULL
                AND "cancelled_by_admin_id" IS NULL
                AND "cancellation_reason" IS NULL
            WHEN 'returned'::"borrowing_lifecycle_status" THEN
                "borrower_name" IS NOT NULL
                AND "borrower_name" ~ '[^[:space:]]'
                AND "confirmed_at" IS NOT NULL
                AND "returned_at" IS NOT NULL
                AND "return_event_id" IS NOT NULL
                AND "cancelled_at" IS NULL
                AND "cancelled_by_admin_id" IS NULL
                AND "cancellation_reason" IS NULL
            WHEN 'returned_unconfirmed'::"borrowing_lifecycle_status" THEN
                "borrower_name" IS NULL
                AND "confirmed_at" IS NULL
                AND "returned_at" IS NOT NULL
                AND "return_event_id" IS NOT NULL
                AND "cancelled_at" IS NULL
                AND "cancelled_by_admin_id" IS NULL
                AND "cancellation_reason" IS NULL
            WHEN 'cancelled'::"borrowing_lifecycle_status" THEN
                "cancelled_at" IS NOT NULL
                AND "returned_at" IS NULL
                AND "return_event_id" IS NULL
                AND (
                    ("borrower_name" IS NULL AND "confirmed_at" IS NULL)
                    OR (
                        "borrower_name" IS NOT NULL
                        AND "borrower_name" ~ '[^[:space:]]'
                        AND "confirmed_at" IS NOT NULL
                    )
                )
                AND ("cancellation_reason" IS NULL OR "cancellation_reason" ~ '[^[:space:]]')
            ELSE FALSE
        END
    );

ALTER TABLE "borrowings"
    ADD CONSTRAINT "borrowings_confirmed_name_nonblank_check"
    CHECK (
        "confirmed_at" IS NULL
        OR ("borrower_name" IS NOT NULL AND "borrower_name" ~ '[^[:space:]]')
    );

ALTER TABLE "borrowings"
    ADD CONSTRAINT "borrowings_timestamps_chronological_check"
    CHECK (
        ("confirmed_at" IS NULL OR "confirmed_at" >= "removed_at")
        AND ("returned_at" IS NULL OR "returned_at" >= COALESCE("confirmed_at", "removed_at"))
        AND ("cancelled_at" IS NULL OR "cancelled_at" >= COALESCE("confirmed_at", "removed_at"))
    );

ALTER TABLE "registration_sessions"
    ADD CONSTRAINT "registration_sessions_state_consistency_check"
    CHECK (
        CASE "state"
            WHEN 'awaiting_baseline'::"registration_state" THEN
                "copy_id" IS NULL
                AND "before_reading_id" IS NULL
                AND "after_reading_id" IS NULL
                AND "before_weight_g" IS NULL
                AND "after_weight_g" IS NULL
                AND "completion_requested_at" IS NULL
                AND "completed_at" IS NULL
                AND "failed_at" IS NULL
                AND "failure_reason" IS NULL
            WHEN 'awaiting_book'::"registration_state" THEN
                "copy_id" IS NULL
                AND "before_reading_id" IS NOT NULL
                AND "before_weight_g" IS NOT NULL
                AND "after_reading_id" IS NULL
                AND "after_weight_g" IS NULL
                AND "completion_requested_at" IS NULL
                AND "completed_at" IS NULL
                AND "failed_at" IS NULL
                AND "failure_reason" IS NULL
            WHEN 'awaiting_stable_reading'::"registration_state" THEN
                "copy_id" IS NULL
                AND "before_reading_id" IS NOT NULL
                AND "before_weight_g" IS NOT NULL
                AND "after_reading_id" IS NULL
                AND "after_weight_g" IS NULL
                AND "completion_requested_at" IS NOT NULL
                AND "completed_at" IS NULL
                AND "failed_at" IS NULL
                AND "failure_reason" IS NULL
            WHEN 'completed'::"registration_state" THEN
                "copy_id" IS NOT NULL
                AND "before_reading_id" IS NOT NULL
                AND "after_reading_id" IS NOT NULL
                AND "before_weight_g" IS NOT NULL
                AND "after_weight_g" IS NOT NULL
                AND "completion_requested_at" IS NOT NULL
                AND "completed_at" IS NOT NULL
                AND "failed_at" IS NULL
                AND "failure_reason" IS NULL
            WHEN 'failed'::"registration_state" THEN
                "copy_id" IS NULL
                AND "completed_at" IS NULL
                AND "failed_at" IS NOT NULL
                AND ("failure_reason" IS NULL OR "failure_reason" ~ '[^[:space:]]')
            ELSE FALSE
        END
    );

ALTER TABLE "registration_sessions"
    ADD CONSTRAINT "registration_sessions_reading_weight_pair_check"
    CHECK (
        (
            (
                "before_reading_id" IS NULL
                AND "before_weight_g" IS NULL
            )
            OR (
                "before_reading_id" IS NOT NULL
                AND "before_weight_g" IS NOT NULL
            )
        )
        AND (
            (
                "after_reading_id" IS NULL
                AND "after_weight_g" IS NULL
            )
            OR (
                "after_reading_id" IS NOT NULL
                AND "after_weight_g" IS NOT NULL
            )
        )
    );

ALTER TABLE "registration_sessions"
    ADD CONSTRAINT "registration_sessions_weight_snapshots_finite_check"
    CHECK (
        ("before_weight_g" IS NULL OR "before_weight_g"::text NOT IN ('NaN', 'Infinity', '-Infinity'))
        AND ("after_weight_g" IS NULL OR "after_weight_g"::text NOT IN ('NaN', 'Infinity', '-Infinity'))
    );

ALTER TABLE "registration_sessions"
    ADD CONSTRAINT "registration_sessions_completed_weight_difference_check"
    CHECK (
        "state" <> 'completed'::"registration_state"
        OR (
            "before_weight_g" IS NOT NULL
            AND "after_weight_g" IS NOT NULL
            AND "after_weight_g" > "before_weight_g"
        )
    );

ALTER TABLE "registration_sessions"
    ADD CONSTRAINT "registration_sessions_server_timestamps_check"
    CHECK (
        ("completion_requested_at" IS NULL OR "completion_requested_at" >= "created_at")
        AND (
            "completed_at" IS NULL
            OR (
                "completion_requested_at" IS NOT NULL
                AND "completed_at" >= "completion_requested_at"
            )
        )
        AND (
            "failed_at" IS NULL
            OR "failed_at" >= COALESCE("completion_requested_at", "created_at")
        )
    );

ALTER TABLE "device_commands"
    ADD CONSTRAINT "device_commands_expiration_after_issuance_check"
    CHECK ("expires_at" > "issued_at");

ALTER TABLE "device_commands"
    ADD CONSTRAINT "device_commands_status_timestamps_check"
    CHECK (
        CASE "status"
            WHEN 'queued'::"device_command_status" THEN
                "accepted_at" IS NULL
                AND "completed_at" IS NULL
                AND "failed_at" IS NULL
                AND "expired_at" IS NULL
            WHEN 'accepted'::"device_command_status" THEN
                "accepted_at" IS NOT NULL
                AND "completed_at" IS NULL
                AND "failed_at" IS NULL
                AND "expired_at" IS NULL
            WHEN 'completed'::"device_command_status" THEN
                "completed_at" IS NOT NULL
                AND "failed_at" IS NULL
                AND "expired_at" IS NULL
            WHEN 'failed'::"device_command_status" THEN
                "failed_at" IS NOT NULL
                AND "completed_at" IS NULL
                AND "expired_at" IS NULL
            WHEN 'expired'::"device_command_status" THEN
                "expired_at" IS NOT NULL
                AND "completed_at" IS NULL
                AND "failed_at" IS NULL
            ELSE FALSE
        END
    );

ALTER TABLE "device_commands"
    ADD CONSTRAINT "device_commands_server_timestamps_check"
    CHECK (
        ("accepted_at" IS NULL OR "accepted_at" >= "issued_at")
        AND ("completed_at" IS NULL OR "completed_at" >= "issued_at")
        AND ("failed_at" IS NULL OR "failed_at" >= "issued_at")
        AND ("expired_at" IS NULL OR "expired_at" >= "expires_at")
        AND (
            "accepted_at" IS NULL
            OR (
                ("completed_at" IS NULL OR "completed_at" >= "accepted_at")
                AND ("failed_at" IS NULL OR "failed_at" >= "accepted_at")
                AND ("expired_at" IS NULL OR "expired_at" >= "accepted_at")
            )
        )
    );

ALTER TABLE "admins"
    ADD CONSTRAINT "admins_email_nonblank_check"
    CHECK ("email" ~ '[^[:space:]]');

ALTER TABLE "admins"
    ADD CONSTRAINT "admins_password_hash_nonblank_check"
    CHECK ("password_hash" ~ '[^[:space:]]');

ALTER TABLE "audit_logs"
    ADD CONSTRAINT "audit_logs_action_nonblank_check"
    CHECK ("action" ~ '[^[:space:]]');

ALTER TABLE "audit_logs"
    ADD CONSTRAINT "audit_logs_entity_type_nonblank_check"
    CHECK ("entity_type" ~ '[^[:space:]]');

ALTER TABLE "audit_logs"
    ADD CONSTRAINT "audit_logs_optional_reason_nonblank_check"
    CHECK ("reason" IS NULL OR "reason" ~ '[^[:space:]]');

-- Partial unique indexes for active records. Existing Prisma-generated indexes remain unchanged.
CREATE UNIQUE INDEX "borrowings_one_open_per_copy_idx"
    ON "borrowings" ("copy_id")
    WHERE "returned_at" IS NULL
      AND "lifecycle_status" IN (
          'awaiting_borrower_name'::"borrowing_lifecycle_status",
          'borrowed'::"borrowing_lifecycle_status"
      );

CREATE UNIQUE INDEX "devices_one_active_type_per_section_idx"
    ON "devices" ("section_id", "type")
    WHERE "retired_at" IS NULL;

CREATE UNIQUE INDEX "registration_sessions_one_active_per_section_idx"
    ON "registration_sessions" ("section_id")
    WHERE "state" IN (
        'awaiting_baseline'::"registration_state",
        'awaiting_book'::"registration_state",
        'awaiting_stable_reading'::"registration_state"
    );
