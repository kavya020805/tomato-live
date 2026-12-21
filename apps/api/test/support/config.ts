import { randomBytes } from 'node:crypto';

export const testEnv = {
  DATABASE_URL: 'postgresql://localhost/tomato_live',
  PAYMENT_WEBHOOK_SECRET: randomBytes(32).toString('base64url'),
  JWT_SECRET: randomBytes(32).toString('base64url'),
};
