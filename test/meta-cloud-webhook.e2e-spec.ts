// Set BEFORE AppModule is evaluated: the meta-cloud module is mounted at module load, on ENGINE_TYPE.
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const metaCloudDir = mkdtempSync(join(tmpdir(), 'openwa-e2e-meta-cloud-'));
process.env.ENGINE_TYPE = 'meta-cloud-api';
process.env.META_APP_SECRET = 'e2e-app-secret';
process.env.META_WEBHOOK_VERIFY_TOKEN = 'e2e-verify-token';
process.env.META_CLOUD_CONFIG_FILE = join(metaCloudDir, 'numbers.json');

import { createHmac } from 'crypto';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { applyGlobalValidation } from '../src/config/app-validation';
import { configureApp } from '../src/configure-app';
import { metaCloudNumberRegistry } from '../src/engine/builtin/meta-cloud-api/meta-cloud-registry';

describe('WhatsApp Cloud API webhook (e2e)', () => {
  let app: INestApplication<App>;
  const notification = {
    object: 'whatsapp_business_account',
    entry: [
      {
        id: 'WABA',
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: { display_phone_number: '15550783881', phone_number_id: '106540352242922' },
              messages: [{ from: '491511', id: 'wamid.E2E', type: 'text', text: { body: 'hi' } }],
            },
          },
        ],
      },
    ],
  };
  const raw = JSON.stringify(notification);
  const signature = `sha256=${createHmac('sha256', 'e2e-app-secret').update(raw).digest('hex')}`;

  beforeAll(async () => {
    const moduleFixture = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleFixture.createNestApplication({ bodyParser: false });
    configureApp(app);
    applyGlobalValidation(app);
    await app.init();
  });

  afterAll(async () => {
    metaCloudNumberRegistry.clear();
    await app.close();
    rmSync(metaCloudDir, { recursive: true, force: true });
  });

  it('answers the subscription handshake without an API key', async () => {
    await request(app.getHttpServer())
      .get('/api/meta-cloud/webhook')
      .query({ 'hub.mode': 'subscribe', 'hub.verify_token': 'e2e-verify-token', 'hub.challenge': '1158201444' })
      .expect(200)
      .expect('1158201444');
    await request(app.getHttpServer())
      .get('/api/meta-cloud/webhook')
      .query({ 'hub.mode': 'subscribe', 'hub.verify_token': 'wrong', 'hub.challenge': '1' })
      .expect(403);
  });

  it('accepts a signed notification without an API key, verifying the raw bytes', async () => {
    const target = { handleWebhookValue: jest.fn().mockResolvedValue(undefined) };
    metaCloudNumberRegistry.register('106540352242922', target);
    await request(app.getHttpServer())
      .post('/api/meta-cloud/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', signature)
      .send(raw)
      .expect(200);
    await new Promise(resolve => setImmediate(resolve));
    expect(target.handleWebhookValue).toHaveBeenCalledTimes(1);
    metaCloudNumberRegistry.unregister('106540352242922', target);
  });

  it('refuses an unsigned or wrongly signed notification', async () => {
    await request(app.getHttpServer())
      .post('/api/meta-cloud/webhook')
      .set('Content-Type', 'application/json')
      .send(raw)
      .expect(401);
    await request(app.getHttpServer())
      .post('/api/meta-cloud/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', signature)
      .send(JSON.stringify(notification, null, 2))
      .expect(401);
  });

  it('still requires an API key everywhere else, the template routes included', async () => {
    await request(app.getHttpServer()).get('/api/sessions').expect(401);
    await request(app.getHttpServer()).get('/api/sessions/s1/meta-templates').expect(401);
    await request(app.getHttpServer())
      .post('/api/sessions/s1/meta-templates/send')
      .send({ chatId: '491511@c.us', name: 'hello_world', language: 'en_US' })
      .expect(401);
  });
});
