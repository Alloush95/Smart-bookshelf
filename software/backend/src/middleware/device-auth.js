import { createHash, timingSafeEqual } from 'node:crypto';
import { sendError } from './error-handler.js';
import { findActiveDevice } from '../services/device.service.js';
import { isInventoryId } from '../services/inventory.service.js';

const isDeviceId = (id) => typeof id === 'string' && isInventoryId(id);

function parseControllers(configuration) {
  if (!configuration) return null;
  let entries;
  try {
    entries = JSON.parse(configuration);
  } catch {
    return null;
  }
  if (!Array.isArray(entries) || entries.length === 0) return null;

  const controllers = [];
  const seenDigests = new Set();
  for (const entry of entries) {
    if (!entry || Object.keys(entry).length !== 2 ||
        typeof entry.tokenDigest !== 'string' || entry.tokenDigest.length !== 64 ||
        !/^[a-f0-9]{64}$/i.test(entry.tokenDigest) ||
        !Array.isArray(entry.deviceIds) || entry.deviceIds.length === 0 ||
        !entry.deviceIds.every(isDeviceId)) return null;

    const digest = entry.tokenDigest.toLowerCase();
    if (seenDigests.has(digest)) return null;
    seenDigests.add(digest);
    controllers.push({
      digest: Buffer.from(digest, 'hex'),
      deviceIds: new Set(entry.deviceIds.map((id) => id.toLowerCase())),
    });
  }
  return controllers;
}

export function isDeviceInControllerConfiguration(configuration, deviceId) {
  return parseControllers(configuration)?.some(({ deviceIds }) => deviceIds.has(deviceId)) ?? false;
}

export function createDeviceAuth(configuration) {
  const controllers = parseControllers(configuration);

  async function authenticateDevice(request, response, next) {
    const receivedAt = new Date();
    if (!controllers) {
      return sendError(response, 503, 'SERVICE_UNAVAILABLE', 'Device authentication is unavailable.');
    }

    const token = /^Bearer ([a-f0-9]{64})$/i.exec(request.get('authorization') ?? '')?.[1];
    let controller;
    if (token) {
      const digest = createHash('sha256').update(token).digest();
      for (const candidate of controllers) {
        if (timingSafeEqual(digest, candidate.digest)) controller = candidate;
      }
    }
    if (!controller) {
      response.set('WWW-Authenticate', 'Bearer');
      return sendError(response, 401, 'DEVICE_UNAUTHENTICATED', 'Valid device credentials are required.');
    }

    if (!isDeviceId(request.params.deviceId)) {
      return sendError(response, 400, 'VALIDATION_ERROR', 'Device ID must be a UUID.');
    }
    const deviceId = request.params.deviceId.toLowerCase();
    if (!controller.deviceIds.has(deviceId)) {
      return sendError(response, 403, 'DEVICE_FORBIDDEN', 'The controller cannot access this device.');
    }

    const device = await findActiveDevice(deviceId);
    if (!device) return sendError(response, 404, 'DEVICE_NOT_FOUND', 'Device not found.');

    response.locals.device = device;
    response.locals.deviceReceivedAt = receivedAt;
    return next();
  }

  function isDeviceProvisioned(deviceId) {
    if (!controllers) return null;
    return controllers.some(({ deviceIds }) => deviceIds.has(deviceId.toLowerCase()));
  }

  return { authenticateDevice, isDeviceProvisioned };
}
