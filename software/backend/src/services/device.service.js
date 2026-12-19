export const deviceOfflineTimeoutMs = 30_000;

export function effectiveDeviceStatus({ status, lastSeenAt }, now = new Date()) {
  return lastSeenAt === null || now - lastSeenAt > deviceOfflineTimeoutMs ? 'offline' : status;
}

export async function findActiveDevice(deviceId) {
  const { prisma } = await import('../config/database.js');
  return prisma.device.findUnique({
    where: { deviceId, retiredAt: null },
    select: { deviceId: true, sectionId: true, type: true },
  });
}

export async function recordHeartbeat(deviceId, status, receivedAt) {
  const { prisma } = await import('../config/database.js');
  if (status === 'error') {
    const device = await findActiveDevice(deviceId);
    if (device?.type === 'weight_sensor') {
      return prisma.$transaction(async (transaction) => {
        await transaction.$queryRaw`SELECT section_id FROM sections WHERE section_id = ${device.sectionId}::uuid FOR UPDATE`;
        const { count } = await transaction.device.updateMany({
          where: { deviceId, sectionId: device.sectionId, retiredAt: null,
            OR: [{ lastSeenAt: null }, { lastSeenAt: { lte: receivedAt } }] },
          data: { status, lastSeenAt: receivedAt },
        });
        if (count) await transaction.$executeRaw`
          UPDATE sections SET requires_reconciliation = true,
            weight_evidence_after = GREATEST(weight_evidence_after, ${receivedAt}::timestamptz)
          WHERE section_id = ${device.sectionId}::uuid
        `;
        return count === 1 || Boolean(await transaction.device.findFirst({ where: { deviceId, retiredAt: null } }));
      });
    }
  }
  const { count } = await prisma.device.updateMany({
    where: {
      deviceId,
      retiredAt: null,
      OR: [{ lastSeenAt: null }, { lastSeenAt: { lte: receivedAt } }],
    },
    data: { status, lastSeenAt: receivedAt },
  });

  // An older request may lose to a newer receipt without changing its success response.
  return count === 1 || Boolean(await findActiveDevice(deviceId));
}
