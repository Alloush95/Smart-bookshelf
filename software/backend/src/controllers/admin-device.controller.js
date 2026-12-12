import { adminAuthRequired } from '../middleware/admin-auth.js';
import { sendError } from '../middleware/error-handler.js';
import { adminDeviceCursorScope, listAdminDevices, registerAdminDevice } from '../services/admin-device.service.js';
import { decodeCursor, isInventoryId } from '../services/inventory.service.js';
import { sourceIdentifier } from '../services/weight-reading.service.js';
import { validatedMetadata } from './metadata-validation.js';
import { queryIssue } from './query-validation.js';

const types = new Set(['weight_sensor', 'led']);
const lifecycles = new Set(['active', 'retired', 'all']);
const queryFields = new Set(['sectionId', 'type', 'lifecycle', 'limit', 'cursor']);
const limits = new Map([['sectionId', 36], ['type', 13], ['hardwareAddress', 128], ['sensorId', 128]]);
const required = ['sectionId', 'type', 'hardwareAddress'];
const registrationErrors = {
  missing: [404, 'SECTION_NOT_FOUND', 'Section not found.'],
  invalidStructure: [409, 'SHELF_STRUCTURE_INVALID', 'The shelf does not have the required section structure.'],
  assignmentConflict: [409, 'DEVICE_ASSIGNMENT_CONFLICT', 'An active device of this type is already assigned.'],
  registrationActive: [409, 'SECTION_REGISTRATION_ACTIVE', 'An active physical-copy registration prevents device registration.'],
  busy: [503, 'SERVICE_UNAVAILABLE', 'Device registration is temporarily unavailable.'],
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
