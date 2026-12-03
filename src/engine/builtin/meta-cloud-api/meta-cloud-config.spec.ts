import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  DEFAULT_META_CLOUD_CONFIG_FILE,
  DEFAULT_META_GRAPH_VERSION,
  ensureMetaCloudConfigFile,
  graphBaseUrl,
  loadMetaCloudNumber,
  MetaCloudConfigError,
  readMetaCloudSettings,
} from './meta-cloud-config';

describe('Meta Cloud config', () => {
  let dir: string;
  let file: string;
  const write = (content: unknown): void => fs.writeFileSync(file, JSON.stringify(content), { mode: 0o600 });

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-meta-cloud-'));
    file = path.join(dir, 'meta', 'numbers.json');
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('reads settings with the documented defaults', () => {
    expect(readMetaCloudSettings({})).toEqual({
      appSecret: undefined,
      verifyToken: undefined,
      graphVersion: DEFAULT_META_GRAPH_VERSION,
      configFile: DEFAULT_META_CLOUD_CONFIG_FILE,
    });
    expect(readMetaCloudSettings({ META_GRAPH_VERSION: ' v26.0 ', META_APP_SECRET: '  ' })).toMatchObject({
      graphVersion: 'v26.0',
      appSecret: undefined,
    });
    expect(graphBaseUrl('v27.0')).toBe('https://graph.facebook.com/v27.0');
    expect(() => graphBaseUrl('v27.0/../me')).toThrow(MetaCloudConfigError);
  });

  it('creates a missing numbers file owner-only, and tightens a loose one', () => {
    ensureMetaCloudConfigFile(file);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({});
    if (process.platform !== 'win32') {
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      fs.chmodSync(file, 0o644);
      ensureMetaCloudConfigFile(file);
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    }
  });

  it('finds a number by session id first, then by session name', () => {
    ensureMetaCloudConfigFile(file);
    write({
      sales: { phoneNumberId: '1111111', wabaId: '2222222', accessToken: 'token-by-name' },
      'uuid-1': { phoneNumberId: '3333333', wabaId: '4444444', accessToken: 'token-by-id' },
    });
    expect(loadMetaCloudNumber(file, { sessionId: 'uuid-1', sessionName: 'sales' })).toEqual({
      phoneNumberId: '3333333',
      wabaId: '4444444',
      accessToken: 'token-by-id',
    });
    expect(loadMetaCloudNumber(file, { sessionId: 'uuid-2', sessionName: 'sales' }).accessToken).toBe('token-by-name');
  });

  it('resolves a token named by accessTokenEnv', () => {
    ensureMetaCloudConfigFile(file);
    write({ sales: { phoneNumberId: '1111111', wabaId: '2222222', accessTokenEnv: 'META_TOKEN_SALES' } });
    expect(
      loadMetaCloudNumber(file, { sessionId: 'x', sessionName: 'sales' }, { META_TOKEN_SALES: 'from-env' }).accessToken,
    ).toBe('from-env');
    expect(() => loadMetaCloudNumber(file, { sessionId: 'x', sessionName: 'sales' }, {})).toThrow(
      /META_TOKEN_SALES named by accessTokenEnv is not set/,
    );
  });

  it.each([
    ['an unknown session', {}, /No Meta Cloud number is configured/],
    [
      'a non-numeric phone number id',
      { s: { phoneNumberId: 'abc', wabaId: '2222222', accessToken: 't' } },
      /phoneNumberId/,
    ],
    ['a missing token', { s: { phoneNumberId: '1111111', wabaId: '2222222' } }, /set accessToken or accessTokenEnv/],
    [
      'a bad env var name',
      { s: { phoneNumberId: '1111111', wabaId: '2222222', accessTokenEnv: 'x; rm' } },
      /env var name/,
    ],
  ])('refuses %s with a message free of secrets', (_label, content, message) => {
    ensureMetaCloudConfigFile(file);
    write(content);
    expect(() => loadMetaCloudNumber(file, { sessionId: 's' })).toThrow(message);
  });

  it('never repeats file content when the JSON is broken', () => {
    ensureMetaCloudConfigFile(file);
    fs.writeFileSync(file, '{"s": {"accessToken": "EAAG-SECRET"');
    let caught: unknown;
    try {
      loadMetaCloudNumber(file, { sessionId: 's' });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(MetaCloudConfigError);
    expect(String((caught as Error).message)).not.toContain('EAAG-SECRET');
  });
});
