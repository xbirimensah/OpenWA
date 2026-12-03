/**
 * Maps WhatsApp Cloud API webhook notifications onto the engine-neutral inbound shapes. Pure: the adapter
 * does the media download and the emitting.
 *
 * Payload reference: developers.facebook.com/documentation/business-messaging/whatsapp/webhooks (the
 * `messages` field). Every field is treated as optional and checked, since the body is external input even
 * after its signature verified.
 */
import type {
  DeliveryStatus,
  IncomingMessage,
  MessageType,
  ReactionEvent,
} from '../../interfaces/whatsapp-engine.interface';
import { buildVCard } from '../../adapters/vcard';
import { META_BSUID_DOMAIN } from './meta-cloud-payloads';

export interface MetaMediaObject {
  id?: string;
  mime_type?: string;
  sha256?: string;
  caption?: string;
  filename?: string;
  voice?: boolean;
  animated?: boolean;
  url?: string;
}

export interface MetaSharedContact {
  name?: { formatted_name?: string; first_name?: string; last_name?: string };
  phones?: Array<{ phone?: string; wa_id?: string; type?: string }>;
}

export interface MetaInboundMessage {
  from?: string;
  from_user_id?: string;
  id?: string;
  timestamp?: string;
  type?: string;
  context?: { from?: string; id?: string; forwarded?: boolean; frequently_forwarded?: boolean };
  text?: { body?: string };
  image?: MetaMediaObject;
  video?: MetaMediaObject;
  audio?: MetaMediaObject;
  document?: MetaMediaObject;
  sticker?: MetaMediaObject;
  location?: { latitude?: number; longitude?: number; name?: string; address?: string; url?: string };
  contacts?: MetaSharedContact[];
  interactive?: {
    type?: string;
    button_reply?: { id?: string; title?: string };
    list_reply?: { id?: string; title?: string; description?: string };
  };
  button?: { payload?: string; text?: string };
  reaction?: { message_id?: string; emoji?: string };
}

export interface MetaStatus {
  id?: string;
  status?: string;
  timestamp?: string;
  recipient_id?: string;
  recipient_user_id?: string;
  errors?: Array<{ code?: number; title?: string; message?: string; error_data?: { details?: string } }>;
}

export interface MetaWebhookValue {
  messaging_product?: string;
  metadata?: { display_phone_number?: string; phone_number_id?: string };
  contacts?: Array<{ profile?: { name?: string; username?: string }; wa_id?: string; user_id?: string }>;
  messages?: MetaInboundMessage[];
  statuses?: MetaStatus[];
}

export interface WebhookChange {
  phoneNumberId: string;
  value: MetaWebhookValue;
}

export type MappedInbound =
  | {
      kind: 'message';
      message: IncomingMessage;
      /** Media to fetch with `GET /{media-id}` before emitting. */
      media?: { id: string; mimetype: string; filename?: string };
    }
  | { kind: 'reaction'; event: ReactionEvent }
  | { kind: 'skip'; reason: string };

export interface MappedStatus {
  messageId: string;
  status: DeliveryStatus;
  chatId?: string;
  /** Meta's reason for a failed status, e.g. `131047: Re-engagement message`. */
  failure?: string;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * The `messages`-field changes of a webhook body, each with the phone number id that routes it. Anything
 * else (another object type, another field, a change without a phone number id) is left out.
 */
export function parseWebhookChanges(body: unknown): WebhookChange[] {
  if (!isObject(body) || body.object !== 'whatsapp_business_account' || !Array.isArray(body.entry)) return [];
  const changes: WebhookChange[] = [];
  for (const entry of body.entry) {
    if (!isObject(entry) || !Array.isArray(entry.changes)) continue;
    for (const change of entry.changes) {
      if (!isObject(change) || change.field !== 'messages' || !isObject(change.value)) continue;
      const value = change.value as MetaWebhookValue;
      const phoneNumberId = value.metadata?.phone_number_id;
      if (typeof phoneNumberId === 'string' && phoneNumberId !== '') changes.push({ phoneNumberId, value });
    }
  }
  return changes;
}

/** The neutral chat id of a Cloud API user: its phone number when Meta gives one, else its business-scoped id. */
export function metaUserChatId(waId?: string, userId?: string): string | undefined {
  const digits = typeof waId === 'string' ? waId.replace(/\D/g, '') : '';
  if (digits) return `${digits}@c.us`;
  if (typeof userId === 'string' && userId.trim() !== '') return `${userId.trim()}@${META_BSUID_DOMAIN}`;
  return undefined;
}

/** The business number's own chat id, from `metadata.display_phone_number`. */
export function ownChatId(value: MetaWebhookValue): string {
  const digits = (value.metadata?.display_phone_number ?? '').replace(/\D/g, '');
  return digits ? `${digits}@c.us` : '';
}

function senderName(value: MetaWebhookValue, msg: MetaInboundMessage): string | undefined {
  const contacts = value.contacts ?? [];
  const match =
    contacts.find(c => (msg.from && c.wa_id === msg.from) || (msg.from_user_id && c.user_id === msg.from_user_id)) ??
    (contacts.length === 1 ? contacts[0] : undefined);
  const name = match?.profile?.name;
  return typeof name === 'string' && name !== '' ? name : undefined;
}

function contactsToVCards(contacts: MetaSharedContact[] | undefined): string {
  return (contacts ?? [])
    .map(contact => {
      const name = contact.name?.formatted_name || contact.name?.first_name || '';
      const phone = contact.phones?.find(p => p.wa_id || p.phone);
      const number = (phone?.wa_id || phone?.phone || '').replace(/\D/g, '');
      return number ? buildVCard({ name, number }) : '';
    })
    .filter(card => card !== '')
    .join('\n');
}

const MEDIA_TYPES = new Set(['image', 'video', 'audio', 'document', 'sticker']);

interface TypedContent {
  type: MessageType;
  body: string;
  button?: { id: string; text?: string };
  location?: IncomingMessage['location'];
  media?: MetaMediaObject;
}

function readContent(msg: MetaInboundMessage): TypedContent {
  const type = msg.type ?? 'unknown';
  if (type === 'text') return { type: 'text', body: msg.text?.body ?? '' };
  if (MEDIA_TYPES.has(type)) {
    const media = msg[type as 'image'];
    const neutral: MessageType = type === 'audio' && media?.voice === true ? 'voice' : (type as MessageType);
    return { type: neutral, body: media?.caption ?? '', media };
  }
  if (type === 'location' && msg.location) {
    const { latitude, longitude, name, address, url } = msg.location;
    if (typeof latitude === 'number' && typeof longitude === 'number') {
      return {
        type: 'location',
        body: name ?? address ?? '',
        location: { latitude, longitude, description: name, address, url },
      };
    }
  }
  if (type === 'contacts') return { type: 'contact', body: contactsToVCards(msg.contacts) };
  if (type === 'interactive') {
    const reply = msg.interactive?.button_reply ?? msg.interactive?.list_reply;
    if (reply?.id) return { type: 'text', body: reply.title ?? '', button: { id: reply.id, text: reply.title } };
  }
  if (type === 'button' && msg.button) {
    const id = msg.button.payload || msg.button.text;
    if (id) return { type: 'text', body: msg.button.text ?? '', button: { id, text: msg.button.text } };
  }
  return { type: 'unknown', body: '' };
}

/** One inbound webhook message, mapped. `nowSeconds` is the fallback timestamp when Meta's is unreadable. */
export function mapInboundMessage(
  msg: MetaInboundMessage,
  value: MetaWebhookValue,
  nowSeconds = Math.floor(Date.now() / 1000),
): MappedInbound {
  if (msg === null || typeof msg !== 'object' || typeof msg.id !== 'string' || msg.id === '') {
    return { kind: 'skip', reason: 'no message id' };
  }
  const chatId = metaUserChatId(msg.from, msg.from_user_id);
  if (!chatId) return { kind: 'skip', reason: 'no sender' };

  if (msg.type === 'reaction') {
    const target = msg.reaction?.message_id;
    if (!target) return { kind: 'skip', reason: 'reaction without a target' };
    // Meta omits the emoji when the user removed their reaction; the neutral event carries '' for that.
    return {
      kind: 'reaction',
      event: { messageId: target, chatId, reaction: msg.reaction?.emoji ?? '', senderId: chatId },
    };
  }

  const content = readContent(msg);
  const parsedTs = Number(msg.timestamp);
  const name = senderName(value, msg);
  const context = msg.context;
  const message: IncomingMessage = {
    id: msg.id,
    from: chatId,
    to: ownChatId(value),
    chatId,
    body: content.body,
    type: content.type,
    timestamp: Number.isFinite(parsedTs) && parsedTs > 0 ? Math.floor(parsedTs) : nowSeconds,
    fromMe: false,
    isGroup: false,
    kind: 'individual',
    ...(name ? { contact: { id: chatId, name, pushName: name } } : {}),
    ...(context?.forwarded || context?.frequently_forwarded ? { isForwarded: true } : {}),
    ...(context?.id && !context.forwarded && !context.frequently_forwarded
      ? { quotedMessage: { id: context.id, body: '' } }
      : {}),
    ...(content.button ? { button: content.button } : {}),
    ...(content.location ? { location: content.location } : {}),
  };
  const mediaId = content.media?.id;
  if (mediaId) {
    return {
      kind: 'message',
      message,
      media: {
        id: mediaId,
        mimetype: content.media?.mime_type ?? 'application/octet-stream',
        ...(content.media?.filename ? { filename: content.media.filename } : {}),
      },
    };
  }
  return { kind: 'message', message };
}

const STATUS_MAP: Readonly<Record<string, DeliveryStatus>> = {
  sent: 'sent',
  delivered: 'delivered',
  read: 'read',
  // A played voice note was listened to, which is the furthest a neutral ack goes.
  played: 'read',
  failed: 'failed',
};

/** A status notification as a neutral delivery ack, or undefined for a status this engine does not report. */
export function mapStatus(status: MetaStatus): MappedStatus | undefined {
  if (
    status === null ||
    typeof status !== 'object' ||
    typeof status.id !== 'string' ||
    typeof status.status !== 'string'
  ) {
    return undefined;
  }
  const neutral = STATUS_MAP[status.status];
  if (!neutral) return undefined;
  const chatId = metaUserChatId(status.recipient_id, status.recipient_user_id);
  const firstError = Array.isArray(status.errors) ? status.errors[0] : undefined;
  return {
    messageId: status.id,
    status: neutral,
    ...(chatId ? { chatId } : {}),
    ...(neutral === 'failed' && firstError
      ? { failure: `${firstError.code ?? 'unknown'}: ${firstError.title ?? firstError.message ?? 'failed'}` }
      : {}),
  };
}
