import { createHash, createHmac, timingSafeEqual } from 'crypto';

const SIGNATURE_RE = /^sha256=([0-9a-f]{64})$/i;

/**
 * Whether `header` (X-Hub-Signature-256) is `sha256=` plus the hex HMAC-SHA256 of the exact request bytes,
 * keyed with the app secret. Constant-time on the digest. False for a missing secret, body or header.
 */
export function verifyMetaSignature(
  rawBody: Buffer | undefined,
  header: string | string[] | undefined,
  appSecret: string | undefined,
): boolean {
  if (!appSecret || !rawBody || typeof header !== 'string') return false;
  const match = SIGNATURE_RE.exec(header.trim());
  if (!match) return false;
  const given = Buffer.from(match[1].toLowerCase(), 'hex');
  const expected = createHmac('sha256', appSecret).update(rawBody).digest();
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/**
 * Constant-time comparison of the hub.verify_token Meta echoes against the configured one. Both sides are
 * hashed first so neither the comparison nor an early length check leaks the token's length.
 */
export function verifyTokenMatches(given: unknown, expected: string | undefined): boolean {
  if (!expected || typeof given !== 'string' || given === '') return false;
  const a = createHash('sha256').update(given).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}
