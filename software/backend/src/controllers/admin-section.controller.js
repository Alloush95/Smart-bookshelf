import { adminAuthRequired } from '../middleware/admin-auth.js';
import { sendError } from '../middleware/error-handler.js';
import { holdSection } from '../services/admin-section.service.js';
import { isInventoryId } from '../services/inventory.service.js';
import { weightMilligramsFromLiteral } from '../services/weight-reading.service.js';

export async function patchSectionHold(request, response) {
  const { body, query, params: { sectionId } } = request;
  if (!isInventoryId(sectionId) || Object.keys(query).length || !request.is('application/json') ||
      !body || Object.getPrototypeOf(body) !== Object.prototype ||
      Object.keys(body).length !== 1) {
    return sendError(response, 400, 'VALIDATION_ERROR', 'Invalid section update.');
  }
  const literal = request.body.maxWeightGrams;
  const capacity = typeof literal === 'number' && weightMilligramsFromLiteral(String(literal)) > 0n ? String(literal) : undefined;
  if (capacity === undefined && body.requiresReconciliation !== true) {
    return sendError(response, 400, 'VALIDATION_ERROR', 'Supply only requiresReconciliation: true or a positive maxWeightGrams.');
  }
  const result = await holdSection(response.locals.adminAuth, sectionId.toLowerCase(), capacity);
  if (result.outcome === 'unauthorized') return adminAuthRequired(response);
  if (result.outcome === 'missing') return sendError(response, 404, 'SECTION_NOT_FOUND', 'Section not found.');
  if (result.outcome === 'registrationActive') {
    return sendError(response, 409, 'SECTION_REGISTRATION_ACTIVE', 'An active registration prevents the reconciliation hold.');
  }
  if (result.outcome === 'busy') return sendError(response, 503, 'SERVICE_UNAVAILABLE', 'Section management is temporarily unavailable.');
  const capacityErrors = { capacityRegistration: 'REGISTRATION_ACTIVE',
    capacityReserved: 'SECTION_CAPACITY_BELOW_RESERVED_WEIGHT', capacityMeasured: 'SECTION_CAPACITY_BELOW_MEASURED_WEIGHT',
    capacityMeasurement: 'SECTION_CAPACITY_MEASUREMENT_UNVERIFIED' };
  if (capacityErrors[result.outcome]) {
    return sendError(response, 409, capacityErrors[result.outcome], 'The section capacity cannot be changed.', result.details);
  }
  return response.status(200).json(result.section);
}
