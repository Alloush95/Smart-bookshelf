import { adminAuthRequired } from '../middleware/admin-auth.js';
import { sendError } from '../middleware/error-handler.js';
import { logOutAdmin } from '../services/admin-sessions.js';

export function requireEmptyAdminRequest(request, response, next) {
  if (Object.keys(request.query).length || request.body !== undefined ||
      Number(request.get('Content-Length')) > 0 || request.get('Transfer-Encoding')) {
    return sendError(response, 400, 'VALIDATION_ERROR', 'This endpoint does not accept query parameters or a request body.');
  }
  return next();
}

export function getAdminProfile(_request, response) {
  const { adminId, email, isActive } = response.locals.adminAuth;
  return response.status(200).json({ adminId, email, isActive });
}

export async function postAdminLogout(_request, response) {
  const { prisma } = await import('../config/database.js');
  const result = await logOutAdmin(prisma, response.locals.adminAuth);
  if (result === 'unavailable') return sendError(response, 503, 'SERVICE_UNAVAILABLE', 'Authentication is temporarily unavailable.');
  if (result === 'invalid') return adminAuthRequired(response);
  return response.status(204).end();
}
