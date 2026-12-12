import express from 'express';
import { sendError } from './error-handler.js';

const utf8 = new TextDecoder('utf-8', { fatal: true });

export function parseAdminMetadata(resource, reviver) {
  const parse = express.json({
    limit: '8kb',
    inflate: false,
    reviver,
    verify(_request, _response, bytes, encoding) {
      if (encoding !== 'utf-8') throw new Error('Expected UTF-8.');
      utf8.decode(bytes);
    },
  });
  return (request, response, next) => parse(request, response, (error) => {
    if (error?.status === 415 || error?.type === 'entity.verify.failed') {
      return sendError(response, 400, 'VALIDATION_ERROR', `${resource} metadata requires uncompressed UTF-8 JSON.`);
    }
    return next(error);
  });
}
