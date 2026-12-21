import { hash } from '@node-rs/argon2';

export { verify as verifyPassword } from '@node-rs/argon2';
export const maxPasswordLength = 128;

export function hashPassword(password: string | Buffer) {
  // The library defaults to Argon2id. Verify the persisted format in the tests.
  return hash(password, {
    memoryCost: 19_456,
    timeCost: 2,
    parallelism: 1,
  });
}

export function normalizeLogin(value: string) {
  return value.trim().toLowerCase();
}
