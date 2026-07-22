import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { FindOptionsSelect, Repository } from 'typeorm';
import { createLogger } from '../../common/services/logger.service';
import { canonicalIdentity, CanonicalIdentity } from '../../engine/identity/canonical-identity';
import { LidMappingStoreService } from '../../engine/identity/lid-mapping-store.service';
import { Message, MessageDirection, MessageStatus } from '../message/entities/message.entity';

/** Hard request/data cap; no caller-controlled pagination is accepted by this surface. */
export const AGENT_CONTEXT_RECENT_LIMIT = 6;
/** Per-message cap prevents a single long message from becoming an unbounded prompt input. */
export const AGENT_CONTEXT_BODY_MAX_CHARS = 1000;
/** Each projected message reads at most this many current reactions. */
export const AGENT_CONTEXT_REACTIONS_PER_MESSAGE_LIMIT = 16;
/** Raw JID aliases are cache-derived and capped so identity bridging cannot widen a context read. */
export const AGENT_CONTEXT_CHAT_BUCKET_LIMIT = 32;
/** A WhatsApp message id is far shorter; anything longer is not a quote id this surface projects. */
const QUOTE_ID_MAX_CHARS = 256;
/** Emoji sequences are short; the cap keeps a malformed stored value from widening the projection. */
const REACTION_EMOJI_MAX_CHARS = 64;

const MESSAGE_PROJECTION_COLUMNS = [
  'id',
  'sessionId',
  'chatId',
  'from',
  'body',
  'type',
  'direction',
  'timestamp',
  'status',
  'createdAt',
] as const;

/** The same columns as a find-options select (TypeORM 1.x takes no string array there). */
const MESSAGE_PROJECTION_SELECT: FindOptionsSelect<Message> = Object.fromEntries(
  MESSAGE_PROJECTION_COLUMNS.map(column => [column, true]),
);

export interface AgentContextMessage {
  id: string;
  canonicalChat: CanonicalIdentity;
  sender: CanonicalIdentity;
  direction: MessageDirection;
  type: string;
  body?: string;
  occurredAt: string;
  /** Aggregate persisted status, never a fabricated per-recipient receipt. */
  receipt: { status: MessageStatus };
  quote?: { messageId: string; body?: string };
  reactions?: Array<{ sender: CanonicalIdentity; emoji: string }>;
}

export interface AgentContextV1 {
  schema: 'openwa.agent-context.v1';
  session: { id: string };
  message: AgentContextMessage;
  /** The newest six persisted messages in the same session and canonical raw chat bucket. */
  conversation: AgentContextMessage[];
}

/** One row of the quote/reaction read: scalar JSON paths only, never the metadata document itself. */
interface RelationRow {
  ctx_id: string;
  ctx_quote_id: unknown;
  ctx_quote_body: unknown;
  ctx_reactions: unknown;
}

interface MessageRelations {
  quote?: { messageId: string; body?: string };
  reactions: Array<{ senderId: string; emoji: string }>;
}

function boundedBody(body: string | null | undefined): string | undefined {
  if (body == null) return undefined;
  return body.slice(0, AGENT_CONTEXT_BODY_MAX_CHARS);
}

function occurredAt(message: Pick<Message, 'timestamp' | 'createdAt'>): Date {
  // WhatsApp time is the event time. createdAt is an arrival/persistence timestamp and is used only
  // for old rows for which the engine did not provide a timestamp.
  if (typeof message.timestamp === 'number' && Number.isFinite(message.timestamp)) {
    return new Date(message.timestamp * 1000);
  }
  return message.createdAt;
}

/**
 * Read-only, intentionally narrow context projection for an explicitly selected inbound message.
 *
 * It has no dependency on MessageService (which also owns send operations), no arbitrary list/search
 * API, no metadata/media projection, and no caller-controlled history size. The feature module that
 * mounts its controller is opt-in; this service only exists to make its narrow data boundary explicit.
 */
@Injectable()
export class AgentContextService {
  private readonly logger = createLogger('AgentContextService');

  constructor(
    @InjectRepository(Message, 'data')
    private readonly messages: Repository<Message>,
    private readonly lidMappings: LidMappingStoreService,
  ) {}

  async getMessageContext(sessionId: string, messageId: string): Promise<AgentContextV1> {
    // Scope the primary lookup by session as well as id, so a valid id from another session has the
    // same result as a missing id. The API key guard independently enforces allowedSessions.
    const message = await this.messages.findOne({
      where: { id: messageId, sessionId },
      // Do not fetch `metadata`: it can contain raw media and adapter-specific fields. Every selected
      // column below is either directly projected or needed only for the bounded event-time cutoff.
      select: MESSAGE_PROJECTION_SELECT,
    });
    if (!message) {
      throw new NotFoundException('Message not found');
    }
    // Requiring a selected inbound trigger keeps this from degrading into a generic historical message
    // reader. It also makes the returned `message` an unambiguous agent input, not an outbound draft.
    if (message.direction !== MessageDirection.INCOMING) {
      throw new BadRequestException('Agent context is available only for incoming messages');
    }

    // This is the only message-history read. It is bounded at (and includes) the selected inbound
    // trigger, so a late agent invocation never sees messages that happened afterward. `timestamp` is
    // WhatsApp event time; createdAt is used only where timestamp is absent. WhatsApp timestamps have
    // second granularity, so no UUID can safely establish same-second event order: include only the
    // exact trigger at its second and prefer omitting ambiguous siblings over leaking a later event.
    const triggerTime = occurredAt(message).getTime() / 1000;
    const chatIds = this.historyChatBucket(message.chatId);
    const eventTimeSql = this.eventTimeSql('message');
    const recent = await this.messages
      .createQueryBuilder('message')
      .select(MESSAGE_PROJECTION_COLUMNS.map(column => `message.${column}`))
      .where('message.sessionId = :sessionId', { sessionId })
      .andWhere('message.chatId IN (:...chatIds)', { chatIds })
      .andWhere(`(${eventTimeSql} < :triggerTime OR message.id = :triggerId)`, {
        triggerTime,
        triggerId: message.id,
      })
      .orderBy(eventTimeSql, 'DESC')
      .addOrderBy('message.id', 'DESC')
      .take(AGENT_CONTEXT_RECENT_LIMIT)
      .getMany();

    // `take` bounds every supported TypeORM backend. Slice as well so this public projection
    // remains bounded even if a future repository wrapper/mocked adapter ignores that hint.
    const conversation = recent.slice(0, AGENT_CONTEXT_RECENT_LIMIT);
    const projectionIds = [message.id, ...conversation.map(item => item.id).filter(id => id !== message.id)];
    const relations = await this.loadRelations(sessionId, projectionIds);

    return {
      schema: 'openwa.agent-context.v1',
      session: { id: sessionId },
      message: this.project(message, relations.get(message.id)),
      conversation: conversation.map(item => this.project(item, relations.get(item.id))),
    };
  }

  private eventTimeSql(alias: string): string {
    // PostgreSQL and SQLite are the supported data stores. The query uses the same numeric epoch for
    // both timestamp-bearing and legacy rows so ordering/cutoff cannot accidentally depend on DB arrival.
    const type = this.messages.manager.connection.options.type;
    if (type === 'postgres') {
      return `COALESCE("${alias}"."timestamp", EXTRACT(EPOCH FROM "${alias}"."createdAt"))`;
    }
    return `COALESCE("${alias}"."timestamp", CAST(strftime('%s', "${alias}"."createdAt") AS INTEGER))`;
  }

  /**
   * Return only the raw chat id plus aliases proven by the in-memory LID mapping cache. A LID without
   * a cached phone mapping stays in a one-item bucket; no network/database lookup or guessed phone is
   * permitted from this read path.
   */
  private historyChatBucket(chatId: string): string[] {
    const bucket = new Set<string>([chatId]);
    const identity = canonicalIdentity(chatId, this.lidMappings);
    if (identity.kind !== 'person' || identity.resolution !== 'phone-resolved') {
      return [...bucket];
    }

    const phone = identity.canonicalJid.slice(0, identity.canonicalJid.indexOf('@'));
    // Persisted history can contain either adapter's direct-user dialect. Both identify the same
    // resolved phone, while the original raw id remains present for exact backwards compatibility.
    bucket.add(`${phone}@c.us`);
    bucket.add(`${phone}@s.whatsapp.net`);
    for (const lid of this.lidMappings.lidsForPhone(phone)) {
      if (bucket.size >= AGENT_CONTEXT_CHAT_BUCKET_LIMIT) break;
      if (lid) bucket.add(`${lid}@lid`);
    }
    return [...bucket];
  }

  /**
   * The quote and current reactions of the projected rows, as OpenWA already stores them on the row
   * (`metadata.quotedMessage`, `metadata.reactions`). Only those scalar JSON paths are extracted in
   * SQL: the metadata document (media, protocol fields) never reaches this process. Reading the row
   * itself, not a side table, keeps every content-lifetime rule of the row in force: a revoke clears
   * `metadata`, and retention, chat purge and session deletion remove the row with its quote and
   * reactions. Best-effort enrichment: a failed read omits it instead of failing the context.
   */
  private async loadRelations(sessionId: string, messageIds: string[]): Promise<Map<string, MessageRelations>> {
    if (messageIds.length === 0) return new Map();
    const paths = this.metadataPathSql('message');
    let rows: RelationRow[];
    try {
      rows = await this.messages
        .createQueryBuilder('message')
        .select('message.id', 'ctx_id')
        .addSelect(paths.quoteId, 'ctx_quote_id')
        .addSelect(paths.quoteBody, 'ctx_quote_body')
        .addSelect(paths.reactions, 'ctx_reactions')
        .where('message.sessionId = :sessionId', { sessionId })
        .andWhere('message.id IN (:...messageIds)', { messageIds })
        .getRawMany<RelationRow>();
    } catch (err) {
      this.logger.warn('Agent context omitted quote/reaction enrichment: the read failed', {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
      return new Map();
    }
    return new Map(rows.map(row => [String(row.ctx_id), this.relationsOf(row)]));
  }

  /** Dialect-specific extraction of the three projected paths; the body is capped inside the query. */
  private metadataPathSql(alias: string): { quoteId: string; quoteBody: string; reactions: string } {
    const column = `"${alias}"."metadata"`;
    if (this.messages.manager.connection.options.type === 'postgres') {
      // `metadata` is a text column holding JSON (simple-json on both dialects), so cast per row.
      const doc = `(${column})::jsonb`;
      return {
        quoteId: `${doc} #>> '{quotedMessage,id}'`,
        quoteBody: `substr(${doc} #>> '{quotedMessage,body}', 1, ${AGENT_CONTEXT_BODY_MAX_CHARS})`,
        reactions: `${doc} #> '{reactions}'`,
      };
    }
    // json_valid guards json_extract, which throws on a malformed document instead of yielding NULL.
    const path = (jsonPath: string): string =>
      `CASE WHEN json_valid(${column}) THEN json_extract(${column}, '${jsonPath}') END`;
    return {
      quoteId: path('$.quotedMessage.id'),
      quoteBody: `substr(${path('$.quotedMessage.body')}, 1, ${AGENT_CONTEXT_BODY_MAX_CHARS})`,
      reactions: path('$.reactions'),
    };
  }

  /** Validate the extracted values: anything not of the stored shape is dropped, never coerced into content. */
  private relationsOf(row: RelationRow): MessageRelations {
    const quoteId = typeof row.ctx_quote_id === 'string' ? row.ctx_quote_id : undefined;
    const quoteBody = typeof row.ctx_quote_body === 'string' ? row.ctx_quote_body : undefined;
    const quote =
      quoteId && quoteId.length <= QUOTE_ID_MAX_CHARS
        ? { messageId: quoteId, ...(quoteBody !== undefined ? { body: quoteBody } : {}) }
        : undefined;
    return { quote, reactions: this.reactionsOf(row.ctx_reactions) };
  }

  private reactionsOf(raw: unknown): Array<{ senderId: string; emoji: string }> {
    let map: unknown = raw;
    if (typeof raw === 'string') {
      try {
        map = JSON.parse(raw);
      } catch {
        return [];
      }
    }
    if (!map || typeof map !== 'object' || Array.isArray(map)) return [];
    return Object.entries(map as Record<string, unknown>)
      .filter((entry): entry is [string, string] => entry[0].length > 0 && typeof entry[1] === 'string' && !!entry[1])
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .slice(0, AGENT_CONTEXT_REACTIONS_PER_MESSAGE_LIMIT)
      .map(([senderId, emoji]) => ({ senderId, emoji }));
  }

  private project(message: Message, relations?: MessageRelations): AgentContextMessage {
    const body = boundedBody(message.body);
    const quote = relations?.quote;
    const quoteBody = quote && boundedBody(quote.body);
    const safeReactions = (relations?.reactions ?? []).map(reaction => ({
      sender: canonicalIdentity(reaction.senderId, this.lidMappings),
      emoji: reaction.emoji.slice(0, REACTION_EMOJI_MAX_CHARS),
    }));
    return {
      id: message.id,
      canonicalChat: canonicalIdentity(message.chatId, this.lidMappings),
      sender: canonicalIdentity(message.from, this.lidMappings),
      direction: message.direction,
      type: message.type,
      ...(body !== undefined ? { body } : {}),
      occurredAt: occurredAt(message).toISOString(),
      receipt: { status: message.status },
      ...(quote
        ? { quote: { messageId: quote.messageId, ...(quoteBody !== undefined ? { body: quoteBody } : {}) } }
        : {}),
      ...(safeReactions.length > 0 ? { reactions: safeReactions } : {}),
    };
  }
}
