/**
 * WhatsApp Cloud API engine (fork feature, ENGINE_TYPE=meta-cloud-api).
 *
 * Drives one Cloud API phone number per session through Meta's Graph API instead of a linked device: no QR,
 * no browser, no socket. Outbound calls go to `POST /{phone-number-id}/messages`; inbound messages and
 * delivery statuses arrive on the public webhook (src/modules/meta-cloud), which routes them here by
 * `metadata.phone_number_id` through the number registry.
 *
 * What the Cloud API cannot do (groups, channels, labels, history, contact lookups, edits, deletes, polls,
 * presence, ...) answers the shared EngineNotSupportedError (HTTP 501). docs/meta-cloud-api.md lists both sets.
 */
import { BadRequestException, HttpException, ServiceUnavailableException } from '@nestjs/common';
import { EngineNotSupportedError } from '../../common/errors/engine-not-supported.error';
import { createLogger } from '../../common/services/logger.service';
import {
  ContactCard,
  EngineEventCallbacks,
  EngineStatus,
  IncomingMessage,
  InboundTicket,
  IWhatsAppEngine,
  LocationInput,
  MediaInput,
  MessageResult,
} from '../interfaces/whatsapp-engine.interface';
import {
  ensureMetaCloudConfigFile,
  graphBaseUrl,
  loadMetaCloudNumber,
  MetaCloudConfigError,
  MetaCloudNumberConfig,
  MetaCloudSettings,
} from '../builtin/meta-cloud-api/meta-cloud-config';
import { FetchLike, MetaGraphClient } from '../builtin/meta-cloud-api/meta-cloud-graph-client';
import {
  mapInboundMessage,
  mapStatus,
  MetaInboundMessage,
  MetaWebhookValue,
} from '../builtin/meta-cloud-api/meta-cloud-inbound';
import {
  buildContactPayload,
  buildLocationPayload,
  buildMediaPayload,
  buildReactionPayload,
  buildReadPayload,
  buildTemplatePayload,
  buildTextPayload,
  isHttpUrl,
  MetaMediaKind,
  MetaTemplateInput,
} from '../builtin/meta-cloud-api/meta-cloud-payloads';
import {
  metaCloudNumberRegistry,
  MetaCloudNumberRegistry,
  MetaCloudWebhookTarget,
} from '../builtin/meta-cloud-api/meta-cloud-registry';
import {
  inboundMediaMaxBytes,
  inboundMediaTimeoutMs,
  isMediaDownloadEnabled,
  runUnderGlobalMediaGate,
  withInboundDownloadTimeout,
} from './inbound-media-cap';

/** Fields read at start to validate the number. `messaging_limit_tier` is deprecated in favour of the last one. */
const PHONE_NUMBER_FIELDS =
  'display_phone_number,verified_name,quality_rating,whatsapp_business_manager_messaging_limit';
const TEMPLATE_FIELDS = 'id,name,status,category,language,components';
/** Inbound message ids remembered to drop Meta's redeliveries (it retries any non-200 for up to 7 days). */
const SEEN_MESSAGE_IDS = 5000;
/** Chats whose newest inbound message id is kept for a mark-as-read call that names none. */
const LAST_INBOUND_CHATS = 5000;
const DEFAULT_TEMPLATE_PAGE = 100;

export interface MetaCloudApiAdapterOptions {
  sessionId: string;
  sessionName?: string;
  settings: MetaCloudSettings;
  fetchImpl?: FetchLike;
  registry?: MetaCloudNumberRegistry;
  env?: NodeJS.ProcessEnv;
}

export interface MetaPhoneNumberInfo {
  id?: string;
  display_phone_number?: string;
  verified_name?: string;
  quality_rating?: string;
  whatsapp_business_manager_messaging_limit?: string;
}

interface MetaSendResponse {
  contacts?: Array<{ input?: string; wa_id?: string; user_id?: string }>;
  messages?: Array<{ id?: string; message_status?: string }>;
}

export interface MetaTemplateSummary {
  id?: string;
  name?: string;
  status?: string;
  category?: string;
  language?: string;
  components?: unknown[];
}

export interface MetaTemplatePage {
  data: MetaTemplateSummary[];
  /** Cursor for the next page, when there is one. Graph's `next` URL is not passed on. */
  after?: string;
}

/** An insertion-ordered set that forgets its oldest entry past `limit`. */
class BoundedSet {
  private readonly items = new Set<string>();
  constructor(private readonly limit: number) {}
  /** Adds `id`; false when it was already present. */
  add(id: string): boolean {
    if (this.items.has(id)) return false;
    this.items.add(id);
    if (this.items.size > this.limit) this.items.delete(this.items.values().next().value as string);
    return true;
  }
}

const nowSeconds = (): number => Math.floor(Date.now() / 1000);

export class MetaCloudApiAdapter implements IWhatsAppEngine, MetaCloudWebhookTarget {
  private readonly logger = createLogger('MetaCloudApiAdapter');
  private readonly registry: MetaCloudNumberRegistry;
  private status: EngineStatus = EngineStatus.DISCONNECTED;
  private callbacks: EngineEventCallbacks = {};
  private number?: MetaCloudNumberConfig;
  private client?: MetaGraphClient;
  private phoneNumber: string | null = null;
  private pushName: string | null = null;
  private numberInfo: MetaPhoneNumberInfo = {};
  private readonly seen = new BoundedSet(SEEN_MESSAGE_IDS);
  private readonly lastInbound = new Map<string, string>();

  constructor(private readonly options: MetaCloudApiAdapterOptions) {
    this.registry = options.registry ?? metaCloudNumberRegistry;
  }

  // ----- Lifecycle -----

  async initialize(callbacks: EngineEventCallbacks): Promise<void> {
    this.callbacks = callbacks;
    this.setStatus(EngineStatus.INITIALIZING);
    try {
      const { settings } = this.options;
      ensureMetaCloudConfigFile(settings.configFile);
      const number = loadMetaCloudNumber(
        settings.configFile,
        { sessionId: this.options.sessionId, sessionName: this.options.sessionName },
        this.options.env ?? process.env,
      );
      const client = new MetaGraphClient({
        baseUrl: graphBaseUrl(settings.graphVersion),
        accessToken: number.accessToken,
        fetchImpl: this.options.fetchImpl,
      });
      const info = await client.get<MetaPhoneNumberInfo>(number.phoneNumberId, { fields: PHONE_NUMBER_FIELDS });
      this.registry.register(number.phoneNumberId, this);
      this.number = number;
      this.client = client;
      this.numberInfo = {
        display_phone_number: info.display_phone_number,
        verified_name: info.verified_name,
        quality_rating: info.quality_rating,
        whatsapp_business_manager_messaging_limit: info.whatsapp_business_manager_messaging_limit,
      };
      this.phoneNumber = (info.display_phone_number ?? '').replace(/\D/g, '') || null;
      this.pushName = info.verified_name ?? null;
      this.logger.log('Meta Cloud API number validated', {
        sessionId: this.options.sessionId,
        qualityRating: info.quality_rating,
        messagingLimit: info.whatsapp_business_manager_messaging_limit,
      });
      this.setStatus(EngineStatus.READY);
      this.callbacks.onReady?.(this.phoneNumber ?? '', this.pushName ?? '');
    } catch (error) {
      this.setStatus(EngineStatus.FAILED);
      if (error instanceof MetaCloudConfigError) throw new BadRequestException(error.message);
      if (error instanceof HttpException) throw error;
      throw new ServiceUnavailableException(
        error instanceof Error ? error.message : 'Meta Cloud API number could not be validated',
      );
    }
  }

  disconnect(): Promise<void> {
    this.release();
    return Promise.resolve();
  }

  /** Stops driving the number. Nothing is deregistered at Meta: the number stays registered to the business. */
  logout(): Promise<void> {
    this.release();
    return Promise.resolve();
  }

  destroy(): Promise<void> {
    this.release();
    return Promise.resolve();
  }

  forceDestroy(): Promise<void> {
    this.release();
    return Promise.resolve();
  }

  getStatus(): EngineStatus {
    return this.status;
  }

  /** There is never a QR code: a Cloud API number is registered at Meta, not linked. */
  getQRCode(): string | null {
    return null;
  }

  getPhoneNumber(): string | null {
    return this.phoneNumber;
  }

  getPushName(): string | null {
    return this.pushName;
  }

  /** The number's validation snapshot from the last start (no token, ids or secrets). */
  getNumberInfo(): MetaPhoneNumberInfo {
    return { ...this.numberInfo };
  }

  // ----- Webhook (called by the number registry) -----

  async handleWebhookValue(value: MetaWebhookValue): Promise<void> {
    if (this.status !== EngineStatus.READY) return;
    for (const raw of Array.isArray(value.statuses) ? value.statuses : []) {
      const status = mapStatus(raw);
      if (!status) continue;
      if (status.failure) {
        this.logger.warn('Meta reported a message as failed', {
          sessionId: this.options.sessionId,
          messageId: status.messageId,
          failure: status.failure,
        });
      }
      this.callbacks.onMessageAck?.(status.messageId, status.status, status.chatId);
    }
    for (const raw of Array.isArray(value.messages) ? value.messages : []) {
      try {
        await this.handleInbound(raw, value);
      } catch (error) {
        this.logger.warn('Could not handle an inbound Meta Cloud message', {
          sessionId: this.options.sessionId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  private async handleInbound(raw: MetaInboundMessage, value: MetaWebhookValue): Promise<void> {
    const mapped = mapInboundMessage(raw, value);
    if (mapped.kind === 'skip') return;
    if (typeof raw.id !== 'string' || !this.seen.add(raw.id)) return;
    if (mapped.kind === 'reaction') {
      this.callbacks.onMessageReaction?.(mapped.event);
      return;
    }
    const { message } = mapped;
    this.rememberInbound(message.chatId, message.id);
    const ticket = this.callbacks.admitInbound?.({
      id: message.id,
      chatId: message.chatId,
      needsRoom: !!mapped.media && isMediaDownloadEnabled(),
      status: false,
      fromMe: false,
    });
    try {
      const media = mapped.media ? await this.fetchInboundMedia(mapped.media, ticket) : undefined;
      this.callbacks.onMessage?.(media ? { ...message, media } : message, ticket);
    } catch (error) {
      ticket?.drop();
      throw error;
    }
  }

  private rememberInbound(chatId: string, messageId: string): void {
    this.lastInbound.delete(chatId);
    this.lastInbound.set(chatId, messageId);
    if (this.lastInbound.size > LAST_INBOUND_CHATS) {
      this.lastInbound.delete(this.lastInbound.keys().next().value as string);
    }
  }

  /** `GET /{media-id}` then the bearer download, within the inbound media cap; over the cap the payload is omitted. */
  private async fetchInboundMedia(
    media: { id: string; mimetype: string; filename?: string },
    ticket: InboundTicket | undefined,
  ): Promise<IncomingMessage['media']> {
    const base = { mimetype: media.mimetype, ...(media.filename ? { filename: media.filename } : {}) };
    const omitted = (sizeBytes = 0): IncomingMessage['media'] => ({ ...base, omitted: true, sizeBytes });
    if (!isMediaDownloadEnabled() || !this.client || !this.number) return omitted();
    if (ticket && !(await ticket.reserve())) return omitted();
    const client = this.client;
    const phoneNumberId = this.number.phoneNumberId;
    const cap = inboundMediaMaxBytes();
    const timeoutMs = inboundMediaTimeoutMs();
    const work = runUnderGlobalMediaGate(async (): Promise<IncomingMessage['media']> => {
      const info = await client.get<{ url?: string; mime_type?: string; file_size?: number }>(media.id, {
        phone_number_id: phoneNumberId,
      });
      if (typeof info.file_size === 'number' && info.file_size > cap) return omitted(info.file_size);
      if (!info.url) return omitted();
      const download = await client.download(info.url, cap, timeoutMs);
      if (!download.data) return omitted(download.sizeBytes);
      return {
        ...base,
        mimetype: info.mime_type ?? media.mimetype,
        data: download.data.toString('base64'),
        sizeBytes: download.sizeBytes,
      };
    });
    try {
      return (await withInboundDownloadTimeout(work, timeoutMs)) ?? omitted();
    } catch (error) {
      this.logger.warn('Could not download inbound Meta Cloud media', {
        sessionId: this.options.sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
      return omitted();
    }
  }

  // ----- Messaging -----

  async sendTextMessage(
    chatId: string,
    text: string,
    _mentions?: string[],
    options?: { linkPreview?: boolean; customPreview?: unknown; quotedMessageId?: string },
  ): Promise<MessageResult> {
    if (options?.customPreview !== undefined) {
      throw new BadRequestException('The WhatsApp Cloud API engine cannot send a custom link preview');
    }
    return this.send(
      buildTextPayload(chatId, text, { previewUrl: options?.linkPreview, replyTo: options?.quotedMessageId }),
      text,
    );
  }

  replyToMessage(chatId: string, quotedMsgId: string, text: string): Promise<MessageResult> {
    return this.send(buildTextPayload(chatId, text, { replyTo: quotedMsgId }), text);
  }

  sendImageMessage(chatId: string, media: MediaInput): Promise<MessageResult> {
    return this.sendMedia('image', chatId, media);
  }

  sendVideoMessage(chatId: string, media: MediaInput): Promise<MessageResult> {
    return this.sendMedia('video', chatId, media);
  }

  sendAudioMessage(chatId: string, media: MediaInput): Promise<MessageResult> {
    return this.sendMedia('audio', chatId, media);
  }

  sendDocumentMessage(chatId: string, media: MediaInput): Promise<MessageResult> {
    return this.sendMedia('document', chatId, media);
  }

  sendStickerMessage(chatId: string, media: MediaInput): Promise<MessageResult> {
    return this.sendMedia('sticker', chatId, media);
  }

  sendLocationMessage(chatId: string, location: LocationInput): Promise<MessageResult> {
    return this.send(
      buildLocationPayload(
        chatId,
        {
          latitude: location.latitude,
          longitude: location.longitude,
          name: location.description,
          address: location.address,
        },
        location.quotedMessageId,
      ),
    );
  }

  sendContactMessage(chatId: string, contact: ContactCard): Promise<MessageResult> {
    return this.send(buildContactPayload(chatId, contact, contact.quotedMessageId));
  }

  async reactToMessage(chatId: string, messageId: string, emoji: string): Promise<void> {
    await this.send(buildReactionPayload(chatId, messageId, emoji));
  }

  /**
   * Marks messages read. With no ids, the newest inbound message this engine saw in the chat is marked, which
   * Meta applies to the earlier ones too; false when there is none to mark.
   */
  async sendSeen(chatId: string, messageIds?: string[]): Promise<boolean> {
    const { client, number } = this.ready();
    const last = this.lastInbound.get(chatId);
    const ids = messageIds && messageIds.length > 0 ? messageIds : last ? [last] : [];
    for (const id of ids) {
      await client.postJson(`${number.phoneNumberId}/messages`, buildReadPayload(id));
    }
    return ids.length > 0;
  }

  /** An approved template message: the only kind Meta delivers outside the 24h customer service window. */
  sendTemplateMessage(chatId: string, template: MetaTemplateInput): Promise<MessageResult> {
    return this.send(buildTemplatePayload(chatId, template));
  }

  /** The WABA's message templates, one page at a time. */
  async listTemplates(query: { limit?: number; after?: string; status?: string } = {}): Promise<MetaTemplatePage> {
    const { client, number } = this.ready();
    const page = await client.get<{ data?: MetaTemplateSummary[]; paging?: { cursors?: { after?: string } } }>(
      `${number.wabaId}/message_templates`,
      {
        fields: TEMPLATE_FIELDS,
        limit: query.limit ?? DEFAULT_TEMPLATE_PAGE,
        after: query.after,
        status: query.status,
      },
    );
    const data = Array.isArray(page.data) ? page.data : [];
    return {
      data: data.map(t => ({
        id: t.id,
        name: t.name,
        status: t.status,
        category: t.category,
        language: t.language,
        components: t.components,
      })),
      ...(page.paging?.cursors?.after && data.length > 0 ? { after: page.paging.cursors.after } : {}),
    };
  }

  private async sendMedia(kind: MetaMediaKind, chatId: string, media: MediaInput): Promise<MessageResult> {
    const ref = isHttpUrl(media.data) ? { link: media.data.trim() } : { id: await this.uploadMedia(media) };
    return this.send(
      buildMediaPayload(chatId, kind, ref, {
        caption: media.caption,
        filename: media.filename,
        replyTo: media.quotedMessageId,
      }),
      media.caption,
    );
  }

  /** `POST /{phone-number-id}/media`: uploads base64 or Buffer media and answers the media id to send. */
  private async uploadMedia(media: MediaInput): Promise<string> {
    const { client, number } = this.ready();
    const bytes = Buffer.isBuffer(media.data) ? media.data : Buffer.from(media.data, 'base64');
    if (bytes.length === 0) throw new BadRequestException('The media to upload is empty');
    const form = new FormData();
    form.append('messaging_product', 'whatsapp');
    form.append('type', media.mimetype);
    form.append('file', new Blob([new Uint8Array(bytes)], { type: media.mimetype }), media.filename ?? 'upload');
    const uploaded = await client.postForm<{ id?: string }>(`${number.phoneNumberId}/media`, form);
    if (!uploaded.id) throw new ServiceUnavailableException('Meta accepted the media upload but returned no media id');
    return uploaded.id;
  }

  private async send(payload: Record<string, unknown>, body?: string): Promise<MessageResult> {
    const { client, number } = this.ready();
    const res = await client.postJson<MetaSendResponse>(`${number.phoneNumberId}/messages`, payload);
    const id = res.messages?.[0]?.id;
    if (!id) throw new ServiceUnavailableException('Meta accepted the message but returned no message id');
    const waId = res.contacts?.[0]?.wa_id?.replace(/\D/g, '');
    return {
      id,
      timestamp: nowSeconds(),
      ...(body !== undefined ? { body } : {}),
      ...(waId ? { resolvedChatId: `${waId}@c.us` } : {}),
    };
  }

  private ready(): { client: MetaGraphClient; number: MetaCloudNumberConfig } {
    if (this.status !== EngineStatus.READY || !this.client || !this.number) {
      throw new ServiceUnavailableException('The Meta Cloud API session is not ready');
    }
    return { client: this.client, number: this.number };
  }

  private release(): void {
    if (this.number) this.registry.unregister(this.number.phoneNumberId, this);
    this.client = undefined;
    if (this.status !== EngineStatus.DISCONNECTED) this.setStatus(EngineStatus.DISCONNECTED);
  }

  private setStatus(status: EngineStatus): void {
    this.status = status;
    this.callbacks.onStateChanged?.(status);
  }

  // ----- Not available on the WhatsApp Cloud API (each answers 501) -----
  /* eslint-disable @typescript-eslint/no-unused-vars */

  requestPairingCode(_phoneNumber: string): Promise<never> {
    return this.unsupported('requestPairingCode');
  }
  sendAlbumMessage(): Promise<never> {
    return this.unsupported('sendAlbumMessage');
  }
  sendPollMessage(): Promise<never> {
    return this.unsupported('sendPollMessage');
  }
  forwardMessage(): Promise<never> {
    return this.unsupported('forwardMessage');
  }
  getMessageReactions(): Promise<never> {
    return this.unsupported('getMessageReactions');
  }
  getMessageReceipts(): Promise<never> {
    return this.unsupported('getMessageReceipts');
  }
  deleteMessage(): Promise<never> {
    return this.unsupported('deleteMessage');
  }
  editMessage(): Promise<never> {
    return this.unsupported('editMessage');
  }
  starMessage(): Promise<never> {
    return this.unsupported('starMessage');
  }
  votePoll(): Promise<never> {
    return this.unsupported('votePoll');
  }
  clickButton(): Promise<never> {
    return this.unsupported('clickButton');
  }
  pinMessage(): Promise<never> {
    return this.unsupported('pinMessage');
  }
  unpinMessage(): Promise<never> {
    return this.unsupported('unpinMessage');
  }
  getChatHistory(): Promise<never> {
    return this.unsupported('getChatHistory');
  }
  getContacts(): Promise<never> {
    return this.unsupported('getContacts');
  }
  getContactById(): Promise<never> {
    return this.unsupported('getContactById');
  }
  checkNumberExists(): Promise<never> {
    return this.unsupported('checkNumberExists');
  }
  getNumberId(): Promise<never> {
    return this.unsupported('getNumberId');
  }
  resolveContactPhone(): Promise<never> {
    return this.unsupported('resolveContactPhone');
  }
  getContactLid(): Promise<never> {
    return this.unsupported('getContactLid');
  }
  getProfilePicture(): Promise<never> {
    return this.unsupported('getProfilePicture');
  }
  blockContact(): Promise<never> {
    return this.unsupported('blockContact');
  }
  unblockContact(): Promise<never> {
    return this.unsupported('unblockContact');
  }
  getBlockedContacts(): Promise<never> {
    return this.unsupported('getBlockedContacts');
  }
  upsertContact(): Promise<never> {
    return this.unsupported('upsertContact');
  }
  deleteContact(): Promise<never> {
    return this.unsupported('deleteContact');
  }
  getGroups(): Promise<never> {
    return this.unsupported('getGroups');
  }
  getGroupInfo(): Promise<never> {
    return this.unsupported('getGroupInfo');
  }
  createGroup(): Promise<never> {
    return this.unsupported('createGroup');
  }
  addParticipants(): Promise<never> {
    return this.unsupported('addParticipants');
  }
  removeParticipants(): Promise<never> {
    return this.unsupported('removeParticipants');
  }
  promoteParticipants(): Promise<never> {
    return this.unsupported('promoteParticipants');
  }
  demoteParticipants(): Promise<never> {
    return this.unsupported('demoteParticipants');
  }
  leaveGroup(): Promise<never> {
    return this.unsupported('leaveGroup');
  }
  setGroupSubject(): Promise<never> {
    return this.unsupported('setGroupSubject');
  }
  setGroupDescription(): Promise<never> {
    return this.unsupported('setGroupDescription');
  }
  getGroupInviteCode(): Promise<never> {
    return this.unsupported('getGroupInviteCode');
  }
  revokeGroupInviteCode(): Promise<never> {
    return this.unsupported('revokeGroupInviteCode');
  }
  joinGroupViaInviteCode(): Promise<never> {
    return this.unsupported('joinGroupViaInviteCode');
  }
  getGroupJoinInfo(): Promise<never> {
    return this.unsupported('getGroupJoinInfo');
  }
  setGroupMessagesAdminsOnly(): Promise<never> {
    return this.unsupported('setGroupMessagesAdminsOnly');
  }
  setGroupInfoAdminsOnly(): Promise<never> {
    return this.unsupported('setGroupInfoAdminsOnly');
  }
  setGroupPicture(): Promise<never> {
    return this.unsupported('setGroupPicture');
  }
  deleteGroupPicture(): Promise<never> {
    return this.unsupported('deleteGroupPicture');
  }
  setGroupMemberAddMode(): Promise<never> {
    return this.unsupported('setGroupMemberAddMode');
  }
  setGroupEphemeral(): Promise<never> {
    return this.unsupported('setGroupEphemeral');
  }
  setGroupMemberLabel(): Promise<never> {
    return this.unsupported('setGroupMemberLabel');
  }
  getGroupMembershipRequests(): Promise<never> {
    return this.unsupported('getGroupMembershipRequests');
  }
  approveGroupMembershipRequests(): Promise<never> {
    return this.unsupported('approveGroupMembershipRequests');
  }
  rejectGroupMembershipRequests(): Promise<never> {
    return this.unsupported('rejectGroupMembershipRequests');
  }
  rejectCall(): Promise<never> {
    return this.unsupported('rejectCall');
  }
  createCallLink(): Promise<never> {
    return this.unsupported('createCallLink');
  }
  setProfileName(): Promise<never> {
    return this.unsupported('setProfileName');
  }
  setProfileStatus(): Promise<never> {
    return this.unsupported('setProfileStatus');
  }
  setProfilePicture(): Promise<never> {
    return this.unsupported('setProfilePicture');
  }
  deleteProfilePicture(): Promise<never> {
    return this.unsupported('deleteProfilePicture');
  }
  getLabels(): Promise<never> {
    return this.unsupported('getLabels');
  }
  getLabelById(): Promise<never> {
    return this.unsupported('getLabelById');
  }
  getChatLabels(): Promise<never> {
    return this.unsupported('getChatLabels');
  }
  addLabelToChat(): Promise<never> {
    return this.unsupported('addLabelToChat');
  }
  upsertLabel(): Promise<never> {
    return this.unsupported('upsertLabel');
  }
  deleteLabel(): Promise<never> {
    return this.unsupported('deleteLabel');
  }
  getChatsByLabel(): Promise<never> {
    return this.unsupported('getChatsByLabel');
  }
  removeLabelFromChat(): Promise<never> {
    return this.unsupported('removeLabelFromChat');
  }
  getSubscribedChannels(): Promise<never> {
    return this.unsupported('getSubscribedChannels');
  }
  getChannelById(): Promise<never> {
    return this.unsupported('getChannelById');
  }
  subscribeToChannel(): Promise<never> {
    return this.unsupported('subscribeToChannel');
  }
  unsubscribeFromChannel(): Promise<never> {
    return this.unsupported('unsubscribeFromChannel');
  }
  getChannelMessages(): Promise<never> {
    return this.unsupported('getChannelMessages');
  }
  createChannel(): Promise<never> {
    return this.unsupported('createChannel');
  }
  deleteChannel(): Promise<never> {
    return this.unsupported('deleteChannel');
  }
  muteChannel(): Promise<never> {
    return this.unsupported('muteChannel');
  }
  demoteChannelAdmin(): Promise<never> {
    return this.unsupported('demoteChannelAdmin');
  }
  transferChannelOwnership(): Promise<never> {
    return this.unsupported('transferChannelOwnership');
  }
  getContactStatuses(): Promise<never> {
    return this.unsupported('getContactStatuses');
  }
  getContactStatus(): Promise<never> {
    return this.unsupported('getContactStatus');
  }
  postTextStatus(): Promise<never> {
    return this.unsupported('postTextStatus');
  }
  postImageStatus(): Promise<never> {
    return this.unsupported('postImageStatus');
  }
  postVideoStatus(): Promise<never> {
    return this.unsupported('postVideoStatus');
  }
  postVoiceStatus(): Promise<never> {
    return this.unsupported('postVoiceStatus');
  }
  deleteStatus(): Promise<never> {
    return this.unsupported('deleteStatus');
  }
  getCatalog(): Promise<never> {
    return this.unsupported('getCatalog');
  }
  getProducts(): Promise<never> {
    return this.unsupported('getProducts');
  }
  getProduct(): Promise<never> {
    return this.unsupported('getProduct');
  }
  sendProduct(): Promise<never> {
    return this.unsupported('sendProduct');
  }
  sendCatalog(): Promise<never> {
    return this.unsupported('sendCatalog');
  }
  getChats(): Promise<never> {
    return this.unsupported('getChats');
  }
  markUnread(): Promise<never> {
    return this.unsupported('markUnread');
  }
  deleteChat(): Promise<never> {
    return this.unsupported('deleteChat');
  }
  archiveChat(): Promise<never> {
    return this.unsupported('archiveChat');
  }
  pinChat(): Promise<never> {
    return this.unsupported('pinChat');
  }
  muteChat(): Promise<never> {
    return this.unsupported('muteChat');
  }
  clearChatMessages(): Promise<never> {
    return this.unsupported('clearChatMessages');
  }
  sendChatState(): Promise<never> {
    return this.unsupported('sendChatState');
  }
  setOnlinePresence(): Promise<never> {
    return this.unsupported('setOnlinePresence');
  }
  subscribeToPresence(): Promise<never> {
    return this.unsupported('subscribeToPresence');
  }

  /* eslint-enable @typescript-eslint/no-unused-vars */

  private unsupported(method: string): Promise<never> {
    return Promise.reject(new EngineNotSupportedError(method));
  }
}
