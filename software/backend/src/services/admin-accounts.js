import { hashPassword, PasswordError } from './password-security.js';

const safeAdmin = { adminId: true, email: true, isActive: true };
const localPart = /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/;
const domainLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export class AdminAccountError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

export function isAdminIdentityError(error) {
  return error instanceof AdminAccountError &&
    ['ADMIN_IDENTITY_CHANGED', 'ADMIN_NOT_FOUND', 'ADMIN_EMAIL_REQUIRES_REVIEW'].includes(error.code);
}

export function normalizeAdminEmail(input) {
  if (typeof input !== 'string') throw new AdminAccountError('ADMIN_EMAIL_INVALID');
  const trimmed = input.trim();
  if (trimmed.length > 254 || !/^[\x21-\x7e]+$/.test(trimmed)) throw new AdminAccountError('ADMIN_EMAIL_INVALID');
  const email = trimmed.toLowerCase();
  const [local, domain, extra] = email.split('@');
  if (extra !== undefined || !domain || local.length > 64 || !localPart.test(local) ||
      !domain.includes('.') || !domain.split('.').every((label) => domainLabel.test(label))) {
    throw new AdminAccountError('ADMIN_EMAIL_INVALID');
  }
  return email;
}

export function assertUnambiguousAdminEmail(emails, email) {
  const matches = emails.filter((stored) => stored.trim().toLowerCase() === email);
  if (matches.length > 1 || (matches.length === 1 && matches[0] !== email)) {
    throw new AdminAccountError('ADMIN_EMAIL_REQUIRES_REVIEW');
  }
}

async function findCanonicalAdmin(client, email) {
  const admins = await client.admin.findMany({ select: safeAdmin });
  assertUnambiguousAdminEmail(admins.map((admin) => admin.email), email);
  return admins.find((admin) => admin.email === email);
}

async function requireAdmin(client, email) {
  const admin = await findCanonicalAdmin(client, email);
  if (!admin) throw new AdminAccountError('ADMIN_NOT_FOUND');
  return admin;
}

export async function findAdminCredential(client, email) {
  const admin = await findCanonicalAdmin(client, email);
  if (!admin) return null;
  return client.admin.findUnique({
    where: { adminId: admin.adminId, email },
    select: { ...safeAdmin, passwordHash: true },
  });
}

async function withSafeErrors(operation) {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof AdminAccountError || error instanceof PasswordError) throw error;
    throw new AdminAccountError('ADMIN_OPERATION_FAILED');
  }
}

export function provisionAdmin(prisma, inputEmail, password) {
  return withSafeErrors(async () => {
    const email = normalizeAdminEmail(inputEmail);
    if (await findCanonicalAdmin(prisma, email)) throw new AdminAccountError('ADMIN_ALREADY_EXISTS');
    const passwordHash = await hashPassword(password);
    try {
      return await prisma.admin.create({ data: { email, passwordHash, isActive: true }, select: safeAdmin });
    } catch (error) {
      if (error.code === 'P2002') throw new AdminAccountError('ADMIN_ALREADY_EXISTS');
      throw error;
    }
  });
}

export async function lockAdmin(transaction, adminId, email) {
  const [admin] = await transaction.$queryRaw`
    SELECT admin_id AS "adminId", email, is_active AS "isActive"
    FROM admins WHERE admin_id = ${adminId}::uuid FOR UPDATE
  `;
  if (!admin || admin.email !== email) throw new AdminAccountError('ADMIN_IDENTITY_CHANGED');
  const current = await requireAdmin(transaction, email);
  if (current.adminId !== adminId) throw new AdminAccountError('ADMIN_IDENTITY_CHANGED');
  return admin;
}

async function revokeSessions(transaction, adminId) {
  // Use one database clock instant for both the issuance check and the update.
  const [{ revokedAt }] = await transaction.$queryRaw`SELECT date_trunc('milliseconds', clock_timestamp()) AS "revokedAt"`;
  const unrevoked = { adminId, revokedAt: null };
  const future = await transaction.adminSession.findFirst({
    where: { ...unrevoked, issuedAt: { gt: revokedAt } }, select: { sessionId: true },
  });
  if (future) throw new AdminAccountError('ADMIN_SESSION_CLOCK_CONFLICT');
  await transaction.adminSession.updateMany({ where: unrevoked, data: { revokedAt } });
}

export function resetAdminPassword(prisma, inputEmail, password) {
  return withSafeErrors(async () => {
    const email = normalizeAdminEmail(inputEmail);
    const { adminId } = await requireAdmin(prisma, email);
    const passwordHash = await hashPassword(password);
    return prisma.$transaction(async (transaction) => {
      await lockAdmin(transaction, adminId, email);
      const updated = await transaction.admin.update({ where: { adminId }, data: { passwordHash }, select: safeAdmin });
      await revokeSessions(transaction, adminId);
      return updated;
    }, { isolationLevel: 'ReadCommitted' });
  });
}

export function deactivateAdmin(prisma, inputEmail) {
  return withSafeErrors(async () => {
    const email = normalizeAdminEmail(inputEmail);
    return prisma.$transaction(async (transaction) => {
      // Take the deactivation lock before any Admin row lock.
      await transaction.$queryRaw`SELECT pg_advisory_xact_lock(170024, 6)::text`;
      const { adminId } = await requireAdmin(transaction, email);
      const admin = await lockAdmin(transaction, adminId, email);
      if (admin.isActive && await transaction.admin.count({ where: { isActive: true } }) <= 1) {
        throw new AdminAccountError('ADMIN_LAST_ACTIVE');
      }
      const updated = admin.isActive
        ? await transaction.admin.update({ where: { adminId }, data: { isActive: false }, select: safeAdmin })
        : admin;
      await revokeSessions(transaction, adminId);
      return updated;
    }, { isolationLevel: 'ReadCommitted' });
  });
}
