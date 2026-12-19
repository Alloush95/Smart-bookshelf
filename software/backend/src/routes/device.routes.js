import { Router } from 'express';
import { getDeviceCommands, postCommandAcknowledgement, postHeartbeat, postWeightReading } from '../controllers/device.controller.js';
import { createDeviceAuth } from '../middleware/device-auth.js';

export function createDeviceRouter(configuration) {
  const router = Router();
  const { authenticateDevice, isDeviceProvisioned } = createDeviceAuth(configuration);
  Object.defineProperty(router, 'isDeviceProvisioned', { value: isDeviceProvisioned });
  router.post('/:deviceId/heartbeat', authenticateDevice, postHeartbeat);
  router.post('/:deviceId/readings', authenticateDevice, postWeightReading);
  router.get('/:deviceId/commands', (request, response, next) => {
    response.set('Cache-Control', 'no-store');
    next();
  }, authenticateDevice, getDeviceCommands);
  router.post('/:deviceId/commands/:commandId/ack', authenticateDevice, postCommandAcknowledgement);
  return router;
}
