import { Router } from 'express';
import { postHeartbeat } from '../controllers/device.controller.js';
import { createDeviceAuth } from '../middleware/device-auth.js';

export function createDeviceRouter(configuration) {
  const router = Router();
  router.post('/:deviceId/heartbeat', createDeviceAuth(configuration), postHeartbeat);
  return router;
}
