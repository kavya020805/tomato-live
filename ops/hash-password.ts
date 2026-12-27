import { text } from 'node:stream/consumers';
import {
  hashPassword,
  maxPasswordLength,
} from '../apps/api/src/identity/passwords.ts';

/** Reads a password from standard input and prints only its Argon2id hash. */
const password = (await text(process.stdin)).replace(/\r?\n$/, '');
if (password.length < 24 || password.length > maxPasswordLength) {
  console.error(`The password needs 24 to ${maxPasswordLength} characters.`);
  process.exitCode = 1;
} else console.log(await hashPassword(password));
