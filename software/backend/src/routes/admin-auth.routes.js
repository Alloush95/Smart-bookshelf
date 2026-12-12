import express from 'express';
import { postAdminLogin } from '../controllers/admin-login.controller.js';
import { getAdminProfile, postAdminLogout, requireEmptyAdminRequest } from '../controllers/admin-session.controller.js';
import { authenticateAdmin } from '../middleware/admin-auth.js';
import { sendError } from '../middleware/error-handler.js';
import { parseAdminMetadata } from '../middleware/admin-json.js';
import { deleteAdminDevice, getAdminDevices, postAdminDevice, patchAdminDevice, postMaintenancePulse } from '../controllers/admin-device.controller.js';
import { getAdminDashboard, getAdminRegistration, getAdminWeightEvent, getAdminWeightEvents, postAdminEventResolution,
  postRegistration, postRegistrationCancel, postRegistrationComplete, getSectionReconciliation,
  postSectionReconciliation, postBorrowingCancellation } from '../controllers/admin-operations.controller.js';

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
  router.get('/dashboard', authenticateAdmin, requireEmptyAdminRequest, getAdminDashboard);
  router.post('/auth/logout', authenticateAdmin, requireEmptyAdminRequest, postAdminLogout);
  router.get('/devices', authenticateAdmin, getAdminDevices);
  router.post('/devices', authenticateAdmin, parseDevice, postAdminDevice);
  router.patch('/devices/:deviceId', authenticateAdmin, parseDevice,
    (request, response) => patchAdminDevice(request, response, isDeviceProvisioned));
  router.delete('/devices/:deviceId', authenticateAdmin, deleteAdminDevice);
  router.post('/sections/:sectionId/led', authenticateAdmin, parseAdminMetadata('LED maintenance'), postMaintenancePulse);
  router.get('/registrations/:registrationId', authenticateAdmin, requireEmptyAdminRequest, getAdminRegistration);
  const parseRegistration = parseAdminMetadata('Registration');
  router.post('/sections/:sectionId/registrations', authenticateAdmin, parseRegistration, postRegistration);
  router.post('/registrations/:registrationId/complete', authenticateAdmin, parseRegistration, postRegistrationComplete);
  router.post('/registrations/:registrationId/cancel', authenticateAdmin, parseRegistration, postRegistrationCancel);
  router.get('/sections/:sectionId/reconciliation', authenticateAdmin, requireEmptyAdminRequest, getSectionReconciliation);
  router.post('/sections/:sectionId/reconciliation', authenticateAdmin, parseAdminMetadata('Reconciliation'), postSectionReconciliation);
  router.post('/borrowings/:borrowingId/cancel', authenticateAdmin, parseAdminMetadata('Borrowing cancellation'), postBorrowingCancellation);
  router.get('/weight-events', authenticateAdmin, getAdminWeightEvents);
  router.get('/weight-events/:weightEventId', authenticateAdmin, requireEmptyAdminRequest, getAdminWeightEvent);
  router.post('/weight-events/:weightEventId/resolve', authenticateAdmin, parseAdminMetadata('Weight event'), postAdminEventResolution);
  router.use((error, _request, response, next) => {
    // Express can reject malformed path encoding before invoking authentication.
    response.set('Cache-Control', 'no-store');
    return next(error);
  });
  return router;
}
