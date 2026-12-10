import { effectiveDeviceStatus } from './device.service.js';

const locatePayload = { state: 'on', durationMs: 10_000 };
const locateLifetimeMs = 30_000;

export async function queueLocate(copyId) {
  const { prisma } = await import('../config/database.js');
  return prisma.$transaction(async (transaction) => {
    // Keep availability and assignment stable until the command is committed.
    const [copy] = await transaction.$queryRaw`
      SELECT section_id AS "sectionId", status::text AS status
      FROM book_copies
      WHERE copy_id = ${copyId}::uuid
      FOR SHARE
    `;
    if (!copy || copy.status === 'archived') return { error: 'COPY_NOT_FOUND' };
    if (copy.status !== 'available') return { error: 'COPY_UNAVAILABLE' };

    // Requests for different copies in the same section serialize on the same LED.
    const [led] = await transaction.$queryRaw`
      SELECT device_id AS "deviceId", status::text AS status, last_seen_at AS "lastSeenAt"
      FROM devices
      WHERE section_id = ${copy.sectionId}::uuid AND type = 'led' AND retired_at IS NULL
      FOR UPDATE
    `;
    if (!led) return { error: 'LED_NOT_ASSIGNED' };

    const issuedAt = new Date();
    if (effectiveDeviceStatus(led, issuedAt) !== 'online') return { error: 'LED_UNAVAILABLE' };

    const outstanding = await transaction.deviceCommand.findMany({
      where: {
        deviceId: led.deviceId,
        status: { in: ['queued', 'accepted'] },
        expiresAt: { gt: issuedAt },
      },
      take: 2,
      select: { commandId: true, sectionId: true, type: true, status: true, payload: true },
    });
    if (outstanding.length > 0) {
      const [command] = outstanding;
      if (outstanding.length === 1 && command.status === 'queued' &&
          command.sectionId === copy.sectionId && command.type === 'set_led' &&
          command.payload?.state === locatePayload.state &&
          command.payload?.durationMs === locatePayload.durationMs &&
          Object.keys(command.payload).length === Object.keys(locatePayload).length) {
        return { commandId: command.commandId };
      }
      return { error: 'LED_COMMAND_IN_PROGRESS' };
    }

    return transaction.deviceCommand.create({
      data: {
        deviceId: led.deviceId,
        sectionId: copy.sectionId,
        type: 'set_led',
        status: 'queued',
        payload: locatePayload,
        issuedAt,
        expiresAt: new Date(issuedAt.getTime() + locateLifetimeMs),
      },
      select: { commandId: true },
    });
  }, { isolationLevel: 'ReadCommitted' });
}
