import { AdminAccountError, findAdminCredential, isAdminIdentityError, lockAdmin } from './admin-accounts.js';
import { createAdminToken, digestAdminToken } from './admin-token.js';
import { verifyPassword } from './password-security.js';
import { isResolutionLockBusy } from './resolution-locks.js';

const expiresIn = 3600;

export async function logInAdmin(prisma, email, password) {
  let credential;
  try {
    credential = await findAdminCredential(prisma, email);
  } catch (error) {
    if (!(error instanceof AdminAccountError) || error.code !== 'ADMIN_EMAIL_REQUIRES_REVIEW') throw error;
  }
  const verifiedHash = credential?.isActive ? credential.passwordHash : undefined;
  if (!await verifyPassword(password, verifiedHash, { useDummy: true })) return null;

  const accessToken = createAdminToken();
  const tokenHash = digestAdminToken(accessToken);
  try {
    const committed = await prisma.$transaction(async (transaction) => {
      await transaction.$queryRaw`SELECT set_config('lock_timeout', '2s', true)`;
      const { adminId } = credential;
      const admin = await lockAdmin(transaction, adminId, email);
      if (!admin.isActive) return null;
      const current = await transaction.admin.findUniqueOrThrow({ where: { adminId }, select: { passwordHash: true } });
      if (current.passwordHash !== verifiedHash) return null;

      const [{ issuedAt }] = await transaction.$queryRaw`SELECT date_trunc('milliseconds', clock_timestamp()) AS "issuedAt"`;
      const { expiresAt } = await transaction.adminSession.create({
        data: { adminId, tokenHash, issuedAt, expiresAt: new Date(issuedAt.getTime() + expiresIn * 1000), revokedAt: null },
        select: { expiresAt: true },
      });
      return { admin, expiresAt };
    }, { isolationLevel: 'ReadCommitted', maxWait: 2000, timeout: 5000 });
    if (!committed) return null;
    const { admin: { adminId, email: canonicalEmail, isActive }, expiresAt } = committed;
    return { accessToken, tokenType: 'Bearer', expiresIn, expiresAt, admin: { adminId, email: canonicalEmail, isActive } };
  } catch (error) {
    if (isAdminIdentityError(error)) return null;
    if (isResolutionLockBusy(error) || ['P2028', 'P2034'].includes(error.code)) return { unavailable: true };
    throw error;
  }
}
