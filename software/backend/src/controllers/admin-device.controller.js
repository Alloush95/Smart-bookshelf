import { adminAuthRequired } from '../middleware/admin-auth.js';
import { sendError } from '../middleware/error-handler.js';
import { adminDeviceCursorScope, listAdminDevices, queueMaintenancePulse, registerAdminDevice, retireAdminDevice, updateAdminDevice } from '../services/admin-device.service.js';
import { decodeCursor, isInventoryId } from '../services/inventory.service.js';
import { sourceIdentifier } from '../services/weight-reading.service.js';
import { validatedMetadata } from './metadata-validation.js';
import { queryIssue } from './query-validation.js';

const types = new Set(['weight_sensor', 'led']);
const lifecycles = new Set(['active', 'retired', 'all']);
const queryFields = new Set(['sectionId', 'type', 'lifecycle', 'limit', 'cursor']);
const limits = new Map([['sectionId', 36], ['type', 13], ['hardwareAddress', 128], ['sensorId', 128]]);
const required = ['sectionId', 'type', 'hardwareAddress'];
const updateLimits = new Map([['sectionId', 36], ['hardwareAddress', 128], ['sensorId', 128]]);
const registrationErrors = {
  capacityRequired: [409, 'SECTION_CAPACITY_CONFIGURATION_REQUIRED', 'Configure the section weight capacity before commissioning a sensor.'],
  missing: [404, 'SECTION_NOT_FOUND', 'Section not found.'],
  invalidStructure: [409, 'SHELF_STRUCTURE_INVALID', 'The shelf does not have the required section structure.'],
  assignmentConflict: [409, 'DEVICE_ASSIGNMENT_CONFLICT', 'An active device of this type is already assigned.'],
  registrationActive: [409, 'SECTION_REGISTRATION_ACTIVE', 'An active physical-copy registration prevents device registration.'],
  busy: [503, 'SERVICE_UNAVAILABLE', 'Device registration is temporarily unavailable.'],
};
const updateErrors = {
  ...registrationErrors,
  invalid: [400, 'VALIDATION_ERROR', 'Invalid device correction request.'],
  deviceMissing: [404, 'DEVICE_NOT_FOUND', 'Device not found.'],
  retired: [409, 'DEVICE_RETIRED', 'A retired device cannot be updated.'],
  notPristine: [409, 'DEVICE_NOT_PRISTINE', 'The device has recorded evidence of use.'],
  provisioned: [409, 'DEVICE_PROVISIONED', 'The device is in the running controller scope.'],
  provisioningUnknown: [503, 'SERVICE_UNAVAILABLE', 'Device provisioning state is unavailable.'],
  busy: [503, 'SERVICE_UNAVAILABLE', 'Device correction is temporarily unavailable.'],
};

export async function getAdminDevices(request, response) {
  const { query } = request;
  const { sectionId, type, lifecycle = 'active', cursor, limit = 20 } = query;
  if (queryIssue(query, queryFields) || request.body !== undefined ||
      Number(request.get('Content-Length')) > 0 || request.get('Transfer-Encoding') ||
      (sectionId !== undefined && !isInventoryId(sectionId)) ||
      (type !== undefined && !types.has(type)) || !lifecycles.has(lifecycle)) {
    return sendError(response, 400, 'VALIDATION_ERROR', 'Invalid device list request.');
  }
  const filters = { sectionId: sectionId?.toLowerCase(), type, lifecycle };
  const afterDeviceId = cursor === undefined ? undefined : decodeCursor(cursor, adminDeviceCursorScope(filters));
  if (afterDeviceId === null) return sendError(response, 400, 'VALIDATION_ERROR', 'Invalid device list cursor.');
  return response.status(200).json(await listAdminDevices({ filters, limit: Number(limit), afterDeviceId }));
}

export async function postAdminDevice(request, response) {
  const data = validatedMetadata(request, limits, required, 'sensorId');
  if (!data || !isInventoryId(request.body.sectionId) || !types.has(request.body.type) ||
      (data.type === 'weight_sensor'
        ? typeof request.body.sensorId !== 'string' || !sourceIdentifier.test(request.body.sensorId)
        : data.sensorId != null)) {
    return sendError(response, 400, 'VALIDATION_ERROR', 'Invalid device registration request.');
  }
  const result = await registerAdminDevice(response.locals.adminAuth, {
    ...data, sectionId: data.sectionId.toLowerCase(), sensorId: data.sensorId ?? null,
  });
  if (result.outcome === 'unauthorized') return adminAuthRequired(response);
  if (result.outcome) return sendError(response, ...registrationErrors[result.outcome]);
  return response.status(201).json(result.device);
}

export async function patchAdminDevice(request, response, isDeviceProvisioned) {
  const { deviceId } = request.params;
  const data = validatedMetadata(request, updateLimits, [], 'sensorId');
  if (!isInventoryId(deviceId) || !data ||
      (data.sectionId !== undefined && !isInventoryId(request.body.sectionId)) ||
      (typeof data.sensorId === 'string' && !sourceIdentifier.test(request.body.sensorId))) {
    return sendError(response, ...updateErrors.invalid);
  }
  if (data.sectionId !== undefined) data.sectionId = data.sectionId.toLowerCase();
  const result = await updateAdminDevice(response.locals.adminAuth, deviceId.toLowerCase(), data, isDeviceProvisioned);
  if (result.outcome === 'unauthorized') return adminAuthRequired(response);
  if (result.outcome) return sendError(response, ...updateErrors[result.outcome]);
  return response.status(200).json(result.device);
}

export async function deleteAdminDevice(request, response) {
  const { deviceId } = request.params;
  if (!isInventoryId(deviceId) || Object.keys(request.query).length || request.body !== undefined ||
      Number(request.get('Content-Length')) > 0 || request.get('Transfer-Encoding')) {
    return sendError(response, 400, 'VALIDATION_ERROR', 'Supply a valid Device UUID without body or query parameters.');
  }
  const { outcome } = await retireAdminDevice(response.locals.adminAuth, deviceId.toLowerCase());
  if (outcome === 'unauthorized') return adminAuthRequired(response);
  if (outcome === 'done') return response.status(204).end();
  if (outcome === 'commandInProgress') return sendError(response, 409, 'LED_COMMAND_IN_PROGRESS', 'The LED has an outstanding command.');
  return sendError(response, ...updateErrors[outcome]);
}

export async function postMaintenancePulse(request, response) {
  const { sectionId } = request.params;
  const { body, query } = request;
  if (!isInventoryId(sectionId) || Object.keys(query).length || !request.is('application/json') ||
      !body || Object.getPrototypeOf(body) !== Object.prototype ||
      Object.keys(body).length !== 2 || body.state !== 'on' || body.durationMs !== 10000) {
    return sendError(response, 400, 'VALIDATION_ERROR', 'Supply a valid Section UUID and a 10000 ms ON pulse.');
  }
  const result = await queueMaintenancePulse(response.locals.adminAuth, sectionId.toLowerCase());
  if (result.outcome === 'unauthorized') return adminAuthRequired(response);
  if (['LED_NOT_ASSIGNED', 'LED_UNAVAILABLE', 'LED_COMMAND_IN_PROGRESS'].includes(result.outcome)) {
    return sendError(response, 409, result.outcome, 'The requested LED pulse cannot be queued.');
  }
  if (result.outcome) return sendError(response, ...registrationErrors[result.outcome]);
  return response.status(202).json({ commandId: result.commandId, status: 'queued' });
}
