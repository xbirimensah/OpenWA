import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { HttpException } from '@nestjs/common';
import { EngineNotSupportedError } from '../../common/errors/engine-not-supported.error';
import { EngineEventCallbacks, EngineStatus } from '../interfaces/whatsapp-engine.interface';
import { MetaCloudApiAdapter } from './meta-cloud-api.adapter';
import { MetaCloudNumberRegistry } from '../builtin/meta-cloud-api/meta-cloud-registry';
import type { MetaWebhookValue } from '../builtin/meta-cloud-api/meta-cloud-inbound';

const PNID = '106540352242922';
const TOKEN = 'EAAG-test-token';

type Call = { url: string; init?: RequestInit };
type Route = (call: Call) => Response | undefined;

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const graphOk: Route = ({ url, init }) => {
  if (url.includes(`/${PNID}?`) && (init?.method ?? 'GET') === 'GET') {
    return json({ id: PNID, display_phone_number: '+1 555-078-3881', verified_name: 'Acme', quality_rating: 'GREEN' });
  }
  if (url.endsWith(`/${PNID}/messages`)) {
    const body = JSON.parse(init?.body as string) as { status?: string };
    if (body.status === 'read') return json({ success: true });
    return json({
      messaging_product: 'whatsapp',
      contacts: [{ input: '+491511', wa_id: '491511' }],
      messages: [{ id: 'wamid.OUT' }],
    });
  }
  if (url.endsWith(`/${PNID}/media`)) return json({ id: 'MEDIA-UP' });
  return undefined;
};

describe('MetaCloudApiAdapter', () => {
  let dir: string;
  let configFile: string;
  let registry: MetaCloudNumberRegistry;
  let calls: Call[];
  let routes: Route[];
  let callbacks: jest.Mocked<
    Required<
      Pick<EngineEventCallbacks, 'onReady' | 'onStateChanged' | 'onMessage' | 'onMessageAck' | 'onMessageReaction'>
    >
  >;

  const fetchImpl = (url: string, init?: RequestInit): Promise<Response> => {
    calls.push({ url, init });
    for (const route of routes) {
      const res = route({ url, init });
      if (res) return Promise.resolve(res);
    }
    return Promise.resolve(json({ error: { code: 100, message: `unrouted ${url}` } }, 400));
  };

  const makeAdapter = (sessionName = 'sales'): MetaCloudApiAdapter =>
    new MetaCloudApiAdapter({
      sessionId: 'uuid-1',
      sessionName,
      settings: { graphVersion: 'v27.0', configFile },
      fetchImpl,
      registry,
      env: {},
    });

  const started = async (): Promise<MetaCloudApiAdapter> => {
    const adapter = makeAdapter();
    await adapter.initialize(callbacks);
    return adapter;
  };

  const lastBody = (suffix: string): Record<string, unknown> => {
    const call = [...calls].reverse().find(c => c.url.endsWith(suffix));
    return JSON.parse(call?.init?.body as string) as Record<string, unknown>;
  };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-meta-adapter-'));
    configFile = path.join(dir, 'numbers.json');
    fs.writeFileSync(
      configFile,
      JSON.stringify({ sales: { phoneNumberId: PNID, wabaId: '5551112223', accessToken: TOKEN } }),
    );
    registry = new MetaCloudNumberRegistry();
    calls = [];
    routes = [graphOk];
    callbacks = {
      onReady: jest.fn(),
      onStateChanged: jest.fn(),
      onMessage: jest.fn(),
      onMessageAck: jest.fn(),
      onMessageReaction: jest.fn(),
    };
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    delete process.env.MEDIA_DOWNLOAD_MAX_BYTES;
  });

  describe('lifecycle', () => {
    it('validates the number with the bearer token, then reports ready with its number and verified name', async () => {
      const adapter = await started();
      const validate = calls[0];
      expect(validate.url).toContain(`https://graph.facebook.com/v27.0/${PNID}?fields=`);
      expect(validate.url).toContain('whatsapp_business_manager_messaging_limit');
      expect((validate.init?.headers as Record<string, string>).Authorization).toBe(`Bearer ${TOKEN}`);
      expect(callbacks.onStateChanged.mock.calls.map(c => c[0])).toEqual([
        EngineStatus.INITIALIZING,
        EngineStatus.READY,
      ]);
      expect(callbacks.onReady).toHaveBeenCalledWith('15550783881', 'Acme');
      expect(adapter.getStatus()).toBe(EngineStatus.READY);
      expect(adapter.getQRCode()).toBeNull();
      expect(adapter.getPhoneNumber()).toBe('15550783881');
      expect(registry.get(PNID)).toBe(adapter);
    });

    it('fails with the mapped Graph error and registers nothing when Meta refuses the token', async () => {
      routes = [() => json({ error: { code: 190, message: 'Error validating access token' } }, 401)];
      const adapter = makeAdapter();
      const failure = adapter.initialize(callbacks);
      await expect(failure).rejects.toBeInstanceOf(HttpException);
      await failure.catch((error: HttpException) => {
        expect(error.getStatus()).toBe(502);
        expect(JSON.stringify(error.getResponse())).not.toContain(TOKEN);
      });
      expect(adapter.getStatus()).toBe(EngineStatus.FAILED);
      expect(registry.get(PNID)).toBeUndefined();
    });

    it('answers 400 when the session has no number configured', async () => {
      const adapter = makeAdapter('unknown-session');
      await expect(adapter.initialize(callbacks)).rejects.toMatchObject({ status: 400 });
      expect(calls).toEqual([]);
    });

    it('refuses a second session on the same number', async () => {
      await started();
      fs.writeFileSync(
        configFile,
        JSON.stringify({
          sales: { phoneNumberId: PNID, wabaId: '5551112223', accessToken: TOKEN },
          other: { phoneNumberId: PNID, wabaId: '5551112223', accessToken: TOKEN },
        }),
      );
      const second = makeAdapter('other');
      await expect(second.initialize({})).rejects.toBeDefined();
      expect(second.getStatus()).toBe(EngineStatus.FAILED);
    });

    it('stop and logout only disconnect: the number is released and nothing is sent to Meta', async () => {
      const adapter = await started();
      const before = calls.length;
      await adapter.logout();
      expect(adapter.getStatus()).toBe(EngineStatus.DISCONNECTED);
      expect(registry.get(PNID)).toBeUndefined();
      expect(calls.length).toBe(before);
      await expect(adapter.sendTextMessage('491511@c.us', 'x')).rejects.toMatchObject({ status: 503 });
    });
  });

  describe('outbound', () => {
    it("sends text and returns Meta's message id", async () => {
      const adapter = await started();
      const result = await adapter.sendTextMessage('491511@c.us', 'hello', undefined, { quotedMessageId: 'wamid.IN' });
      expect(result).toMatchObject({ id: 'wamid.OUT', body: 'hello', resolvedChatId: '491511@c.us' });
      expect(lastBody('/messages')).toMatchObject({ to: '+491511', type: 'text', context: { message_id: 'wamid.IN' } });
    });

    it('replies through context.message_id', async () => {
      const adapter = await started();
      await adapter.replyToMessage('491511@c.us', 'wamid.Q', 'sure');
      expect(lastBody('/messages')).toMatchObject({ context: { message_id: 'wamid.Q' }, text: { body: 'sure' } });
    });

    it('says a template is required when Meta answers 131047', async () => {
      const adapter = await started();
      routes = [
        ({ url, init }) =>
          url.endsWith('/messages') && init?.method === 'POST'
            ? json({ error: { code: 131047, message: 'Re-engagement message' } }, 400)
            : undefined,
        graphOk,
      ];
      const failure = (await adapter.sendTextMessage('491511@c.us', 'late').catch((e: unknown) => e)) as HttpException;
      expect(failure.getStatus()).toBe(422);
      expect((failure.getResponse() as { message: string }).message).toMatch(/^Template required/);
    });

    it('sends media by URL as a link, and base64 media through an upload', async () => {
      const adapter = await started();
      await adapter.sendImageMessage('491511@c.us', {
        mimetype: 'image/jpeg',
        data: 'https://e.x/a.jpg',
        caption: 'c',
      });
      expect(lastBody('/messages')).toMatchObject({
        type: 'image',
        image: { link: 'https://e.x/a.jpg', caption: 'c' },
      });

      await adapter.sendDocumentMessage('491511@c.us', {
        mimetype: 'application/pdf',
        data: Buffer.from('%PDF').toString('base64'),
        filename: 'a.pdf',
      });
      const upload = calls.find(c => c.url.endsWith(`/${PNID}/media`));
      expect(upload?.init?.body).toBeInstanceOf(FormData);
      const form = upload?.init?.body as FormData;
      expect(form.get('messaging_product')).toBe('whatsapp');
      expect(form.get('type')).toBe('application/pdf');
      expect(lastBody('/messages')).toMatchObject({
        type: 'document',
        document: { id: 'MEDIA-UP', filename: 'a.pdf' },
      });
    });

    it('sends location, contact, reaction and template payloads', async () => {
      const adapter = await started();
      await adapter.sendLocationMessage('491511@c.us', { latitude: 1, longitude: 2, description: 'HQ' });
      expect(lastBody('/messages')).toMatchObject({
        type: 'location',
        location: { latitude: 1, longitude: 2, name: 'HQ' },
      });
      await adapter.sendContactMessage('491511@c.us', { name: 'Ada', number: '4915000' });
      expect(lastBody('/messages')).toMatchObject({ type: 'contacts' });
      await adapter.reactToMessage('491511@c.us', 'wamid.IN', '👍');
      expect(lastBody('/messages')).toMatchObject({
        type: 'reaction',
        reaction: { message_id: 'wamid.IN', emoji: '👍' },
      });
      const sent = await adapter.sendTemplateMessage('491511@c.us', { name: 'hello_world', language: 'en_US' });
      expect(sent.id).toBe('wamid.OUT');
      expect(lastBody('/messages')).toMatchObject({
        type: 'template',
        template: { name: 'hello_world', language: { code: 'en_US' } },
      });
    });

    it('lists templates without passing on Graph paging URLs', async () => {
      const adapter = await started();
      routes = [
        ({ url }) =>
          url.includes('/5551112223/message_templates')
            ? json({
                data: [
                  {
                    id: '1',
                    name: 'hello_world',
                    status: 'APPROVED',
                    language: 'en_US',
                    category: 'UTILITY',
                    extra: 'x',
                  },
                ],
                paging: { cursors: { after: 'CUR' }, next: 'https://graph.facebook.com/next?access_token=leak' },
              })
            : undefined,
        graphOk,
      ];
      const page = await adapter.listTemplates({ limit: 5 });
      expect(page).toEqual({
        data: [
          {
            id: '1',
            name: 'hello_world',
            status: 'APPROVED',
            language: 'en_US',
            category: 'UTILITY',
            components: undefined,
          },
        ],
        after: 'CUR',
      });
      expect(JSON.stringify(page)).not.toContain('access_token');
      expect(calls[calls.length - 1].url).toContain('limit=5');
    });

    it('answers 501 for what the Cloud API cannot do', async () => {
      const adapter = await started();
      await expect(adapter.getGroups()).rejects.toBeInstanceOf(EngineNotSupportedError);
      await expect(adapter.deleteMessage()).rejects.toMatchObject({ status: 501 });
      await expect(adapter.requestPairingCode('491511')).rejects.toBeInstanceOf(EngineNotSupportedError);
    });
  });

  describe('webhook', () => {
    const inbound = (messages: unknown[], statuses: unknown[] = []): MetaWebhookValue =>
      ({
        messaging_product: 'whatsapp',
        metadata: { display_phone_number: '15550783881', phone_number_id: PNID },
        contacts: [{ profile: { name: 'Kerry' }, wa_id: '491511' }],
        messages,
        statuses,
      }) as MetaWebhookValue;

    it('emits a text message once, even when Meta redelivers it', async () => {
      const adapter = await started();
      const value = inbound([
        { from: '491511', id: 'wamid.IN', timestamp: '1700000000', type: 'text', text: { body: 'hi' } },
      ]);
      await registry.get(PNID)?.handleWebhookValue(value);
      await adapter.handleWebhookValue(value);
      expect(callbacks.onMessage).toHaveBeenCalledTimes(1);
      expect(callbacks.onMessage.mock.calls[0][0]).toMatchObject({ id: 'wamid.IN', chatId: '491511@c.us', body: 'hi' });
    });

    it('maps statuses to acks and reactions to reaction events', async () => {
      const adapter = await started();
      await adapter.handleWebhookValue(
        inbound(
          [{ from: '491511', id: 'wamid.R', type: 'reaction', reaction: { message_id: 'wamid.OUT', emoji: '🔥' } }],
          [
            { id: 'wamid.OUT', status: 'delivered', recipient_id: '491511' },
            {
              id: 'wamid.OUT',
              status: 'failed',
              recipient_id: '491511',
              errors: [{ code: 131047, title: 'Re-engagement message' }],
            },
          ],
        ),
      );
      expect(callbacks.onMessageAck.mock.calls).toEqual([
        ['wamid.OUT', 'delivered', '491511@c.us'],
        ['wamid.OUT', 'failed', '491511@c.us'],
      ]);
      expect(callbacks.onMessageReaction).toHaveBeenCalledWith({
        messageId: 'wamid.OUT',
        chatId: '491511@c.us',
        reaction: '🔥',
        senderId: '491511@c.us',
      });
    });

    it('downloads inbound media with the token, and omits media over the cap', async () => {
      const adapter = await started();
      routes = [
        ({ url }) =>
          url.includes('/MEDIA-SMALL?')
            ? json({ url: 'https://lookaside.fbsbx.com/small', mime_type: 'image/jpeg', file_size: 4 })
            : url.includes('/MEDIA-BIG?')
              ? json({ url: 'https://lookaside.fbsbx.com/big', mime_type: 'video/mp4', file_size: 10_000_000 })
              : url === 'https://lookaside.fbsbx.com/small'
                ? new Response(Buffer.from('JPEG'), { status: 200, headers: { 'content-type': 'image/jpeg' } })
                : undefined,
        graphOk,
      ];
      process.env.MEDIA_DOWNLOAD_MAX_BYTES = '1000';
      await adapter.handleWebhookValue(
        inbound([
          { from: '491511', id: 'wamid.M1', type: 'image', image: { id: 'MEDIA-SMALL', mime_type: 'image/jpeg' } },
          { from: '491511', id: 'wamid.M2', type: 'video', video: { id: 'MEDIA-BIG', mime_type: 'video/mp4' } },
        ]),
      );
      const [small, big] = callbacks.onMessage.mock.calls.map(c => c[0]);
      expect(small.media).toEqual({
        mimetype: 'image/jpeg',
        data: Buffer.from('JPEG').toString('base64'),
        sizeBytes: 4,
      });
      expect(big.media).toEqual({ mimetype: 'video/mp4', omitted: true, sizeBytes: 10_000_000 });
      const download = calls.find(c => c.url === 'https://lookaside.fbsbx.com/small');
      expect((download?.init?.headers as Record<string, string>).Authorization).toBe(`Bearer ${TOKEN}`);
      expect(calls.some(c => c.url === 'https://lookaside.fbsbx.com/big')).toBe(false);
    });

    it('never sends the token to a media URL outside Meta domains', async () => {
      const adapter = await started();
      routes = [
        ({ url }) =>
          url.includes('/MEDIA-X?') ? json({ url: 'https://attacker.example/x', mime_type: 'image/png' }) : undefined,
        graphOk,
      ];
      await adapter.handleWebhookValue(
        inbound([{ from: '491511', id: 'wamid.X', type: 'image', image: { id: 'MEDIA-X', mime_type: 'image/png' } }]),
      );
      expect(callbacks.onMessage.mock.calls[0][0].media).toMatchObject({ omitted: true });
      expect(calls.some(c => c.url.startsWith('https://attacker.example'))).toBe(false);
    });

    it('marks the newest inbound message read when no id is given', async () => {
      const adapter = await started();
      await adapter.handleWebhookValue(
        inbound([{ from: '491511', id: 'wamid.LAST', type: 'text', text: { body: 'x' } }]),
      );
      await expect(adapter.sendSeen('491511@c.us')).resolves.toBe(true);
      expect(lastBody('/messages')).toEqual({
        messaging_product: 'whatsapp',
        status: 'read',
        message_id: 'wamid.LAST',
      });
      await expect(adapter.sendSeen('999999@c.us')).resolves.toBe(false);
    });

    it('ignores notifications while not ready', async () => {
      const adapter = makeAdapter();
      await adapter.handleWebhookValue(
        inbound([{ from: '491511', id: 'wamid.EARLY', type: 'text', text: { body: 'x' } }]),
      );
      expect(callbacks.onMessage).not.toHaveBeenCalled();
    });
  });
});
