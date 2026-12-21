import { randomBytes } from 'node:crypto';

export const testEnv = {
  DATABASE_URL: 'postgresql://localhost/tomato_live',
  JWT_SECRET: randomBytes(32).toString('base64url'),
};
