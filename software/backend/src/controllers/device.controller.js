import { sendError } from '../middleware/error-handler.js';
import { recordHeartbeat } from '../services/device.service.js';

const fields = new Set(['deviceId', 'firmwareVersion', 'status', 'reportedAt']);
const liveStatuses = new Set(['online', 'error']);
const utcTimestamp = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,3}))?Z$/;

function parseReportedAt(value) {
  const parts = typeof value === 'string' && utcTimestamp.exec(value);
  if (!parts) return null;
  const normal = `${parts[1]}.${(parts[2] ?? '').padEnd(3, '0')}Z`;
  const parsed = new Date(normal);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString() === normal ? parsed : null;
}

export async function postHeartbeat(request, response) {
  const { device, deviceReceivedAt: receivedAt } = response.locals;
  const body = request.body;
  if (!request.is('application/json') || !body || Array.isArray(body) ||
      typeof body !== 'object' || Object.keys(body).some((key) => !fields.has(key)) ||
      typeof body.deviceId !== 'string' || body.deviceId.toLowerCase() !== device.deviceId ||
      !liveStatuses.has(body.status) ||
      (body.firmwareVersion !== undefined && (
        typeof body.firmwareVersion !== 'string' || body.firmwareVersion.length > 64 ||
        !/^[A-Za-z0-9][A-Za-z0-9.+_-]*$/.test(body.firmwareVersion)
      ))) {
    return sendError(response, 400, 'VALIDATION_ERROR', 'Invalid heartbeat payload.');
  }

  const reportedAt = parseReportedAt(body.reportedAt);
  if (!reportedAt) return sendError(response, 400, 'VALIDATION_ERROR', 'reportedAt must be a valid UTC timestamp.');

  const age = receivedAt - reportedAt;
  if (age > 30_000 || age < -5_000) {
    return sendError(response, 409, 'HEARTBEAT_STALE', 'Heartbeat is outside the accepted time window.');
  }

  if (!await recordHeartbeat(device.deviceId, body.status, receivedAt)) {
    return sendError(response, 404, 'DEVICE_NOT_FOUND', 'Device not found.');
  }

  return response.status(200).json({ deviceId: device.deviceId, receivedAt });
}
