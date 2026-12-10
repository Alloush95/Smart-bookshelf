import 'dotenv/config';
import express from 'express';

const app = express();
const port = Number(process.env.PORT) || 3000;

app.use(express.json());

app.get('/api/health', (request, response) => {
  response.status(200).json({
    status: 'ok',
    message: 'Backend is running',
  });
});

app.listen(port, () => {
  console.log(`Backend listening on port ${port}`);
});