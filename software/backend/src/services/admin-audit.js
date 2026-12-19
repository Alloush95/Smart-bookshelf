import { Prisma } from '../generated/prisma/client.ts';
import { getAuthorizedAdminId } from './admin-sessions.js';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const name = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/;
const unsafeText = /[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u;
const privateField = /password|token|digest|secret|credential|authorization|databaseurl|connectionstring|borrowername|requestbody/i;
const maxSnapshotBytes = 8192;
const maxReasonLength = 64;

export class AdminAuditError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

function invalid() {
  throw new AdminAuditError('INVALID_ADMIN_AUDIT');
}

function validId(value) {
  return typeof value === 'string' && value.length === 36 && uuid.test(value);
}

function normalizeValue(value, { type, nullable = false }) {
  if (value === null && nullable) return null;
  if (type === 'uuid' && validId(value)) return value.toLowerCase();
  if (type === 'boolean' && typeof value === 'boolean') return value;
  if (type === 'number' && typeof value === 'number' && Number.isFinite(value)) return value;
  if (type === 'timestamp' && value instanceof Date && Number.isFinite(value.getTime())) return value.toISOString();
  if (type === 'text' && typeof value === 'string' && value.isWellFormed() &&
      value.length <= maxSnapshotBytes && !unsafeText.test(value)) return value;
  return invalid();
}

function normalizeSnapshot(snapshot, fields, idField, entityId) {
  const names = Object.keys(fields);
  if (!snapshot || Object.getPrototypeOf(snapshot) !== Object.prototype ||
      Reflect.ownKeys(snapshot).length !== names.length ||
      !Object.hasOwn(fields, idField) || fields[idField].type !== 'uuid') invalid();

  const result = Object.fromEntries(names.map((field) => {
    if (privateField.test(field.replaceAll(/[^a-z0-9]/gi, ''))) invalid();
    const descriptor = Object.getOwnPropertyDescriptor(snapshot, field);
    if (!descriptor || !Object.hasOwn(descriptor, 'value')) invalid();
    return [field, normalizeValue(descriptor.value, fields[field])];
  }));
  if (result[idField] !== entityId || Buffer.byteLength(JSON.stringify(result), 'utf8') > maxSnapshotBytes) invalid();
  return result;
}

// Each operation supplies a server-owned policy and exact projections of persisted rows.
// The proof is tied to this interactive transaction. Let all errors escape its callback.
export async function recordAdminAudit(transaction, authorization, policy, evidence) {
  const adminId = getAuthorizedAdminId(transaction, authorization);
  if (!adminId) {
    throw new AdminAuditError('ADMIN_AUDIT_AUTHORIZATION_REQUIRED');
  }

  if (!policy || !evidence || Object.getPrototypeOf(evidence) !== Object.prototype) invalid();
  const { entityType, operation, idField, fields, reasons = [] } = policy;
  const { entityId, previousData, newData, reason = null } = evidence;
  if (typeof entityType !== 'string' || entityType.length > 48 || !name.test(entityType) ||
      !['create', 'update', 'delete'].includes(operation) || !validId(entityId) || !fields ||
      Reflect.ownKeys(evidence).some((key) => !['entityId', 'previousData', 'newData', 'reason'].includes(key))) invalid();
  if (reason !== null && (typeof reason !== 'string' || reason.length > maxReasonLength ||
      !name.test(reason) || !reasons.includes(reason))) invalid();

  const id = entityId.toLowerCase();
  if ((operation === 'create' && previousData !== null) || (operation === 'delete' && newData !== null)) invalid();
  const previous = operation === 'create' ? Prisma.DbNull : normalizeSnapshot(previousData, fields, idField, id);
  const next = operation === 'delete' ? Prisma.DbNull : normalizeSnapshot(newData, fields, idField, id);
  return transaction.auditLog.create({
    data: { adminId, action: `${entityType}.${operation}`, entityType, entityId: id,
      previousData: previous, newData: next, reason },
    select: { auditId: true },
  });
}
