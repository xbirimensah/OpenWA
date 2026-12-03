import { createHmac } from 'crypto';
import { UnauthorizedException } from '@nestjs/common';
import type { Request, Response } from 'express';
import { MetaCloudWebhookController } from './meta-cloud-webhook.controller';
import { metaCloudNumberRegistry } from '../../engine/builtin/meta-cloud-api/meta-cloud-registry';
import { PUBLIC_KEY } from '../auth/decorators/auth.decorators';

const SECRET = 'app-secret';
const VERIFY = 'verify-me';

function fakeRes(): Response & { statusCode?: number; payload?: unknown } {
  const res: Partial<Response> & { statusCode?: number; payload?: unknown } = {};
  res.status = jest.fn((code: number) => {
    res.statusCode = code;
    return res as Response;
  });
  res.type = jest.fn(() => res as Response);
  res.send = jest.fn((body: unknown) => {
    res.payload = body;
    return res as Response;
  });
  res.json = jest.fn((body: unknown) => {
    res.payload = body;
    return res as Response;
  });
  return res as Response & { statusCode?: number; payload?: unknown };
}

const notification = (phoneNumberId: string): Record<string, unknown> => ({
  object: 'whatsapp_business_account',
  entry: [
    {
      id: 'WABA',
      changes: [
        {
          field: 'messages',
          value: {
            messaging_product: 'whatsapp',
            metadata: { display_phone_number: '15550783881', phone_number_id: phoneNumberId },
            messages: [{ from: '491511', id: 'wamid.IN', type: 'text', text: { body: 'hi' } }],
          },
        },
      ],
    },
  ],
});

const signed = (body: unknown, secret = SECRET): { raw: Buffer; signature: string } => {
  const raw = Buffer.from(JSON.stringify(body));
  return { raw, signature: `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}` };
};

const flush = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

describe('MetaCloudWebhookController', () => {
  const controller = new MetaCloudWebhookController();

  beforeEach(() => {
    process.env.META_APP_SECRET = SECRET;
    process.env.META_WEBHOOK_VERIFY_TOKEN = VERIFY;
  });
  afterEach(() => {
    delete process.env.META_APP_SECRET;
    delete process.env.META_WEBHOOK_VERIFY_TOKEN;
    metaCloudNumberRegistry.clear();
  });

  it('is public at the class level, so the API-key guard lets Meta in', () => {
    expect(Reflect.getMetadata(PUBLIC_KEY, MetaCloudWebhookController)).toBe(true);
  });

  describe('GET handshake', () => {
    const verify = (query: Record<string, unknown>): Response & { statusCode?: number; payload?: unknown } => {
      const res = fakeRes();
      controller.verify({ query } as unknown as Request, res);
      return res;
    };

    it('echoes the challenge when the verify token matches', () => {
      const res = verify({ 'hub.mode': 'subscribe', 'hub.verify_token': VERIFY, 'hub.challenge': '1158201444' });
      expect(res.statusCode).toBe(200);
      expect(res.payload).toBe('1158201444');
    });

    it('reads the parameters when the query parser nested them', () => {
      const res = verify({ hub: { mode: 'subscribe', verify_token: VERIFY, challenge: '42' } });
      expect(res.payload).toBe('42');
    });

    it.each([
      ['a wrong token', { 'hub.mode': 'subscribe', 'hub.verify_token': 'nope', 'hub.challenge': '1' }],
      ['another mode', { 'hub.mode': 'unsubscribe', 'hub.verify_token': VERIFY, 'hub.challenge': '1' }],
      [
        'a challenge that is not a plain token',
        { 'hub.mode': 'subscribe', 'hub.verify_token': VERIFY, 'hub.challenge': '<script>' },
      ],
    ])('answers 403 for %s', (_label, query) => {
      expect(verify(query).statusCode).toBe(403);
    });

    it('answers 403 while no verify token is configured', () => {
      delete process.env.META_WEBHOOK_VERIFY_TOKEN;
      expect(verify({ 'hub.mode': 'subscribe', 'hub.verify_token': '', 'hub.challenge': '1' }).statusCode).toBe(403);
    });
  });

  describe('POST notifications', () => {
    it('routes a signed notification by phone_number_id to the session that drives that number', async () => {
      const target = { handleWebhookValue: jest.fn().mockResolvedValue(undefined) };
      metaCloudNumberRegistry.register('111', target);
      const body = notification('111');
      const { raw, signature } = signed(body);

      expect(controller.receive({ body, rawBody: raw } as unknown as Request & { rawBody?: Buffer }, signature)).toBe(
        'EVENT_RECEIVED',
      );
      expect(target.handleWebhookValue).not.toHaveBeenCalled(); // answered before handling
      await flush();
      expect(target.handleWebhookValue).toHaveBeenCalledWith(
        expect.objectContaining({ metadata: expect.objectContaining({ phone_number_id: '111' }) as unknown }),
      );
    });

    it('acknowledges and ignores a number no session drives', async () => {
      const target = { handleWebhookValue: jest.fn().mockResolvedValue(undefined) };
      metaCloudNumberRegistry.register('111', target);
      const body = notification('222');
      const { raw, signature } = signed(body);
      expect(controller.receive({ body, rawBody: raw } as unknown as Request & { rawBody?: Buffer }, signature)).toBe(
        'EVENT_RECEIVED',
      );
      await flush();
      expect(target.handleWebhookValue).not.toHaveBeenCalled();
    });

    it.each([
      ['no signature', (): string | undefined => undefined],
      [
        'a signature made with another secret',
        (): string | undefined => signed(notification('111'), 'other').signature,
      ],
    ])('rejects %s with 401 and hands nothing on', async (_label, makeSignature) => {
      const target = { handleWebhookValue: jest.fn() };
      metaCloudNumberRegistry.register('111', target);
      const body = notification('111');
      const { raw } = signed(body);
      expect(() =>
        controller.receive({ body, rawBody: raw } as unknown as Request & { rawBody?: Buffer }, makeSignature()),
      ).toThrow(UnauthorizedException);
      await flush();
      expect(target.handleWebhookValue).not.toHaveBeenCalled();
    });

    it('rejects every POST while META_APP_SECRET is unset', () => {
      delete process.env.META_APP_SECRET;
      const body = notification('111');
      const { raw } = signed(body, '');
      const signature = `sha256=${createHmac('sha256', '').update(raw).digest('hex')}`;
      expect(() =>
        controller.receive({ body, rawBody: raw } as unknown as Request & { rawBody?: Buffer }, signature),
      ).toThrow(UnauthorizedException);
    });
  });
});
