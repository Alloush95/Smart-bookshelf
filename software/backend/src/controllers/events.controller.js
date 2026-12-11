import { sendError } from '../middleware/error-handler.js';
import { subscribeToEvents } from '../services/event-stream.service.js';

export function getEvents(request, response) {
  response.vary('Origin');
  // Express also invokes a GET handler for HEAD. A bodyless request cannot consume the stream.
  if (request.method !== 'GET') {
    response.set({ Allow: 'GET', 'Cache-Control': 'no-store' });
    return sendError(response, 405, 'METHOD_NOT_ALLOWED', 'Only GET can open the event stream.');
  }
  if (Object.keys(request.query).length) {
    return sendError(response, 400, 'VALIDATION_ERROR', 'The event stream does not accept query parameters.');
  }
  // The simulator supplies an explicit CORS response header for its Vite origins.
  const origin = request.get('origin');
  if (origin && origin !== response.getHeader('Access-Control-Allow-Origin') &&
      origin !== `${request.protocol}://${request.get('host')}`) {
    return sendError(response, 403, 'EVENT_STREAM_ORIGIN_FORBIDDEN', 'This origin cannot open the event stream.');
  }
  const error = subscribeToEvents(response);
  if (error === 'EVENT_STREAM_FULL') {
    return sendError(response, 429, error, 'The event stream subscriber limit has been reached.');
  }
  if (error) return sendError(response, 503, error, 'The event stream is unavailable.');
}
