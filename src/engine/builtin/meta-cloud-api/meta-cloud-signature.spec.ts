import { createHmac } from 'crypto';
import { verifyMetaSignature, verifyTokenMatches } from './meta-cloud-signature';

describe('verifyMetaSignature', () => {
  const secret = 'app-secret';
  const body = Buffer.from('{"object":"whatsapp_business_account","entry":[]}');
  const sign = (bytes: Buffer, key = secret): string =>
    `sha256=${createHmac('sha256', key).update(bytes).digest('hex')}`;

  it('accepts the HMAC-SHA256 of the exact raw bytes', () => {
    expect(verifyMetaSignature(body, sign(body), secret)).toBe(true);
  });

  it('accepts an upper-case hex digest', () => {
    expect(verifyMetaSignature(body, sign(body).toUpperCase().replace('SHA256=', 'sha256='), secret)).toBe(true);
  });

  it('rejects a signature over different bytes (a re-serialised body is not the signed one)', () => {
    const reserialised = Buffer.from(JSON.stringify(JSON.parse(body.toString()), null, 1));
    expect(verifyMetaSignature(reserialised, sign(body), secret)).toBe(false);
  });

  it('rejects a signature made with another secret', () => {
    expect(verifyMetaSignature(body, sign(body, 'other'), secret)).toBe(false);
  });

  it.each([
    ['a missing header', undefined],
    ['a header without the sha256= prefix', createHmac('sha256', secret).update(body).digest('hex')],
    ['a truncated digest', 'sha256=abcd'],
    ['a repeated header', ['sha256=00', 'sha256=11']],
  ] as Array<[string, string | string[] | undefined]>)('rejects %s', (_label, header) => {
    expect(verifyMetaSignature(body, header, secret)).toBe(false);
  });

  it('rejects everything while the app secret is unset', () => {
    expect(verifyMetaSignature(body, sign(body, ''), undefined)).toBe(false);
    expect(verifyMetaSignature(body, sign(body, ''), '')).toBe(false);
  });

  it('rejects a request whose raw body was not captured', () => {
    expect(verifyMetaSignature(undefined, sign(body), secret)).toBe(false);
  });
});

describe('verifyTokenMatches', () => {
  it('matches only the configured token', () => {
    expect(verifyTokenMatches('s3cret-token', 's3cret-token')).toBe(true);
    expect(verifyTokenMatches('s3cret-tokeN', 's3cret-token')).toBe(false);
    expect(verifyTokenMatches('s3cret', 's3cret-token')).toBe(false);
  });

  it('refuses while no token is configured, and refuses a missing or non-string one', () => {
    expect(verifyTokenMatches('anything', undefined)).toBe(false);
    expect(verifyTokenMatches('', 'token')).toBe(false);
    expect(verifyTokenMatches(['token'], 'token')).toBe(false);
    expect(verifyTokenMatches(undefined, 'token')).toBe(false);
  });
});
