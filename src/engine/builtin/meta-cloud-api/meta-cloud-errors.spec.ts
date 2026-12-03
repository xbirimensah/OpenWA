import { HttpStatus } from '@nestjs/common';
import { mapMetaGraphError } from './meta-cloud-errors';

const responseOf = (error: ReturnType<typeof mapMetaGraphError>): { message: string; metaError: { code?: number } } =>
  error.getResponse() as { message: string; metaError: { code?: number } };

describe('mapMetaGraphError', () => {
  it('says a template is required for 131047 (outside the 24h window)', () => {
    const error = mapMetaGraphError(
      { code: 131047, message: 'Re-engagement message', fbtrace_id: 'trace' },
      HttpStatus.BAD_REQUEST,
    );
    expect(error.getStatus()).toBe(HttpStatus.UNPROCESSABLE_ENTITY);
    expect(responseOf(error).message).toMatch(/^Template required: .*24 hours.*template/);
    expect(responseOf(error).message).toContain('meta-templates/send');
    expect(responseOf(error).metaError).toEqual({ code: 131047, subcode: undefined, fbtraceId: 'trace' });
  });

  it.each([
    [4, HttpStatus.TOO_MANY_REQUESTS],
    [80007, HttpStatus.TOO_MANY_REQUESTS],
    [130429, HttpStatus.TOO_MANY_REQUESTS],
    [131056, HttpStatus.TOO_MANY_REQUESTS],
    [100, HttpStatus.BAD_REQUEST],
    [131009, HttpStatus.BAD_REQUEST],
    [132000, HttpStatus.BAD_REQUEST],
    [132001, HttpStatus.BAD_REQUEST],
    [131026, HttpStatus.UNPROCESSABLE_ENTITY],
    [190, HttpStatus.BAD_GATEWAY],
    [0, HttpStatus.BAD_GATEWAY],
    [10, HttpStatus.BAD_GATEWAY],
    [133010, HttpStatus.BAD_GATEWAY],
  ])('maps Meta code %s to HTTP %s', (code, status) => {
    expect(mapMetaGraphError({ code, message: 'x' }, HttpStatus.BAD_REQUEST).getStatus()).toBe(status);
  });

  it("carries Meta's detail text and code in the message", () => {
    const error = mapMetaGraphError(
      { code: 131009, message: 'Parameter value is not valid', error_data: { details: 'to: invalid number' } },
      HttpStatus.BAD_REQUEST,
    );
    expect(responseOf(error).message).toBe('Meta rejected the request. Meta error 131009: to: invalid number');
  });

  it('answers 502 for an error body Meta did not send', () => {
    const error = mapMetaGraphError(undefined, HttpStatus.INTERNAL_SERVER_ERROR);
    expect(error.getStatus()).toBe(HttpStatus.BAD_GATEWAY);
    expect(responseOf(error).message).toMatch(/^Meta Graph API failed/);
  });
});
