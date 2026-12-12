import { effectiveDeviceStatus } from './device.service.js';
import { currentLeaseCommand, hasPotentiallyActiveLease, leaseProfile,
  queueManagedLocate, supportsLocateLease } from './locate-lease.service.js';

const locatePayload = { state: 'on', durationMs: 10_000 };
const locateLifetimeMs = 30_000;
const pollLimit = 20;
const terminalStatuses = new Set(['completed', 'failed', 'expired']);
const acknowledgementFields = {
  accepted: 'acceptedAt', completed: 'completedAt', failed: 'failedAt', expired: 'expiredAt',
};

function isLocateCommand(command) {
  return command.type === 'set_led' &&
    command.payload?.state === locatePayload.state &&
    command.payload?.durationMs === locatePayload.durationMs &&
    Object.keys(command.payload).length === Object.keys(locatePayload).length;
}

export async function acknowledgeDeviceCommand(deviceId, commandId, status, failureReason) {
  const { prisma } = await import('../config/database.js');
  return prisma.$transaction(async (transaction) => {
    // Locate also locks the LED before inspecting its commands.
    const [device] = await transaction.$queryRaw`
      SELECT section_id AS "sectionId", type::text AS type
      FROM devices
      WHERE device_id = ${deviceId}::uuid AND retired_at IS NULL
      FOR UPDATE
    `;
    if (!device) return { error: 'DEVICE_NOT_FOUND' };
    if (device.type !== 'led') return { error: 'DEVICE_TYPE_UNSUPPORTED' };

    const [command] = await transaction.$queryRaw`
      SELECT section_id AS "sectionId", type::text AS type, payload, status::text AS status,
             accepted_at AS "acceptedAt", expires_at AS "expiresAt", failure_reason AS "failureReason"
      FROM device_commands
      WHERE command_id = ${commandId}::uuid AND device_id = ${deviceId}::uuid
      FOR UPDATE
    `;
    if (!command) return { error: 'COMMAND_NOT_FOUND' };
    if (device.sectionId !== command.sectionId) return { error: 'DEVICE_ASSIGNMENT_CHANGED' };
    const legacy = isLocateCommand(command);
    const managed = command.type === 'set_led' && supportsLocateLease(deviceId) && leaseProfile(command.payload);
    if (!legacy && !managed) return { error: 'COMMAND_UNSUPPORTED' };

    const result = { commandId, status };
    if (terminalStatuses.has(command.status)) {
      return command.status === status && (status !== 'failed' || command.failureReason === failureReason)
        ? result : { error: 'COMMAND_STATE_CONFLICT' };
    }

    const now = new Date();
    const remaining = command.expiresAt - now;
    if (status === 'expired') {
      if (remaining > 0) return { error: 'COMMAND_NOT_EXPIRED' };
    } else {
      if (remaining <= 0) return { error: 'COMMAND_EXPIRED' };
      if (status !== 'accepted' && command.status !== 'accepted') {
        return { error: 'COMMAND_STATE_CONFLICT' };
      }
      if (status === 'accepted' && managed) {
        const current = await currentLeaseCommand(transaction, deviceId, device.sectionId);
        if (current?.commandId !== commandId) return { error: 'COMMAND_STATE_CONFLICT' };
      }
      if (status === 'accepted' && legacy && remaining <= locatePayload.durationMs) {
        return { error: 'COMMAND_INSUFFICIENT_TIME' };
      }
      if (status === 'completed' && legacy) {
        if (command.acceptedAt === null) return { error: 'COMMAND_STATE_CONFLICT' };
        const earliestCompletion = command.acceptedAt.getTime() + command.payload.durationMs;
        if (now.getTime() < earliestCompletion) return { error: 'COMMAND_COMPLETION_TOO_EARLY' };
      }
      if (command.status === status) return result;
    }

    await transaction.deviceCommand.update({
      where: { commandId },
      data: { status, [acknowledgementFields[status]]: now, ...(status === 'failed' && { failureReason }) },
    });
    return result;
  }, { isolationLevel: 'ReadCommitted' });
}

export async function listQueuedLedCommands(deviceId) {
  const { prisma } = await import('../config/database.js');
  if (supportsLocateLease(deviceId)) {
    return prisma.$transaction(async (transaction) => {
      await transaction.$queryRaw`SET TRANSACTION READ ONLY`;
      const { device, items, error } = await legacyPoll(transaction, deviceId);
      if (error) return { error };
      if (items.length) return { items };
      const command = await currentLeaseCommand(transaction, deviceId, device.sectionId);
      if (command?.status !== 'queued' || command.expiresAt <= device.checkedAt || !leaseProfile(command.payload)) {
        return { items: [] };
      }
      const { commandId, sectionId, type, issuedAt, expiresAt, payload } = command;
      const { borrowingId: _borrowingId, ...wirePayload } = payload;
      return { items: [{ commandId, deviceId, sectionId, type, issuedAt, expiresAt, payload: wirePayload }] };
    }, { isolationLevel: 'RepeatableRead' });
  }
  const { items, error } = await legacyPoll(prisma, deviceId);
  return error ? { error } : { items };
}

async function legacyPoll(client, deviceId) {
  // Read health, assignment, and eligible commands from the same database snapshot.
  const rows = await client.$queryRaw`
    SELECT device.type::text AS "deviceType", device.status::text AS status, device.last_seen_at AS "lastSeenAt",
           device.section_id AS "sectionId",
           statement_timestamp() AS "checkedAt",
           command.command_id AS "commandId", command.device_id AS "deviceId",
           command.type::text AS type,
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
  return { device, items };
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

    const result = await queueSectionLed(transaction, copy.sectionId, false, copyId);
    if (result.error) return result;
    return { commandId: result.commandId };
  }, { isolationLevel: 'ReadCommitted' });
}

export async function queueSectionLed(transaction, sectionId, nowait = false, copyId) {
    // Administrator operations already hold the Section lock. A public Locate
    // can hold the LED while waiting on its Section foreign-key reference.
    const query = nowait ? await transaction.$queryRaw`
      SELECT device_id AS "deviceId", status::text AS status, last_seen_at AS "lastSeenAt"
      FROM devices WHERE section_id = ${sectionId}::uuid AND type = 'led' AND retired_at IS NULL FOR UPDATE NOWAIT
    ` : await transaction.$queryRaw`
      SELECT device_id AS "deviceId", status::text AS status, last_seen_at AS "lastSeenAt"
      FROM devices WHERE section_id = ${sectionId}::uuid AND type = 'led' AND retired_at IS NULL FOR UPDATE
    `;
    const [led] = query;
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
  if (copyId && supportsLocateLease(led.deviceId)) {
    const [legacyOutstanding] = await transaction.$queryRaw`
      SELECT command_id FROM device_commands WHERE device_id = ${led.deviceId}::uuid
        AND status IN ('queued', 'accepted') AND expires_at > ${issuedAt}
        AND NOT COALESCE(payload->>'mode' IN ('locate_lease','locate_deadline','locate_release'), false)
      LIMIT 1
    `;
    if (legacyOutstanding || outstanding.some((command) => !leaseProfile(command.payload))) {
      return { error: 'LED_COMMAND_IN_PROGRESS' };
    }
    return queueManagedLocate(transaction, led, sectionId, copyId, issuedAt);
  }
  if (await hasPotentiallyActiveLease(transaction, led.deviceId, issuedAt)) return { error: 'LED_COMMAND_IN_PROGRESS' };
    if (outstanding.length > 0) {
      const [command] = outstanding;
      if (outstanding.length === 1 && command.status === 'queued' &&
          command.sectionId === sectionId && isLocateCommand(command)) {
        return { commandId: command.commandId };
      }
      return { error: 'LED_COMMAND_IN_PROGRESS' };
    }

    const command = await transaction.deviceCommand.create({
      data: {
        deviceId: led.deviceId,
        sectionId,
        type: 'set_led',
        status: 'queued',
        payload: locatePayload,
        issuedAt,
        expiresAt: new Date(issuedAt.getTime() + locateLifetimeMs),
      },
      select: { commandId: true, deviceId: true, sectionId: true, status: true, issuedAt: true, expiresAt: true, payload: true },
    });
    const { payload, ...persisted } = command;
    return { commandId: command.commandId, created: { ...persisted, ...payload } };
}
