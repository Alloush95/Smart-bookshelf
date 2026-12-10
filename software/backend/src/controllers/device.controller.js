import { sendError } from '../middleware/error-handler.js';
import { recordHeartbeat } from '../services/device.service.js';
import { listQueuedLedCommands } from '../services/device-command.service.js';

const fields = new Set(['deviceId', 'firmwareVersion', 'status', 'reportedAt']);
const liveStatuses = new Set(['online', 'error']);
const utcTimestamp = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,3}))?Z$/;

export async function getDeviceCommands(request, response) {
  if (Object.keys(request.query).length > 0) {
    return sendError(response, 400, 'VALIDATION_ERROR', 'Command polling does not accept query parameters.');
  }
  const { device } = response.locals;
  if (device.type !== 'led') {
    return sendError(response, 403, 'DEVICE_TYPE_UNSUPPORTED', 'Only LED devices can poll for commands.');
  }
  const result = await listQueuedLedCommands(device.deviceId);
  if (result.error === 'DEVICE_NOT_FOUND') {
    return sendError(response, 404, result.error, 'Device not found.');
  }
  if (result.error === 'LED_UNAVAILABLE') {
    return sendError(response, 409, result.error, 'The assigned LED is not online.');
  }
  if (result.error === 'DEVICE_TYPE_UNSUPPORTED') {
    return sendError(response, 403, result.error, 'Only LED devices can poll for commands.');
  }
  return response.status(200).json(result);
}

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
