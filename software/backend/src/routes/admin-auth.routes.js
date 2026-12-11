import express from 'express';
import { postAdminLogin } from '../controllers/admin-login.controller.js';
import { sendError } from '../middleware/error-handler.js';

const router = express.Router();
const parseLogin = express.json({ limit: 4096, inflate: false });

router.post('/login', (request, response, next) => {
  response.set('Cache-Control', 'no-store');
  parseLogin(request, response, (error) => {
    if (error?.status === 415) {
      return sendError(response, 400, 'VALIDATION_ERROR', 'Login requires uncompressed UTF-8 JSON.');
    }
    return next(error);
  });
}, postAdminLogin);

export default router;
