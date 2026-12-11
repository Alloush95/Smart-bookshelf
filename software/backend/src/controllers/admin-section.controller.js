import { adminAuthRequired } from '../middleware/admin-auth.js';
import { sendError } from '../middleware/error-handler.js';
import { holdSection } from '../services/admin-section.service.js';
import { isInventoryId } from '../services/inventory.service.js';

export async function patchSectionHold(request, response) {
  const { body, query, params: { sectionId } } = request;
  if (!isInventoryId(sectionId) || Object.keys(query).length || !request.is('application/json') ||
      !body || Object.getPrototypeOf(body) !== Object.prototype ||
      Object.keys(body).length !== 1 || !Object.hasOwn(body, 'requiresReconciliation') ||
      body.requiresReconciliation !== true) {
    return sendError(response, 400, 'VALIDATION_ERROR', 'Supply a valid section UUID and only requiresReconciliation: true.');
  }
  const result = await holdSection(response.locals.adminAuth, sectionId.toLowerCase());
  if (result.outcome === 'unauthorized') return adminAuthRequired(response);
  if (result.outcome === 'missing') return sendError(response, 404, 'SECTION_NOT_FOUND', 'Section not found.');
  if (result.outcome === 'registrationActive') {
    return sendError(response, 409, 'SECTION_REGISTRATION_ACTIVE', 'An active registration prevents the reconciliation hold.');
  }
  if (result.outcome === 'busy') return sendError(response, 503, 'SERVICE_UNAVAILABLE', 'Section management is temporarily unavailable.');
  return response.status(200).json(result.section);
}
