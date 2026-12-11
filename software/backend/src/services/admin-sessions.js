import { Prisma } from '../generated/prisma/client.ts';
import {
  AdminAccountError, assertUnambiguousAdminEmail, isAdminIdentityError, lockAdmin, normalizeAdminEmail,
} from './admin-accounts.js';
import { isResolutionLockBusy } from './resolution-locks.js';

const transactionalActors = new WeakMap();

export function getAuthorizedAdminId(transaction, authorization) {
  const proof = transactionalActors.get(authorization);
  return proof && proof.transaction === transaction ? proof.adminId : undefined;
}

export function isSessionCurrent({ isActive, revokedAt, issuedAt, expiresAt }, observedAt) {
  return isActive && revokedAt === null && issuedAt <= observedAt && expiresAt > observedAt;
}

async function readSession(client, condition) {
  const [row] = await client.$queryRaw`
    SELECT session.session_id AS "sessionId", admin.admin_id AS "adminId", admin.email,
      admin.is_active AS "isActive", session.issued_at AS "issuedAt", session.expires_at AS "expiresAt",
      session.revoked_at AS "revokedAt", date_trunc('milliseconds', clock_timestamp()) AS "observedAt",
      ARRAY(SELECT email FROM admins) AS "adminEmails"
    FROM admin_sessions AS session
    JOIN admins AS admin ON admin.admin_id = session.admin_id
    WHERE ${condition}
  `;
  if (!row || !isSessionCurrent(row, row.observedAt)) return null;
  const { sessionId, adminId, email, isActive, observedAt } = row;
  try {
    if (normalizeAdminEmail(email) !== email) return null;
    assertUnambiguousAdminEmail(row.adminEmails, email);
  } catch (error) {
    if (error instanceof AdminAccountError) return null;
    throw error;
  }
  return { admin: { sessionId, adminId, email, isActive }, authorizedAt: observedAt };
}

export async function resolveAdminSession(prisma, tokenHash) {
  const authorized = await readSession(prisma, Prisma.sql`session.token_hash = ${tokenHash}`);
  return authorized?.admin ?? null;
}

// Use inside the same transaction as the protected write. The caller retains the
// Admin row lock until commit, including when obtaining any later domain locks.
export async function authorizeAdminTransaction(transaction, { adminId, sessionId, email }) {
  // Prisma 7 supports nested transactions. The root client's connection method
  // is absent on transaction clients, including clients that expose $transaction.
  if (typeof transaction.$connect === 'function') throw new TypeError('An interactive transaction is required.');
  try {
    const admin = await lockAdmin(transaction, adminId, email);
    if (!admin.isActive) return null;
  } catch (error) {
    if (isAdminIdentityError(error)) return null;
    throw error;
  }
  const authorization = await readSession(transaction, Prisma.sql`session.session_id = ${sessionId}::uuid AND admin.admin_id = ${adminId}::uuid`);
  if (authorization) {
    transactionalActors.set(authorization, { transaction, adminId: authorization.admin.adminId });
  }
  return authorization;
}

export async function logOutAdmin(prisma, context) {
  try {
    const revoked = await prisma.$transaction(async (transaction) => {
      await transaction.$queryRaw`SELECT set_config('lock_timeout', '2s', true)`;
      const current = await authorizeAdminTransaction(transaction, context);
      if (!current) return false;
      const updated = await transaction.adminSession.updateMany({
        where: { sessionId: current.admin.sessionId, adminId: current.admin.adminId, revokedAt: null },
        data: { revokedAt: current.authorizedAt },
      });
      return updated.count === 1;
    }, { isolationLevel: 'ReadCommitted', maxWait: 2000, timeout: 5000 });
    return revoked ? 'revoked' : 'invalid';
  } catch (error) {
    if (isResolutionLockBusy(error) || ['P2028', 'P2034'].includes(error.code)) return 'unavailable';
    throw error;
  }
}
