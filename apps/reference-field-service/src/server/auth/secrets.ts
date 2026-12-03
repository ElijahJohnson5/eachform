import { createHash, randomBytes } from 'node:crypto';

/** A new random secret (session cookie or API token), 256 bits, base64url. */
export function generateSecret(prefix = ''): string {
  return prefix + randomBytes(32).toString('base64url');
}

/** sha256 hex digest; what we store instead of the secret itself. */
export function hashSecret(secret: string): string {
  return createHash('sha256').update(secret, 'utf8').digest('hex');
}

export const API_TOKEN_PREFIX = 'fst_';
