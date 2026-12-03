/**
 * Configuration of the WhatsApp Cloud API engine (fork feature, ENGINE_TYPE=meta-cloud-api).
 *
 * Deployment-wide settings come from the environment. The per-session numbers live in a JSON file
 * (META_CLOUD_CONFIG_FILE, default ./data/meta-cloud/numbers.json) that maps a session id or name to
 * the Cloud API number it drives:
 *
 *   {
 *     "sales": { "phoneNumberId": "1234567890", "wabaId": "9876543210", "accessToken": "EAAG..." },
 *     "<session uuid>": { "phoneNumberId": "...", "wabaId": "...", "accessTokenEnv": "META_TOKEN_SUPPORT" }
 *   }
 *
 * The file and every token in it are secrets. The file is created owner-only (0600) and tightened to 0600
 * when found looser. No value read here is ever logged or returned by an API: errors name the session key
 * and the field, never a value.
 */
import * as fs from 'fs';
import * as path from 'path';

/** Current stable Graph API version at the time of writing (released 2026-11-04). */
export const DEFAULT_META_GRAPH_VERSION = 'v27.0';
export const DEFAULT_META_CLOUD_CONFIG_FILE = './data/meta-cloud/numbers.json';
export const META_GRAPH_HOST = 'https://graph.facebook.com';
export const META_GRAPH_VERSION_RE = /^v\d{1,3}\.\d{1,2}$/;

const GRAPH_ID_RE = /^\d{5,32}$/;
const ENV_NAME_RE = /^[A-Z_][A-Z0-9_]{0,127}$/;
const OWNER_ONLY = 0o600;

export interface MetaCloudSettings {
  /** META_APP_SECRET: verifies X-Hub-Signature-256 on webhook POSTs. Unset means every POST is refused. */
  appSecret?: string;
  /** META_WEBHOOK_VERIFY_TOKEN: answers Meta's subscription handshake. Unset means the handshake is refused. */
  verifyToken?: string;
  graphVersion: string;
  configFile: string;
}

/** A session's Cloud API number, with its token resolved. */
export interface MetaCloudNumberConfig {
  phoneNumberId: string;
  wabaId: string;
  accessToken: string;
}

export class MetaCloudConfigError extends Error {}

const nonBlank = (value: string | undefined): string | undefined =>
  value !== undefined && value.trim() !== '' ? value.trim() : undefined;

export function readMetaCloudSettings(env: NodeJS.ProcessEnv = process.env): MetaCloudSettings {
  return {
    appSecret: nonBlank(env.META_APP_SECRET),
    verifyToken: nonBlank(env.META_WEBHOOK_VERIFY_TOKEN),
    graphVersion: nonBlank(env.META_GRAPH_VERSION) ?? DEFAULT_META_GRAPH_VERSION,
    configFile: nonBlank(env.META_CLOUD_CONFIG_FILE) ?? DEFAULT_META_CLOUD_CONFIG_FILE,
  };
}

export function graphBaseUrl(graphVersion: string): string {
  if (!META_GRAPH_VERSION_RE.test(graphVersion)) {
    throw new MetaCloudConfigError('META_GRAPH_VERSION must look like v27.0');
  }
  return `${META_GRAPH_HOST}/${graphVersion}`;
}

/**
 * Create the numbers file owner-only when it is missing (an empty map, parent directory 0700), and tighten an
 * existing one to 0600 when group or others can read it. Best-effort on a filesystem without POSIX modes.
 */
export function ensureMetaCloudConfigFile(file: string): void {
  const dir = path.dirname(file);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.writeFileSync(file, '{}\n', { mode: OWNER_ONLY, flag: 'wx' });
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  try {
    if ((fs.statSync(file).mode & 0o077) !== 0) fs.chmodSync(file, OWNER_ONLY);
  } catch {
    /* best-effort hardening */
  }
}

interface RawNumberEntry {
  phoneNumberId?: unknown;
  wabaId?: unknown;
  accessToken?: unknown;
  accessTokenEnv?: unknown;
}

function readEntries(file: string): Record<string, RawNumberEntry> {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    throw new MetaCloudConfigError(`Cannot read the Meta Cloud numbers file (${file})`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // The parser's message can quote file content, which may be a token: never pass it on.
    throw new MetaCloudConfigError(`The Meta Cloud numbers file (${file}) is not valid JSON`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new MetaCloudConfigError(`The Meta Cloud numbers file (${file}) must be a JSON object keyed by session`);
  }
  return parsed as Record<string, RawNumberEntry>;
}

function resolveToken(key: string, entry: RawNumberEntry, env: NodeJS.ProcessEnv): string {
  if (typeof entry.accessTokenEnv === 'string') {
    if (!ENV_NAME_RE.test(entry.accessTokenEnv)) {
      throw new MetaCloudConfigError(`Meta Cloud number "${key}": accessTokenEnv must be an env var name`);
    }
    const token = nonBlank(env[entry.accessTokenEnv]);
    if (!token) {
      throw new MetaCloudConfigError(
        `Meta Cloud number "${key}": env var ${entry.accessTokenEnv} named by accessTokenEnv is not set`,
      );
    }
    return token;
  }
  const token = typeof entry.accessToken === 'string' ? nonBlank(entry.accessToken) : undefined;
  if (!token) {
    throw new MetaCloudConfigError(`Meta Cloud number "${key}": set accessToken or accessTokenEnv`);
  }
  return token;
}

/**
 * The number configured for a session, looked up by session id first and then by session name. Throws a
 * MetaCloudConfigError (message free of secrets) when the session has no valid entry.
 */
export function loadMetaCloudNumber(
  file: string,
  keys: { sessionId: string; sessionName?: string },
  env: NodeJS.ProcessEnv = process.env,
): MetaCloudNumberConfig {
  const entries = readEntries(file);
  const key = [keys.sessionId, keys.sessionName].find(
    (candidate): candidate is string => !!candidate && Object.prototype.hasOwnProperty.call(entries, candidate),
  );
  if (!key) {
    throw new MetaCloudConfigError(
      `No Meta Cloud number is configured for this session: add an entry keyed by its id or name to ${file}`,
    );
  }
  const entry = entries[key];
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new MetaCloudConfigError(`Meta Cloud number "${key}" must be an object`);
  }
  for (const field of ['phoneNumberId', 'wabaId'] as const) {
    const value = entry[field];
    if (typeof value !== 'string' || !GRAPH_ID_RE.test(value)) {
      throw new MetaCloudConfigError(`Meta Cloud number "${key}": ${field} must be a numeric id string`);
    }
  }
  return {
    phoneNumberId: entry.phoneNumberId as string,
    wabaId: entry.wabaId as string,
    accessToken: resolveToken(key, entry, env),
  };
}
