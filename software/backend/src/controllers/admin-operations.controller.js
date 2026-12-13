import { sendError } from '../middleware/error-handler.js';
import { decodeCursor, isInventoryId } from '../services/inventory.service.js';
import { adminAuthRequired } from '../middleware/admin-auth.js';
import { correctAdminCopy } from '../services/admin-copy.service.js';
import { validatedMetadata } from './metadata-validation.js';
import { parseHistoryTime } from '../services/borrowing.service.js';
import { dismissAdminWeightEvent, getAdminWeightEventDetail, listAdminWeightEvents, openEventStatuses,
  weightEventCursorScope } from '../services/admin-weight-event.service.js';
import { queryIssue } from './query-validation.js';
import { selectAmbiguousRemoval, selectAmbiguousReturn } from '../services/weight-resolution.service.js';
import { matchingLimits } from '../services/weight-matching.service.js';
import { readAdminDashboard } from '../services/admin-dashboard.service.js';
import { advanceRegistration, registrationSelect, startRegistration } from '../services/admin-registration.service.js';
import { bookMetadataLimits } from './admin-book.controller.js';
import { confirmReconciliation, previewReconciliation, reconciliationLimit } from '../services/admin-reconciliation.service.js';
import { borrowingCancellationReason, cancelAdminBorrowing } from '../services/admin-borrowing.service.js';

const copyErrors = {
  capacity: [409, 'SECTION_WEIGHT_CAPACITY_EXCEEDED', 'The section would exceed its reserved weight capacity.'],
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
  if (result.outcome) return sendError(response, ...copyErrors[result.outcome], result.details);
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
    select: registrationSelect,
  });
  if (!registration) return sendError(response, 404, 'REGISTRATION_NOT_FOUND', 'Registration not found.');
  return response.status(200).json(registration);
}

const registrationErrors = {
  capacity: copyErrors.capacity,
  active: [409, 'REGISTRATION_ACTIVE', 'A registration is already active.'],
  expired: [409, 'REGISTRATION_EXPIRED', 'The registration has expired. Cancel it to release the section.'],
  state: [409, 'REGISTRATION_STATE_CONFLICT', 'The operation is incompatible with the registration state.'],
  sensor: [409, 'REGISTRATION_SENSOR_UNAVAILABLE', 'An effectively online configured weight sensor is required.'],
  sectionUnsafe: [409, 'REGISTRATION_SECTION_UNSAFE', 'The section is ineligible for registration.'],
  pending: [409, 'REGISTRATION_EVIDENCE_PENDING', 'Wait for fresh stable registration evidence.'],
  unsafeEvidence: [409, 'REGISTRATION_EVIDENCE_UNSAFE', 'The registration evidence requires reconciliation.'],
  busy: [503, 'SERVICE_UNAVAILABLE', 'Registration is temporarily unavailable.'],
  missing: [404, 'REGISTRATION_NOT_FOUND', 'Registration not found.'],
  sectionMissing: [404, 'SECTION_NOT_FOUND', 'Section not found.'],
  bookMissing: [404, 'BOOK_NOT_FOUND', 'Book not found.'],
};

function registrationResult(response, result) {
  if (result.outcome === 'unauthorized') return adminAuthRequired(response);
  if (result.outcome) {
    const [status, code, message] = registrationErrors[result.outcome];
    return sendError(response, status, code, message, result.details);
  }
  return response.status(result.status).json(result.registration);
}

function invalidRegistration(response) {
  return sendError(response, 400, 'VALIDATION_ERROR', 'Invalid registration request.');
}

export async function postRegistration(request, response) {
  const { sectionId } = request.params;
  const { body, query } = request;
  if (!isInventoryId(sectionId) || !request.is('application/json') || Object.keys(query).length ||
      !body || Object.getPrototypeOf(body) !== Object.prototype || body.physicalInventoryConfirmed !== true) {
    return invalidRegistration(response);
  }
  const { physicalInventoryConfirmed: _confirmed, ...metadata } = body;
  let data;
  if (Object.hasOwn(metadata, 'bookId')) {
    if (Object.keys(metadata).length !== 1 || !isInventoryId(metadata.bookId)) return invalidRegistration(response);
    data = { bookId: metadata.bookId.toLowerCase() };
  } else {
    data = validatedMetadata({ body: metadata, query, is: request.is.bind(request) },
      bookMetadataLimits, ['title', 'author'], 'isbn');
    if (!data) return invalidRegistration(response);
  }
  return registrationResult(response, await startRegistration(response.locals.adminAuth, sectionId.toLowerCase(), data));
}

const registrationActions = ['capture_before', 'placed', 'finalize'];
const cancellationReasons = ['abandoned', 'expired', 'incorrect_placement', 'sensor_failure'];
function registrationAction(field, allowed) {
  return async (request, response) => {
    const { registrationId } = request.params;
    const { body } = request;
    if (!isInventoryId(registrationId) || !request.is('application/json') || Object.keys(request.query).length ||
        !body || Object.getPrototypeOf(body) !== Object.prototype || Object.keys(body).length !== 1 ||
        !allowed.includes(body[field])) return invalidRegistration(response);
    return registrationResult(response, await advanceRegistration(response.locals.adminAuth,
      registrationId.toLowerCase(), { [field]: body[field] }));
  };
}
export const postRegistrationComplete = registrationAction('action', registrationActions);
export const postRegistrationCancel = registrationAction('reason', cancellationReasons);

const reconciliationErrors = {
  missing: [404, 'SECTION_NOT_FOUND', 'Section not found.'],
  busy: [503, 'SERVICE_UNAVAILABLE', 'Reconciliation is temporarily unavailable.'],
  notOnHold: [409, 'SECTION_NOT_ON_HOLD', 'The section does not require reconciliation.'],
  blocked: [409, 'RECONCILIATION_BLOCKED', 'The section evidence prevents reconciliation.'],
  changed: [409, 'RECONCILIATION_SNAPSHOT_CHANGED', 'The section evidence has changed. Request a new preview.'],
  selection: [409, 'RECONCILIATION_SELECTION_MISMATCH', 'The confirmed selection differs from the preview.'],
};

function reconciliationResponse(response, result) {
  if (result.outcome === 'unauthorized') return adminAuthRequired(response);
  if (result.outcome) return sendError(response, ...reconciliationErrors[result.outcome], result.details);
  return response.status(200).json(result.preview ?? result.receipt);
}

function invalidReconciliation(response) {
  return sendError(response, 400, 'VALIDATION_ERROR', 'Invalid reconciliation request.');
}

function reconciliationIds(values) {
  if (!Array.isArray(values) || values.length > reconciliationLimit || !values.every(isInventoryId)) return null;
  const ids = values.map((value) => value.toLowerCase()).sort();
  return new Set(ids).size === ids.length ? ids : null;
}

function inventoryConfirmation(body, fields) {
  const keys = Object.keys(body).length;
  if (keys === fields + 1) {
    const presentCopyIds = reconciliationIds(body.presentCopyIds);
    return presentCopyIds && { presentCopyIds };
  }
  const { presentCopyCount, presentCopyDigest, inventorySnapshotToken } = body;
  if (keys !== fields + 3 || !Number.isSafeInteger(presentCopyCount) || presentCopyCount < 0 ||
      typeof presentCopyDigest !== 'string' || !/^[a-f0-9]{64}$/.test(presentCopyDigest) ||
      typeof inventorySnapshotToken !== 'string' || !/^[a-f0-9]{64}$/.test(inventorySnapshotToken)) return null;
  return { presentCopyCount, presentCopyDigest, inventorySnapshotToken };
}

export async function postBorrowingCancellation(request, response) {
  const { borrowingId } = request.params;
  const { body } = request;
  if (!isInventoryId(borrowingId) || !request.is('application/json') || Object.keys(request.query).length ||
      !body || Object.getPrototypeOf(body) !== Object.prototype ||
      body.reason !== borrowingCancellationReason || !isInventoryId(body.readingId) ||
      body.physicalInventoryConfirmed !== true) {
    return sendError(response, 400, 'VALIDATION_ERROR', 'Invalid borrowing cancellation request.');
  }
  const inventory = inventoryConfirmation(body, 3);
  if (!inventory || !(inventory.presentCopyIds?.length ?? inventory.presentCopyCount)) {
    return sendError(response, 400, 'VALIDATION_ERROR', 'Invalid present-copy confirmation.');
  }
  const { outcome, receipt } = await cancelAdminBorrowing(response.locals.adminAuth, borrowingId.toLowerCase(), {
    reason: borrowingCancellationReason, readingId: body.readingId.toLowerCase(), ...inventory,
  });
  if (outcome === 'unauthorized') return adminAuthRequired(response);
  if (outcome === 'missing') return sendError(response, 404, 'BORROWING_NOT_FOUND', 'Borrowing not found.');
  if (outcome === 'busy') return sendError(response, 503, 'SERVICE_UNAVAILABLE', 'Borrowing cancellation is temporarily unavailable.');
  if (outcome === 'conflict') return sendError(response, 409, 'BORROWING_CANCELLATION_CONFLICT',
    'The borrowing or physical inventory evidence is ineligible for cancellation.');
  return response.status(200).json(receipt);
}

export async function getSectionReconciliation(request, response) {
  const { sectionId } = request.params;
  const { inventoryLimit = '32', inventoryCursor } = request.query;
  if (!isInventoryId(sectionId) || Object.keys(request.query).some((key) => !['inventoryLimit', 'inventoryCursor'].includes(key)) ||
      request.headers['transfer-encoding'] || (request.headers['content-length'] && request.headers['content-length'] !== '0') ||
      typeof inventoryLimit !== 'string' || !/^(?:[1-9]|[12][0-9]|3[012])$/.test(inventoryLimit) ||
      (inventoryCursor !== undefined && (typeof inventoryCursor !== 'string' ||
        !/^[a-f0-9]{64}$/.test(inventoryCursor.split('.')[0]) ||
        inventoryCursor.split('.').length !== 2 || !isInventoryId(inventoryCursor.split('.')[1])))) return invalidReconciliation(response);
  return reconciliationResponse(response, await previewReconciliation(sectionId.toLowerCase(), {
    limit: Number(inventoryLimit), cursor: inventoryCursor,
  }));
}

export async function postSectionReconciliation(request, response) {
  const { sectionId } = request.params;
  const { body } = request;
  if (!isInventoryId(sectionId) || !request.is('application/json') || Object.keys(request.query).length ||
      !body || Object.getPrototypeOf(body) !== Object.prototype ||
      typeof body.snapshotToken !== 'string' || !/^[a-f0-9]{64}$/.test(body.snapshotToken)) {
    return invalidReconciliation(response);
  }
  const reviewedReadingIds = reconciliationIds(body.reviewedReadingIds);
  if (body.operation === 'review_history') {
    if (Object.keys(body).length !== 3 || !reviewedReadingIds?.length) return invalidReconciliation(response);
    return reconciliationResponse(response, await confirmReconciliation(response.locals.adminAuth, sectionId.toLowerCase(), {
      operation: body.operation, snapshotToken: body.snapshotToken, reviewedReadingIds,
    }));
  }
  if (!isInventoryId(body.readingId) || body.physicalInventoryConfirmed !== true) {
    return invalidReconciliation(response);
  }
  const inventory = inventoryConfirmation(body, 4);
  if (!inventory || !reviewedReadingIds) return invalidReconciliation(response);
  const result = await confirmReconciliation(response.locals.adminAuth, sectionId.toLowerCase(), {
    readingId: body.readingId.toLowerCase(), ...inventory, reviewedReadingIds, snapshotToken: body.snapshotToken,
  });
  return reconciliationResponse(response, result);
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
      !body || Object.getPrototypeOf(body) !== Object.prototype) {
    return sendError(response, 400, 'VALIDATION_ERROR', 'Invalid event resolution request.');
  }
  const fieldCount = Object.keys(body).length;
  const removal = body.action === 'select_removal' && fieldCount === 2;
  const returning = body.action === 'select_return' && fieldCount === 3 && body.physicalReturnConfirmed === true;
  if ((removal || returning) && Array.isArray(body.copyIds) &&
      body.copyIds.length >= 1 && body.copyIds.length <= matchingLimits.candidates &&
      body.copyIds.every((id) => typeof id === 'string' && isInventoryId(id))) {
    const copyIds = body.copyIds.map((id) => id.toLowerCase()).sort();
    if (new Set(copyIds).size !== copyIds.length) return sendError(response, 400, 'VALIDATION_ERROR', 'Duplicate copy UUIDs.');
    const select = returning ? selectAmbiguousReturn : selectAmbiguousRemoval;
    const result = await select({
      weightEventId: weightEventId.toLowerCase(), copyIds, adminContext: response.locals.adminAuth,
    });
    if (!result.error) return response.status(200).json(result.selection);
    if (result.error === 'ADMIN_AUTH_REQUIRED') return adminAuthRequired(response);
    if (result.error === 'WEIGHT_EVENT_NOT_FOUND') return sendError(response, 404, result.error, 'Weight event not found.');
    if (result.error === 'SELECTION_LOCK_BUSY') return sendError(response, 503, 'SERVICE_UNAVAILABLE', 'Event resolution is temporarily unavailable.');
    return sendError(response, 409, 'WEIGHT_EVENT_RESOLUTION_CONFLICT', 'Event or candidate is ineligible for selection.');
  }
  const inventory = body.action === 'confirm_restored_inventory' && inventoryConfirmation(body, 3);
  const restoration = inventory && body.physicalInventoryConfirmed === true && isInventoryId(body.readingId)
    ? { readingId: body.readingId.toLowerCase(), ...inventory } : undefined;
  if (!restoration && (fieldCount !== 2 || body.action !== 'dismiss' || body.reason !== 'invalid_detection')) {
    return sendError(response, 400, 'VALIDATION_ERROR', 'Invalid event resolution action.');
  }
  const { outcome, event } = await dismissAdminWeightEvent(response.locals.adminAuth, weightEventId.toLowerCase(), restoration);
  if (outcome === 'unauthorized') return adminAuthRequired(response);
  if (outcome === 'missing') return sendError(response, 404, 'WEIGHT_EVENT_NOT_FOUND', 'Weight event not found.');
  if (outcome === 'conflict') return sendError(response, 409, 'WEIGHT_EVENT_RESOLUTION_CONFLICT',
    restoration ? 'Event or physical inventory evidence is ineligible for restoration.' : 'Event is ineligible for dismissal.');
  if (outcome === 'busy') return sendError(response, 503, 'SERVICE_UNAVAILABLE', 'Event resolution is temporarily unavailable.');
  return response.status(200).json(event);
}
