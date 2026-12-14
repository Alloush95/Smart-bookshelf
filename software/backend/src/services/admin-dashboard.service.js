import { deviceOfflineTimeoutMs } from './device.service.js';

export async function readAdminDashboard() {
  const { prisma } = await import('../config/database.js');
  const [dashboard] = await prisma.$queryRaw`
    WITH observation AS (SELECT date_trunc('milliseconds', statement_timestamp()) AS now),
    device_health AS (
      SELECT retired_at, CASE
        WHEN last_seen_at IS NULL OR last_seen_at < observation.now - ${deviceOfflineTimeoutMs} * interval '1 millisecond'
        THEN 'offline' ELSE status::text END AS effective
      FROM devices CROSS JOIN observation
    )
    SELECT observation.now AS "observedAt",
      (SELECT jsonb_build_object(
        'books', (SELECT count(*) FROM books), 'copies', count(*),
        'available', count(*) FILTER (WHERE status = 'available'),
        'awaitingBorrowerName', count(*) FILTER (WHERE status = 'awaiting_borrower_name'),
        'borrowed', count(*) FILTER (WHERE status = 'borrowed'),
        'archived', count(*) FILTER (WHERE status = 'archived')
      ) FROM book_copies) AS inventory,
      (SELECT jsonb_build_object(
        'bookcases', (SELECT count(*) FROM bookcases), 'shelves', (SELECT count(*) FROM shelves),
        'sections', count(*), 'requiringReconciliation', count(*) FILTER (WHERE requires_reconciliation)
      ) FROM sections) AS hierarchy,
      (SELECT jsonb_build_object(
        'active', count(*) FILTER (WHERE retired_at IS NULL), 'retired', count(*) FILTER (WHERE retired_at IS NOT NULL),
        'online', count(*) FILTER (WHERE retired_at IS NULL AND effective = 'online'),
        'offline', count(*) FILTER (WHERE retired_at IS NULL AND effective = 'offline'),
        'error', count(*) FILTER (WHERE retired_at IS NULL AND effective = 'error')
      ) FROM device_health) AS devices,
      (SELECT jsonb_build_object(
        'pending', count(*) FILTER (WHERE lifecycle_status = 'awaiting_borrower_name'),
        'confirmedOpen', count(*) FILTER (WHERE lifecycle_status = 'borrowed')
      ) FROM borrowings) AS borrowings,
      (SELECT jsonb_build_object('unresolved', count(*)) FROM weight_events
        WHERE resolution_status IN ('awaiting_candidate_selection', 'unmatched', 'awaiting_admin_resolution')) AS "weightEvents",
      (SELECT jsonb_build_object(
        'active', count(*) FILTER (WHERE state IN ('awaiting_baseline', 'awaiting_book', 'awaiting_stable_reading')),
        'failed', count(*) FILTER (WHERE state = 'failed')
      ) FROM registration_sessions) AS registrations,
      (SELECT jsonb_build_object(
        'queued', count(*) FILTER (WHERE processing_status = 'queued'),
        'reviewRequired', count(*) FILTER (WHERE processing_status = 'review_required')
      ) FROM weight_readings) AS readings
    FROM observation
  `;
  return dashboard;
}
