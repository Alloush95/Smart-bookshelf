import express from 'express';
import { postAdminLogin } from '../controllers/admin-login.controller.js';
import { getAdminProfile, postAdminLogout, requireEmptyAdminRequest } from '../controllers/admin-session.controller.js';
import { authenticateAdmin } from '../middleware/admin-auth.js';
import { sendError } from '../middleware/error-handler.js';
import { parseAdminMetadata } from '../middleware/admin-json.js';
import { getAdminDevices, postAdminDevice, patchAdminDevice } from '../controllers/admin-device.controller.js';

export function createAdminAuthRouter(isDeviceProvisioned) {
  const router = express.Router();
  const parseLogin = express.json({ limit: 4096, inflate: false });

  router.post('/auth/login', (request, response, next) => {
    response.set('Cache-Control', 'no-store');
    parseLogin(request, response, (error) => {
      if (error?.status === 415) {
        return sendError(response, 400, 'VALIDATION_ERROR', 'Login requires uncompressed UTF-8 JSON.');
      }
      return next(error);
    });
  }, postAdminLogin);

  const parseDevice = parseAdminMetadata('Device');
  router.get('/me', authenticateAdmin, requireEmptyAdminRequest, getAdminProfile);
  router.post('/auth/logout', authenticateAdmin, requireEmptyAdminRequest, postAdminLogout);
  router.get('/devices', authenticateAdmin, getAdminDevices);
  router.post('/devices', authenticateAdmin, parseDevice, postAdminDevice);
  router.patch('/devices/:deviceId', authenticateAdmin, parseDevice,
    (request, response) => patchAdminDevice(request, response, isDeviceProvisioned));
  router.use((error, request, response, next) => {
    if (request.method === 'PATCH') response.set('Cache-Control', 'no-store');
    next(error);
  });
  return router;
}
