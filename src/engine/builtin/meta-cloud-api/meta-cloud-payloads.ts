/**
 * Builders for the JSON bodies of `POST /{phone-number-id}/messages`. Pure: no I/O, so each shape is
 * pinned by its own spec.
 */
import { BadRequestException } from '@nestjs/common';
import { parseWaId } from '../../identity/wa-id';

/** Chat ids for a sender WhatsApp shows only by username (no phone number) carry this domain. */
export const META_BSUID_DOMAIN = 'bsuid';

export type MetaMediaKind = 'image' | 'video' | 'audio' | 'document' | 'sticker';
export type MetaMediaRef = { link: string } | { id: string };

export interface MetaTemplateInput {
  name: string;
  /** Language (and locale) code of the approved template, e.g. `en_US` or `de`. */
  language: string;
  /** Header, body and button parameter components, passed to Meta as given. */
  components?: unknown[];
}

type Recipient = { to: string } | { recipient: string };

/**
 * The addressee of a chat id: `+<digits>` for a phone chat (`<digits>@c.us`, `<digits>@s.whatsapp.net`,
 * bare digits or `+digits`), the business-scoped user id for a username-only chat. Groups, channels and
 * every other kind are refused: the Cloud API sends to individual users only.
 */
export function toRecipient(chatId: string): Recipient {
  const trimmed = chatId.trim();
  if (/^\+?\d{5,20}$/.test(trimmed)) return { to: `+${trimmed.replace(/^\+/, '')}` };
  const at = trimmed.lastIndexOf('@');
  if (at > 0 && trimmed.slice(at + 1).toLowerCase() === META_BSUID_DOMAIN) {
    return { recipient: trimmed.slice(0, at) };
  }
  const parsed = parseWaId(trimmed);
  if (parsed.kind === 'user' && /^\d{5,20}$/.test(parsed.userPart)) return { to: `+${parsed.userPart}` };
  throw new BadRequestException(
    `The WhatsApp Cloud API engine sends to individual phone numbers only; ${JSON.stringify(chatId)} is not one`,
  );
}

function envelope(chatId: string, type: string, replyTo?: string): Record<string, unknown> {
  return {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    ...toRecipient(chatId),
    ...(replyTo ? { context: { message_id: replyTo } } : {}),
    type,
  };
}

export function buildTextPayload(
  chatId: string,
  text: string,
  options: { previewUrl?: boolean; replyTo?: string } = {},
): Record<string, unknown> {
  return {
    ...envelope(chatId, 'text', options.replyTo),
    text: { body: text, preview_url: options.previewUrl === true },
  };
}

export function buildMediaPayload(
  chatId: string,
  kind: MetaMediaKind,
  ref: MetaMediaRef,
  options: { caption?: string; filename?: string; replyTo?: string } = {},
): Record<string, unknown> {
  const media: Record<string, unknown> = { ...ref };
  // Meta takes a caption on image, video and document only, and a filename on document only.
  if (options.caption && (kind === 'image' || kind === 'video' || kind === 'document')) media.caption = options.caption;
  if (options.filename && kind === 'document') media.filename = options.filename;
  return { ...envelope(chatId, kind, options.replyTo), [kind]: media };
}

export function buildLocationPayload(
  chatId: string,
  location: { latitude: number; longitude: number; name?: string; address?: string },
  replyTo?: string,
): Record<string, unknown> {
  const body: Record<string, unknown> = { latitude: location.latitude, longitude: location.longitude };
  if (location.name) body.name = location.name;
  if (location.address) body.address = location.address;
  return { ...envelope(chatId, 'location', replyTo), location: body };
}

export function buildContactPayload(
  chatId: string,
  contact: { name: string; number: string },
  replyTo?: string,
): Record<string, unknown> {
  const digits = contact.number.split('@')[0].replace(/\D/g, '');
  if (!digits) throw new BadRequestException('The contact card needs a phone number');
  return {
    ...envelope(chatId, 'contacts', replyTo),
    contacts: [
      {
        name: { formatted_name: contact.name, first_name: contact.name },
        phones: [{ phone: `+${digits}`, wa_id: digits, type: 'CELL' }],
      },
    ],
  };
}

/** A reaction; an empty emoji removes the reaction. */
export function buildReactionPayload(chatId: string, messageId: string, emoji: string): Record<string, unknown> {
  return { ...envelope(chatId, 'reaction'), reaction: { message_id: messageId, emoji } };
}

/** Marks an inbound message (and the ones before it in that chat) as read. */
export function buildReadPayload(messageId: string): Record<string, unknown> {
  return { messaging_product: 'whatsapp', status: 'read', message_id: messageId };
}

export function buildTemplatePayload(chatId: string, template: MetaTemplateInput): Record<string, unknown> {
  return {
    ...envelope(chatId, 'template'),
    template: {
      name: template.name,
      language: { code: template.language },
      ...(template.components && template.components.length > 0 ? { components: template.components } : {}),
    },
  };
}

export function isHttpUrl(data: unknown): data is string {
  return typeof data === 'string' && /^https?:\/\//i.test(data.trim());
}
