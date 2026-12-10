import express from 'express';
import inventoryRoutes from './routes/inventory.routes.js';
import { errorHandler } from './middleware/error-handler.js';

export const app = express();

app.use(express.json());

app.get('/api/health', (request, response) => {
  response.status(200).json({
    status: 'ok',
    message: 'Backend is running',
  });
});

app.use('/api/v1', inventoryRoutes);
app.use(errorHandler);
