import { recordAdminAudit } from './admin-audit.js';
import { capacityConflict, sectionCapacity } from './section-capacity.service.js';
import { lockAdminSections, setSectionReconciliation } from './admin-section.service.js';
import { authorizeAdminTransaction } from './admin-sessions.js';
import { isResolutionLockBusy, lockWeightResolution } from './resolution-locks.js';
import { activeRegistrationStates, baselineBlockReason, baselineEvidenceBlockReason, isWeightNoiseTolerance } from './weight-detection.service.js';
import { hasUnanchoredProcessedReading } from './weight-resolution.service.js';

const select = { copyId: true, bookId: true, sectionId: true, registeredWeight: true, status: true,
  archivedAt: true, archivedByAdminId: true, archiveReason: true };
const policy = { entityType: 'book_copy', operation: 'update', idField: 'copyId',
  reasons: ['copy_archived', 'section_reassigned'], fields: {
  copyId: { type: 'uuid' }, bookId: { type: 'uuid' }, sectionId: { type: 'uuid' }, status: { type: 'text' },
  archivedAt: { type: 'timestamp', nullable: true }, archivedByAdminId: { type: 'uuid', nullable: true },
} };

function snapshot({ copyId, bookId, sectionId, status, archivedAt, archivedByAdminId }) {
  return { copyId, bookId, sectionId, status, archivedAt, archivedByAdminId };
}

export async function correctAdminCopy(context, copyId, { sectionId, reason }) {
  const { prisma } = await import('../config/database.js');
  try {
    return await prisma.$transaction(async (transaction) => {
      await transaction.$queryRaw`SELECT set_config('lock_timeout', '2s', true)`;
      const proof = await authorizeAdminTransaction(transaction, context);
      if (!proof) return { outcome: 'unauthorized' };
      await lockWeightResolution(transaction);
      const where = { copyId };
      const candidate = await transaction.bookCopy.findUnique({ where, select: { sectionId: true } });
      if (!candidate) return { outcome: 'missing' };
      const affected = [...new Set([candidate.sectionId, sectionId ?? candidate.sectionId])];
      const locked = await lockAdminSections(transaction, affected);
      if (locked.outcome) return locked;
      const [row] = await transaction.$queryRaw`
        SELECT copy_id FROM book_copies WHERE copy_id = ${copyId}::uuid FOR UPDATE NOWAIT
      `;
      if (!row) return { outcome: 'missing' };
      const prior = await transaction.bookCopy.findUniqueOrThrow({ where, select });
      if (prior.sectionId !== candidate.sectionId) return { outcome: 'busy' };
      if (reason !== undefined && prior.status === 'archived' && prior.archiveReason === reason) return { copy: prior };
      if (prior.status !== 'available' || prior.archivedAt !== null ||
          await transaction.borrowing.findFirst({
            where: { copyId, lifecycleStatus: { in: ['awaiting_borrower_name', 'borrowed'] } },
            select: { borrowingId: true },
          })) return { outcome: 'conflict' };
      if (sectionId === prior.sectionId) return { copy: prior };
      if (locked.sections.length !== affected.length) return { outcome: 'sectionMissing' };
      const [pending] = await transaction.$queryRaw`
        SELECT section.section_id FROM sections AS section
        WHERE section.section_id = ANY(${affected}::uuid[]) AND (
          EXISTS (SELECT 1 FROM weight_events WHERE section_id = section.section_id
            AND resolution_status IN ('awaiting_candidate_selection','unmatched','awaiting_admin_resolution'))
          OR EXISTS (SELECT 1 FROM weight_readings WHERE section_id = section.section_id
            AND (processing_status = 'queued' OR (processing_status = 'review_required'
              AND reading_id IS DISTINCT FROM section.baseline_reading_id)))
        ) LIMIT 1
      `;
      if (pending || await transaction.registrationSession.findFirst({
        where: { sectionId: { in: affected }, state: { in: activeRegistrationStates } }, select: { registrationId: true },
      })) return { outcome: 'evidence' };
      const anchoredSections = await transaction.section.findMany({
        where: { sectionId: { in: affected }, baselineReadingId: { not: null } },
        include: {
          baselineReading: true,
          devices: { where: { type: 'weight_sensor', retiredAt: null }, select: { deviceId: true, sensorId: true } },
        },
      });
      const noise = process.env.SMART_BOOKSHELF_WEIGHT_NOISE_GRAMS ?? '5';
      for (const section of anchoredSections) {
        const [sensor] = section.devices;
        if (!sensor?.sensorId?.trim() || baselineBlockReason(section, section.baselineReading, sensor) ||
            await baselineEvidenceBlockReason(transaction, section, section.baselineReading) ||
            !isWeightNoiseTolerance(noise) || await hasUnanchoredProcessedReading(transaction, section.sectionId, noise)) {
          return { outcome: 'evidence' };
        }
      }
      let data = { sectionId };
      if (sectionId !== undefined) {
        const destination = await transaction.section.findUniqueOrThrow({ where: { sectionId } });
        const full = capacityConflict(sectionId, await sectionCapacity(transaction, destination), prior.registeredWeight.toFixed());
        if (full) return full;
      }
      if (reason !== undefined) {
        const [{ now }] = await transaction.$queryRaw`SELECT date_trunc('milliseconds', clock_timestamp()) AS now`;
        data = { status: 'archived', archivedAt: now, archivedByAdminId: proof.admin.adminId, archiveReason: reason };
      }
      const copy = await transaction.bookCopy.update({ where, data, select });
      await recordAdminAudit(transaction, proof, policy, {
        entityId: copyId, previousData: snapshot(prior), newData: snapshot(copy),
        reason: reason === undefined ? 'section_reassigned' : 'copy_archived',
      });
      for (const section of locked.sections) {
        await setSectionReconciliation(transaction, proof, section, 'inventory_corrected');
      }
      return { copy };
    }, { isolationLevel: 'ReadCommitted', maxWait: 2000, timeout: 5000 });
  } catch (error) {
    if (isResolutionLockBusy(error) || ['P2028', 'P2034'].includes(error.code)) return { outcome: 'busy' };
    throw error;
  }
}
