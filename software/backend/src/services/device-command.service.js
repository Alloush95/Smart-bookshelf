import { effectiveDeviceStatus } from './device.service.js';

const locatePayload = { state: 'on', durationMs: 10_000 };
const locateLifetimeMs = 30_000;
const pollLimit = 20;

export async function listQueuedLedCommands(deviceId) {
  const { prisma } = await import('../config/database.js');
  // Read health, assignment, and eligible commands from the same database snapshot.
  const rows = await prisma.$queryRaw`
    SELECT device.type::text AS "deviceType", device.status::text AS status, device.last_seen_at AS "lastSeenAt",
           statement_timestamp() AS "checkedAt",
           command.command_id AS "commandId", command.device_id AS "deviceId",
           command.section_id AS "sectionId", command.type::text AS type,
           command.payload, command.issued_at AS "issuedAt", command.expires_at AS "expiresAt"
    FROM devices AS device
    LEFT JOIN LATERAL (
      SELECT command_id, device_id, section_id, type, payload, issued_at, expires_at
      FROM device_commands
      WHERE device_id = device.device_id AND section_id = device.section_id
        AND device.type = 'led' AND type = 'set_led' AND status = 'queued'
        AND expires_at > statement_timestamp() AND payload = ${locatePayload}::jsonb
      ORDER BY issued_at, command_id
      LIMIT ${pollLimit}
    ) AS command ON true
    WHERE device.device_id = ${deviceId}::uuid AND device.retired_at IS NULL
    ORDER BY command.issued_at, command.command_id
  `;
  const device = rows[0];
  if (!device) return { error: 'DEVICE_NOT_FOUND' };
  if (device.deviceType !== 'led') return { error: 'DEVICE_TYPE_UNSUPPORTED' };
  if (effectiveDeviceStatus(device, device.checkedAt) !== 'online') return { error: 'LED_UNAVAILABLE' };
  const items = rows.filter(({ commandId }) => commandId !== null).map(
    ({ commandId, deviceId, sectionId, type, payload, issuedAt, expiresAt }) =>
      ({ commandId, deviceId, sectionId, type, payload, issuedAt, expiresAt }),
  );
  return { items };
}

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
