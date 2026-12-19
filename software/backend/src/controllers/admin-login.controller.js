import { sendError } from '../middleware/error-handler.js';
import { AdminAccountError, normalizeAdminEmail } from '../services/admin-accounts.js';
import { logInAdmin } from '../services/admin-login.js';
import { createLoginRateLimiter } from '../services/login-rate-limit.js';
import { isSafePassword, PasswordError } from '../services/password-security.js';

const limitLogin = createLoginRateLimiter();
const invalidRequest = (response) =>
  sendError(response, 400, 'VALIDATION_ERROR', 'Supply a valid email and password as JSON without query parameters.');

export async function postAdminLogin(request, response) {
  const body = request.body;
  if (Object.keys(request.query).length || !request.is('application/json') || !body || Array.isArray(body) ||
      typeof body !== 'object' || Object.keys(body).length !== 2 ||
      !Object.hasOwn(body, 'email') || !Object.hasOwn(body, 'password') || !isSafePassword(body.password)) {
    return invalidRequest(response);
  }
  let email;
  try {
    email = normalizeAdminEmail(body.email);
  } catch (error) {
    if (error instanceof AdminAccountError && error.code === 'ADMIN_EMAIL_INVALID') return invalidRequest(response);
    throw error;
  }

  const wait = limitLogin(email, request.socket.remoteAddress ?? 'unknown');
  if (wait) {
    response.set('Retry-After', String(wait));
    return sendError(response, 429, 'LOGIN_RATE_LIMITED', 'Too many login attempts. Try again later.');
  }
  const { prisma } = await import('../config/database.js');
  let result;
  try {
    result = await logInAdmin(prisma, email, body.password);
  } catch (error) {
    if (error instanceof PasswordError && error.code === 'PASSWORD_CAPACITY_EXHAUSTED') {
      response.set('Retry-After', '1');
      return sendError(response, 503, 'AUTHENTICATION_BUSY', 'Authentication is temporarily busy.');
    }
    throw error;
  }
  if (!result) return sendError(response, 401, 'INVALID_CREDENTIALS', 'Invalid email or password.');
  if (result.unavailable) return sendError(response, 503, 'SERVICE_UNAVAILABLE', 'Authentication is temporarily unavailable.');
  return response.status(200).json(result);
}
