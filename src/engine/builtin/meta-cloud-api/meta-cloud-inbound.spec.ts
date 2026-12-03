import {
  mapInboundMessage,
  mapStatus,
  MetaInboundMessage,
  MetaWebhookValue,
  parseWebhookChanges,
} from './meta-cloud-inbound';

const value = (messages: MetaInboundMessage[] = []): MetaWebhookValue => ({
  messaging_product: 'whatsapp',
  metadata: { display_phone_number: '+1 555-078-3881', phone_number_id: '106540352242922' },
  contacts: [{ profile: { name: 'Kerry Fisher' }, wa_id: '16315551181' }],
  messages,
});

const msg = (fields: Partial<MetaInboundMessage>): MetaInboundMessage => ({
  from: '16315551181',
  id: 'wamid.ID',
  timestamp: '1700000000',
  ...fields,
});

const mapped = (fields: Partial<MetaInboundMessage>) => mapInboundMessage(msg(fields), value(), 42);

describe('parseWebhookChanges', () => {
  it('returns each messages change with the phone number id that routes it', () => {
    const body = {
      object: 'whatsapp_business_account',
      entry: [
        {
          id: 'WABA',
          changes: [
            { field: 'messages', value: value() },
            { field: 'account_update', value: { metadata: { phone_number_id: '1' } } },
            { field: 'messages', value: { metadata: {} } },
          ],
        },
        { id: 'WABA2', changes: [{ field: 'messages', value: { metadata: { phone_number_id: '999' } } }] },
      ],
    };
    expect(parseWebhookChanges(body).map(c => c.phoneNumberId)).toEqual(['106540352242922', '999']);
  });

  it.each([null, 'x', { object: 'page', entry: [] }, { object: 'whatsapp_business_account' }])(
    'reads nothing from %p',
    body => {
      expect(parseWebhookChanges(body)).toEqual([]);
    },
  );
});

describe('mapInboundMessage', () => {
  it('maps a text message with its sender, own number and profile name', () => {
    expect(mapped({ type: 'text', text: { body: 'hello' } })).toEqual({
      kind: 'message',
      message: {
        id: 'wamid.ID',
        from: '16315551181@c.us',
        to: '15550783881@c.us',
        chatId: '16315551181@c.us',
        body: 'hello',
        type: 'text',
        timestamp: 1700000000,
        fromMe: false,
        isGroup: false,
        kind: 'individual',
        contact: { id: '16315551181@c.us', name: 'Kerry Fisher', pushName: 'Kerry Fisher' },
      },
    });
  });

  it.each([
    ['image', { id: 'M1', mime_type: 'image/jpeg', caption: 'look' }, 'image', 'look'],
    ['video', { id: 'M2', mime_type: 'video/mp4' }, 'video', ''],
    ['audio', { id: 'M3', mime_type: 'audio/ogg', voice: true }, 'voice', ''],
    ['audio', { id: 'M4', mime_type: 'audio/mpeg', voice: false }, 'audio', ''],
    ['sticker', { id: 'M5', mime_type: 'image/webp' }, 'sticker', ''],
    ['document', { id: 'M6', mime_type: 'application/pdf', filename: 'a.pdf', caption: 'doc' }, 'document', 'doc'],
  ])('maps %s media and hands its id on for download', (type, media, neutral, body) => {
    const result = mapped({ type, [type]: media });
    expect(result.kind).toBe('message');
    if (result.kind !== 'message') return;
    expect(result.message.type).toBe(neutral);
    expect(result.message.body).toBe(body);
    expect(result.media).toEqual({
      id: media.id,
      mimetype: media.mime_type,
      ...('filename' in media ? { filename: media.filename } : {}),
    });
  });

  it('maps a location', () => {
    const result = mapped({
      type: 'location',
      location: { latitude: 52.52, longitude: 13.4, name: 'Office', address: 'Berlin', url: 'https://x.y' },
    });
    expect(result.kind === 'message' && result.message).toMatchObject({
      type: 'location',
      body: 'Office',
      location: { latitude: 52.52, longitude: 13.4, description: 'Office', address: 'Berlin', url: 'https://x.y' },
    });
  });

  it('maps shared contacts to vCards', () => {
    const result = mapped({
      type: 'contacts',
      contacts: [{ name: { formatted_name: 'Ada L' }, phones: [{ phone: '+49 151 1', wa_id: '491511' }] }],
    });
    expect(result.kind === 'message' && result.message.type).toBe('contact');
    expect(result.kind === 'message' && result.message.body).toContain('BEGIN:VCARD');
    expect(result.kind === 'message' && result.message.body).toContain('491511');
  });

  it('maps an interactive button reply and a list reply to the tapped id and title', () => {
    const button = mapped({
      type: 'interactive',
      interactive: { type: 'button_reply', button_reply: { id: 'yes', title: 'Yes' } },
    });
    expect(button.kind === 'message' && button.message).toMatchObject({
      type: 'text',
      body: 'Yes',
      button: { id: 'yes', text: 'Yes' },
    });
    const list = mapped({
      type: 'interactive',
      interactive: { type: 'list_reply', list_reply: { id: 'row-2', title: 'Two', description: 'd' } },
    });
    expect(list.kind === 'message' && list.message).toMatchObject({
      body: 'Two',
      button: { id: 'row-2', text: 'Two' },
    });
  });

  it('maps a template quick-reply button with its payload and the template it answers', () => {
    const result = mapped({ type: 'button', button: { payload: 'STOP', text: 'Stop' }, context: { id: 'wamid.T' } });
    expect(result.kind === 'message' && result.message).toMatchObject({
      body: 'Stop',
      button: { id: 'STOP', text: 'Stop' },
      quotedMessage: { id: 'wamid.T', body: '' },
    });
  });

  it('maps a reaction, and a removed reaction with an empty emoji', () => {
    expect(mapped({ type: 'reaction', reaction: { message_id: 'wamid.OUT', emoji: '❤️' } })).toEqual({
      kind: 'reaction',
      event: { messageId: 'wamid.OUT', chatId: '16315551181@c.us', reaction: '❤️', senderId: '16315551181@c.us' },
    });
    expect(mapped({ type: 'reaction', reaction: { message_id: 'wamid.OUT' } })).toMatchObject({
      event: { reaction: '' },
    });
  });

  it('marks a forwarded message without inventing a quote', () => {
    const result = mapped({ type: 'text', text: { body: 'fw' }, context: { forwarded: true } });
    expect(result.kind === 'message' && result.message.isForwarded).toBe(true);
    expect(result.kind === 'message' && result.message.quotedMessage).toBeUndefined();
  });

  it('maps an unsupported type to unknown', () => {
    expect(mapped({ type: 'unsupported' })).toMatchObject({ kind: 'message', message: { type: 'unknown', body: '' } });
  });

  it('addresses a username-only sender by its business-scoped id', () => {
    const result = mapInboundMessage(
      { from_user_id: 'US.1349', id: 'wamid.U', type: 'text', text: { body: 'hi' } },
      value(),
      42,
    );
    expect(result.kind === 'message' && result.message.chatId).toBe('US.1349@bsuid');
  });

  it('falls back to now for an unreadable timestamp, and skips a message without id or sender', () => {
    expect(mapInboundMessage(msg({ type: 'text', timestamp: 'x' }), value(), 42)).toMatchObject({
      message: { timestamp: 42 },
    });
    expect(mapInboundMessage(msg({ id: undefined }), value()).kind).toBe('skip');
    expect(mapInboundMessage({ id: 'x', type: 'text' }, value()).kind).toBe('skip');
  });
});

describe('mapStatus', () => {
  it.each([
    ['sent', 'sent'],
    ['delivered', 'delivered'],
    ['read', 'read'],
    ['played', 'read'],
  ])('maps %s to the %s ack', (status, neutral) => {
    expect(mapStatus({ id: 'wamid.OUT', status, recipient_id: '16315551181' })).toEqual({
      messageId: 'wamid.OUT',
      status: neutral,
      chatId: '16315551181@c.us',
    });
  });

  it("maps failed with Meta's reason", () => {
    expect(
      mapStatus({
        id: 'wamid.OUT',
        status: 'failed',
        recipient_id: '1631',
        errors: [{ code: 131047, title: 'Re-engagement message' }],
      }),
    ).toEqual({
      messageId: 'wamid.OUT',
      status: 'failed',
      chatId: '1631@c.us',
      failure: '131047: Re-engagement message',
    });
  });

  it('ignores a status it does not report', () => {
    expect(mapStatus({ id: 'wamid.OUT', status: 'deleted' })).toBeUndefined();
    expect(mapStatus({ status: 'read' })).toBeUndefined();
  });
});
