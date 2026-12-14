import { sendError } from '../middleware/error-handler.js';
import { recordHeartbeat } from '../services/device.service.js';
import { acknowledgeDeviceCommand, listQueuedLedCommands } from '../services/device-command.service.js';
import { prepareLocateLease } from '../services/locate-lease.service.js';
import { isInventoryId } from '../services/inventory.service.js';
import { ingestWeightReading, parseReadingNumbers, sourceIdentifier } from '../services/weight-reading.service.js';

const fields = new Set(['deviceId', 'firmwareVersion', 'status', 'reportedAt']);
const liveStatuses = new Set(['online', 'error']);
const readingFields = new Set([
  'readingId', 'deviceId', 'sectionId', 'sensorId', 'weightGrams', 'stable', 'sequence', 'measuredAt',
]);
const readingErrors = {
  VALIDATION_ERROR: [400, 'Weight exceeds the configured measurement capacity.'],
  DEVICE_NOT_FOUND: [404, 'Device not found.'],
  DEVICE_TYPE_UNSUPPORTED: [403, 'Only weight sensors can submit readings.'],
  DEVICE_ASSIGNMENT_CHANGED: [409, 'The reading does not match the device assignment.'],
  SENSOR_NOT_CONFIGURED: [409, 'The weight sensor is not configured.'],
  READING_ID_CONFLICT: [409, 'The message ID already identifies a different reading.'],
  READING_SEQUENCE_CONFLICT: [409, 'The reading sequence has already been consumed.'],
  READING_SEQUENCE_GAP: [409, 'An earlier reading sequence is missing.'],
};
const acknowledgementStatuses = new Set(['accepted', 'completed', 'failed', 'expired']);
const acknowledgementErrors = {
  DEVICE_NOT_FOUND: [404, 'Device not found.'],
  DEVICE_TYPE_UNSUPPORTED: [403, 'Only LED devices can acknowledge commands.'],
  COMMAND_NOT_FOUND: [404, 'Command not found.'],
  DEVICE_ASSIGNMENT_CHANGED: [409, 'The command no longer matches the device assignment.'],
  COMMAND_UNSUPPORTED: [409, 'The command type or payload is unsupported.'],
  COMMAND_STATE_CONFLICT: [409, 'The acknowledgement conflicts with the command state.'],
  COMMAND_EXPIRED: [409, 'The command deadline has passed.'],
  COMMAND_NOT_EXPIRED: [409, 'The command deadline has not passed.'],
  COMMAND_INSUFFICIENT_TIME: [409, 'Insufficient time remains to execute the timed command.'],
  COMMAND_COMPLETION_TOO_EARLY: [409, 'The timed command duration has not elapsed since acceptance.'],
};
const utcTimestamp = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,3}))?Z$/;

export async function postCommandAcknowledgement(request, response) {
  const { commandId } = request.params;
  if (!isInventoryId(commandId)) {
    return sendError(response, 400, 'VALIDATION_ERROR', 'Command ID must be a UUID.');
  }

  const body = request.body;
  if (!request.is('application/json') || !body || Array.isArray(body) ||
      typeof body !== 'object' || Object.keys(body).some((key) => key !== 'status' && key !== 'failureReason') ||
      !acknowledgementStatuses.has(body.status) ||
      (body.status === 'failed'
        ? typeof body.failureReason !== 'string' || /[^ -~]/.test(body.failureReason) ||
          !body.failureReason.trim() || body.failureReason.length > 160
        : Object.hasOwn(body, 'failureReason'))) {
    return sendError(response, 400, 'VALIDATION_ERROR', 'Invalid command acknowledgement payload.');
  }

  const result = await acknowledgeDeviceCommand(
    response.locals.device.deviceId, commandId.toLowerCase(), body.status, body.failureReason?.trim(),
  );
  if (result.error) {
    const [status, message] = acknowledgementErrors[result.error];
    return sendError(response, status, result.error, message);
  }
  return response.status(200).json(result);
}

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

export async function postWeightReading(request, response) {
  const { device, deviceReceivedAt: receivedAt } = response.locals;
  if (device.type !== 'weight_sensor') {
    return sendError(response, 403, 'DEVICE_TYPE_UNSUPPORTED', 'Only weight sensors can submit readings.');
  }
  const body = request.body;
  if (!request.is('application/json') || !body || Array.isArray(body) ||
      typeof body !== 'object' || Object.keys(body).length !== readingFields.size ||
      Object.keys(body).some((field) => !readingFields.has(field)) ||
      typeof body.deviceId !== 'string' || body.deviceId.toLowerCase() !== device.deviceId ||
      typeof body.sectionId !== 'string' || !isInventoryId(body.sectionId) ||
      typeof body.readingId !== 'string' || !sourceIdentifier.test(body.readingId) ||
      typeof body.sensorId !== 'string' || !sourceIdentifier.test(body.sensorId) ||
      typeof body.stable !== 'boolean') {
    return sendError(response, 400, 'VALIDATION_ERROR', 'Invalid weight reading payload.');
  }

  const numbers = parseReadingNumbers(body);
  const measuredAt = parseReportedAt(body.measuredAt);
  if (!numbers || !measuredAt) {
    return sendError(response, 400, 'VALIDATION_ERROR', 'Invalid weight, sequence, or measurement timestamp.');
  }
  const sectionId = body.sectionId.toLowerCase();
  if (sectionId !== device.sectionId) {
    return sendError(response, 409, 'DEVICE_ASSIGNMENT_CHANGED', 'The reading does not match the device assignment.');
  }
  const { weightGrams, weightMilligrams, sequence } = numbers;
  const result = await ingestWeightReading({
    deviceId: device.deviceId, sectionId, deviceMessageId: body.readingId, sensorId: body.sensorId,
    weightGrams, stable: body.stable, sequence, measuredAt, receivedAt,
  }, weightMilligrams);
  if (result.error === 'READING_SERVICE_UNAVAILABLE') {
    return sendError(response, 503, 'SERVICE_UNAVAILABLE', 'Weight reading ingestion is unavailable.');
  }
  if (result.error) {
    const [status, message] = readingErrors[result.error];
    return sendError(response, status, result.error, message);
  }
  return response.status(result.created ? 201 : 200).json(result.reading);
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
  if (body.status === 'online') {
    try {
      await prepareLocateLease(device);
    } catch {
      // The heartbeat is already committed. A later receipt can retry preparation.
      console.error(JSON.stringify({ code: 'LED_LEASE_PREPARATION_FAILED' }));
    }
  }

  return response.status(200).json({ deviceId: device.deviceId, receivedAt });
}
