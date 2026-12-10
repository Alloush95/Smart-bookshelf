import { randomUUID } from 'node:crypto';

const unavailableCodes = new Set(['P1001', 'P1002', 'P1017', 'P2024', 'P2037']);
const unavailableAdapterErrors = new Set([
  'DatabaseNotReachable', 'ConnectionClosed', 'SocketTimeout', 'TooManyConnections',
]);

export function sendError(response, status, code, message, details) {
  const requestId = randomUUID();
  if (status >= 500) console.error(JSON.stringify({ code, requestId }));
  return response.status(status).json({
    error: { code, message, requestId, ...(details && { details }) },
  });
}

export function errorHandler(error, request, response, next) {
  if (response.headersSent) return next(error);
  if (error.type === 'entity.too.large') {
    return sendError(response, 413, 'PAYLOAD_TOO_LARGE', 'JSON body is too large.');
  }
  if (error.type === 'entity.parse.failed') {
    return sendError(response, 400, 'VALIDATION_ERROR', 'Invalid JSON body.');
  }
  if (error instanceof URIError && error.status === 400) {
    return sendError(response, 400, 'VALIDATION_ERROR', 'Invalid URL parameter encoding.');
  }
  if (unavailableCodes.has(error.code ?? error.errorCode) || unavailableAdapterErrors.has(error.cause?.kind)) {
    return sendError(response, 503, 'SERVICE_UNAVAILABLE', 'The database is temporarily unavailable.');
  }
  return sendError(response, 500, 'INTERNAL_ERROR', 'An unexpected error occurred.');
}
