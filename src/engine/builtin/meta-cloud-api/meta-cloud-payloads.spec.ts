import { BadRequestException } from '@nestjs/common';
import {
  buildContactPayload,
  buildLocationPayload,
  buildMediaPayload,
  buildReactionPayload,
  buildReadPayload,
  buildTemplatePayload,
  buildTextPayload,
  isHttpUrl,
  toRecipient,
} from './meta-cloud-payloads';

const base = { messaging_product: 'whatsapp', recipient_type: 'individual', to: '+4915123456789' };

describe('toRecipient', () => {
  it.each([
    ['4915123456789@c.us', { to: '+4915123456789' }],
    ['4915123456789@s.whatsapp.net', { to: '+4915123456789' }],
    ['4915123456789', { to: '+4915123456789' }],
    ['+4915123456789', { to: '+4915123456789' }],
    ['US.13491208655302741918@bsuid', { recipient: 'US.13491208655302741918' }],
  ])('addresses %s', (chatId, expected) => {
    expect(toRecipient(chatId)).toEqual(expected);
  });

  it.each(['120363000000000000@g.us', '123@newsletter', 'status@broadcast', '99887766@lid', 'not-a-chat'])(
    'refuses %s: the Cloud API sends to individual phone numbers only',
    chatId => {
      expect(() => toRecipient(chatId)).toThrow(BadRequestException);
    },
  );
});

describe('payload builders', () => {
  it('builds a text message, with a link preview only when asked', () => {
    expect(buildTextPayload('4915123456789@c.us', 'hi')).toEqual({
      ...base,
      type: 'text',
      text: { body: 'hi', preview_url: false },
    });
    expect(buildTextPayload('4915123456789@c.us', 'https://x.y', { previewUrl: true }).text).toEqual({
      body: 'https://x.y',
      preview_url: true,
    });
  });

  it('builds a reply through context.message_id', () => {
    expect(buildTextPayload('4915123456789@c.us', 'yes', { replyTo: 'wamid.A' })).toEqual({
      ...base,
      context: { message_id: 'wamid.A' },
      type: 'text',
      text: { body: 'yes', preview_url: false },
    });
  });

  it('builds media by link and by uploaded id, keeping caption and filename where Meta takes them', () => {
    expect(buildMediaPayload('4915123456789@c.us', 'image', { link: 'https://e.x/a.jpg' }, { caption: 'c' })).toEqual({
      ...base,
      type: 'image',
      image: { link: 'https://e.x/a.jpg', caption: 'c' },
    });
    expect(
      buildMediaPayload('4915123456789@c.us', 'document', { id: '777' }, { caption: 'c', filename: 'f.pdf' }),
    ).toEqual({ ...base, type: 'document', document: { id: '777', caption: 'c', filename: 'f.pdf' } });
    expect(
      buildMediaPayload('4915123456789@c.us', 'audio', { id: '1' }, { caption: 'dropped', filename: 'dropped' }).audio,
    ).toEqual({ id: '1' });
    expect(buildMediaPayload('4915123456789@c.us', 'sticker', { id: '2' }, { caption: 'dropped' }).sticker).toEqual({
      id: '2',
    });
  });

  it('builds a location', () => {
    expect(
      buildLocationPayload('4915123456789@c.us', {
        latitude: 52.5,
        longitude: 13.4,
        name: 'Office',
        address: 'Berlin',
      }),
    ).toEqual({
      ...base,
      type: 'location',
      location: { latitude: 52.5, longitude: 13.4, name: 'Office', address: 'Berlin' },
    });
  });

  it('builds a contact card from a name and a number in any form', () => {
    expect(buildContactPayload('4915123456789@c.us', { name: 'Ada', number: '+49 151 000@c.us' })).toEqual({
      ...base,
      type: 'contacts',
      contacts: [
        {
          name: { formatted_name: 'Ada', first_name: 'Ada' },
          phones: [{ phone: '+49151000', wa_id: '49151000', type: 'CELL' }],
        },
      ],
    });
    expect(() => buildContactPayload('4915123456789@c.us', { name: 'Ada', number: 'none' })).toThrow(
      BadRequestException,
    );
  });

  it('builds a reaction, and its removal with an empty emoji', () => {
    expect(buildReactionPayload('4915123456789@c.us', 'wamid.A', '👍')).toEqual({
      ...base,
      type: 'reaction',
      reaction: { message_id: 'wamid.A', emoji: '👍' },
    });
    expect(buildReactionPayload('4915123456789@c.us', 'wamid.A', '').reaction).toEqual({
      message_id: 'wamid.A',
      emoji: '',
    });
  });

  it('builds mark-as-read', () => {
    expect(buildReadPayload('wamid.A')).toEqual({
      messaging_product: 'whatsapp',
      status: 'read',
      message_id: 'wamid.A',
    });
  });

  it('builds a template, leaving components out when there are none', () => {
    const components = [{ type: 'body', parameters: [{ type: 'text', text: 'Ada' }] }];
    expect(buildTemplatePayload('4915123456789@c.us', { name: 'order_update', language: 'de', components })).toEqual({
      ...base,
      type: 'template',
      template: { name: 'order_update', language: { code: 'de' }, components },
    });
    expect(buildTemplatePayload('4915123456789@c.us', { name: 'hello_world', language: 'en_US' }).template).toEqual({
      name: 'hello_world',
      language: { code: 'en_US' },
    });
  });

  it('tells a URL from base64 data', () => {
    expect(isHttpUrl('https://e.x/a.jpg')).toBe(true);
    expect(isHttpUrl('http://e.x/a.jpg')).toBe(true);
    expect(isHttpUrl('iVBORw0KGgo=')).toBe(false);
    expect(isHttpUrl(Buffer.from('x'))).toBe(false);
  });
});
