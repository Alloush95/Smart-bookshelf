import { sendError } from './error-handler.js';
import { resolveAdminSession } from '../services/admin-sessions.js';
import { digestAdminToken, parseAdminBearer } from '../services/admin-token.js';

export function adminAuthRequired(response) {
  response.set('WWW-Authenticate', 'Bearer');
  return sendError(response, 401, 'ADMIN_AUTH_REQUIRED', 'Valid administrator authentication is required.');
}

export async function authenticateAdmin(request, response, next) {
  response.set('Cache-Control', 'no-store');
  const token = parseAdminBearer(request.rawHeaders);
  if (!token) return adminAuthRequired(response);
  const { prisma } = await import('../config/database.js');
  const context = await resolveAdminSession(prisma, digestAdminToken(token));
  if (!context) return adminAuthRequired(response);
  response.locals.adminAuth = context;
  return next();
}
