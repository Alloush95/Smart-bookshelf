import express from 'express';
import inventoryRoutes from './routes/inventory.routes.js';
import { createDeviceRouter } from './routes/device.routes.js';
import { errorHandler, sendError } from './middleware/error-handler.js';

export const app = express();

app.use(express.json());

app.get('/api/health', (request, response) => {
  response.status(200).json({
    status: 'ok',
    message: 'Backend is running',
  });
});

app.use('/api/v1', inventoryRoutes);
app.use('/api/v1/devices', createDeviceRouter(process.env.SMART_BOOKSHELF_DEVICE_CONTROLLERS));
app.use('/api/v1', (request, response) => {
  sendError(response, 404, 'ROUTE_NOT_FOUND', 'API route not found.');
});
app.use(errorHandler);
