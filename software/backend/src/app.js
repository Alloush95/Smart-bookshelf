import express from 'express';
import inventoryRoutes from './routes/inventory.routes.js';
import borrowingRoutes from './routes/borrowing.routes.js';
import { createDeviceRouter } from './routes/device.routes.js';
import { errorHandler, sendError } from './middleware/error-handler.js';
import { captureReadingNumbers } from './services/weight-reading.service.js';
import { getEvents } from './controllers/events.controller.js';
import { createAdminAuthRouter } from './routes/admin-auth.routes.js';
import adminMetadataRoutes from './routes/admin-metadata.routes.js';

export const app = express();
const hardwareRoutes = createDeviceRouter(process.env.SMART_BOOKSHELF_DEVICE_CONTROLLERS);

app.use('/api/v1/admin', createAdminAuthRouter(hardwareRoutes.isDeviceProvisioned));
app.use('/api/v1', (request, response, next) => {
  if (['POST', 'PATCH', 'DELETE'].includes(request.method)) return adminMetadataRoutes(request, response, next);
  return next();
});
app.use(express.json({ reviver: captureReadingNumbers }));

app.get('/api/health', (request, response) => {
  response.status(200).json({
    status: 'ok',
    message: 'Backend is running',
  });
});

app.use('/api/v1', inventoryRoutes);
app.use('/api/v1', borrowingRoutes);
app.use('/api/v1/devices', hardwareRoutes);
app.get('/api/v1/events', getEvents);
app.use('/api/v1', (request, response) => {
  sendError(response, 404, 'ROUTE_NOT_FOUND', 'API route not found.');
});
app.use(errorHandler);
