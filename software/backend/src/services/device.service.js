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
