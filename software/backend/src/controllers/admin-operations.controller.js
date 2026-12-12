import { sendError } from '../middleware/error-handler.js';
import { decodeCursor, isInventoryId } from '../services/inventory.service.js';
import { adminAuthRequired } from '../middleware/admin-auth.js';
import { correctAdminCopy } from '../services/admin-copy.service.js';
import { validatedMetadata } from './metadata-validation.js';
import { parseHistoryTime } from '../services/borrowing.service.js';
import { dismissAdminWeightEvent, getAdminWeightEventDetail, listAdminWeightEvents, openEventStatuses,
  weightEventCursorScope } from '../services/admin-weight-event.service.js';
import { queryIssue } from './query-validation.js';
import { selectAmbiguousRemoval } from '../services/weight-resolution.service.js';
import { matchingLimits } from '../services/weight-matching.service.js';
import { readAdminDashboard } from '../services/admin-dashboard.service.js';

const copyErrors = {
  missing: [404, 'COPY_NOT_FOUND', 'Copy not found.'],
  sectionMissing: [404, 'SECTION_NOT_FOUND', 'Section not found.'],
  conflict: [409, 'COPY_CORRECTION_CONFLICT', 'The copy or archive retry is ineligible.'],
  evidence: [409, 'SECTION_EVIDENCE_PENDING', 'Affected sections have pending evidence.'],
  busy: [503, 'SERVICE_UNAVAILABLE', 'Copy correction is temporarily unavailable.'],
};

async function writeCopy(request, response, field, limit) {
  const { copyId } = request.params;
  const data = validatedMetadata(request, new Map([[field, limit]]), [field]);
  if (!isInventoryId(copyId) || !data || (field === 'sectionId' && !isInventoryId(request.body.sectionId))) {
    return sendError(response, 400, 'VALIDATION_ERROR', 'Invalid copy correction request.');
  }
  if (data.sectionId) data.sectionId = data.sectionId.toLowerCase();
  const result = await correctAdminCopy(response.locals.adminAuth, copyId.toLowerCase(), data);
  if (result.outcome === 'unauthorized') return adminAuthRequired(response);
  if (result.outcome) return sendError(response, ...copyErrors[result.outcome]);
  return response.status(200).json(result.copy);
}

export const patchAdminCopy = (request, response) => writeCopy(request, response, 'sectionId', 36);
export const postAdminCopyArchive = (request, response) => writeCopy(request, response, 'reason', 240);
export const getAdminDashboard = async (_request, response) => response.status(200).json(await readAdminDashboard());

export async function getAdminRegistration(request, response) {
  const { registrationId } = request.params;
  if (!isInventoryId(registrationId)) return sendError(response, 400, 'VALIDATION_ERROR', 'Invalid registration UUID.');
  const { prisma } = await import('../config/database.js');
  const registration = await prisma.registrationSession.findUnique({
    where: { registrationId },
    select: {
      registrationId: true, sectionId: true, bookId: true, copyId: true, state: true, beforeReadingId: true,
      afterReadingId: true, beforeWeightGrams: true, afterWeightGrams: true, createdAt: true,
      completionRequestedAt: true, completedAt: true, failedAt: true,
    },
  });
  if (!registration) return sendError(response, 404, 'REGISTRATION_NOT_FOUND', 'Registration not found.');
  return response.status(200).json(registration);
}

const eventQuery = new Set(['sectionId', 'resolutionStatus', 'from', 'to', 'limit', 'cursor']);
const eventStatuses = new Set([...openEventStatuses, 'resolved', 'dismissed']);

export async function getAdminWeightEvents(request, response) {
  const { query } = request;
  const { resolutionStatus, sectionId, cursor, limit = 20 } = query;
  if (queryIssue(query, eventQuery) || Number(request.get('Content-Length')) > 0 || request.get('Transfer-Encoding') ||
      (sectionId !== undefined && !isInventoryId(sectionId)) ||
      (resolutionStatus !== undefined && !eventStatuses.has(resolutionStatus))) {
    return sendError(response, 400, 'VALIDATION_ERROR', 'Invalid weight event filters.');
  }
  const from = query.from === undefined ? undefined : parseHistoryTime(query.from);
  const to = query.to === undefined ? undefined : parseHistoryTime(query.to);
  if (from === null || to === null || (from && to && from >= to)) {
    return sendError(response, 400, 'VALIDATION_ERROR', 'Invalid detection time range.');
  }
  const filters = { sectionId: sectionId?.toLowerCase(), resolutionStatus, from, to };
  const after = cursor === undefined ? undefined : decodeCursor(cursor, weightEventCursorScope(filters));
  if (after === null) return sendError(response, 400, 'VALIDATION_ERROR', 'Invalid weight event cursor.');
  return response.status(200).json(await listAdminWeightEvents(filters, Number(limit), after));
}

export async function getAdminWeightEvent(request, response) {
  const { weightEventId } = request.params;
  if (!isInventoryId(weightEventId)) return sendError(response, 400, 'VALIDATION_ERROR', 'Invalid weight event UUID.');
  const result = await getAdminWeightEventDetail(weightEventId.toLowerCase());
  if (!result) return sendError(response, 404, 'WEIGHT_EVENT_NOT_FOUND', 'Weight event not found.');
  return response.status(200).json(result);
}

export async function postAdminEventResolution(request, response) {
  const { weightEventId } = request.params;
  const { body, query } = request;
  if (!isInventoryId(weightEventId) || Object.keys(query).length || !request.is('application/json') ||
      !body || Object.getPrototypeOf(body) !== Object.prototype || Object.keys(body).length !== 2) {
    return sendError(response, 400, 'VALIDATION_ERROR', 'Invalid event resolution request.');
  }
  if (body.action === 'select_removal' && Array.isArray(body.copyIds) &&
      body.copyIds.length >= 1 && body.copyIds.length <= matchingLimits.candidates &&
      body.copyIds.every((id) => typeof id === 'string' && isInventoryId(id))) {
    const copyIds = body.copyIds.map((id) => id.toLowerCase()).sort();
    if (new Set(copyIds).size !== copyIds.length) return sendError(response, 400, 'VALIDATION_ERROR', 'Duplicate copy UUIDs.');
    const result = await selectAmbiguousRemoval({
      weightEventId: weightEventId.toLowerCase(), copyIds, adminContext: response.locals.adminAuth,
    });
    if (!result.error) return response.status(200).json(result.selection);
    if (result.error === 'ADMIN_AUTH_REQUIRED') return adminAuthRequired(response);
    if (result.error === 'WEIGHT_EVENT_NOT_FOUND') return sendError(response, 404, result.error, 'Weight event not found.');
    if (result.error === 'SELECTION_LOCK_BUSY') return sendError(response, 503, 'SERVICE_UNAVAILABLE', 'Event resolution is temporarily unavailable.');
    return sendError(response, 409, 'WEIGHT_EVENT_RESOLUTION_CONFLICT', 'Event or candidate is ineligible for selection.');
  }
  if (body.action !== 'dismiss' || body.reason !== 'invalid_detection') {
    return sendError(response, 400, 'VALIDATION_ERROR', 'Invalid event resolution action.');
  }
  const { outcome, event } = await dismissAdminWeightEvent(response.locals.adminAuth, weightEventId.toLowerCase());
  if (outcome === 'unauthorized') return adminAuthRequired(response);
  if (outcome === 'missing') return sendError(response, 404, 'WEIGHT_EVENT_NOT_FOUND', 'Weight event not found.');
  if (outcome === 'conflict') return sendError(response, 409, 'WEIGHT_EVENT_RESOLUTION_CONFLICT', 'Event is ineligible for dismissal.');
  if (outcome === 'busy') return sendError(response, 503, 'SERVICE_UNAVAILABLE', 'Event resolution is temporarily unavailable.');
  return response.status(200).json(event);
}
