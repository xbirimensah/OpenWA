import { ServiceUnavailableException } from '@nestjs/common';
import { mapMetaGraphError, MetaGraphErrorBody } from './meta-cloud-errors';

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** Default deadline of one Graph API call. */
const DEFAULT_GRAPH_TIMEOUT_MS = 30_000;

/**
 * Hosts a media download may carry the bearer token to. The URL comes from Graph (`GET /{media-id}`) or a
 * signed webhook, but the token must never follow a URL off Meta's own domains. Meta's documented media
 * host is lookaside.fbsbx.com; the others are listed defensively (see docs/meta-cloud-api.md).
 */
const MEDIA_HOST_SUFFIXES = ['.fbsbx.com', '.facebook.com', '.whatsapp.net', '.fbcdn.net'];

export function isMetaMediaHost(url: string): boolean {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    return parsed.protocol === 'https:' && MEDIA_HOST_SUFFIXES.some(suffix => host.endsWith(suffix));
  } catch {
    return false;
  }
}

export interface MediaDownload {
  /** Undefined when the media was over the cap; `sizeBytes` then says how big it was (or how far it got). */
  data?: Buffer;
  sizeBytes: number;
  mimetype?: string;
}

export interface MetaGraphClientOptions {
  baseUrl: string;
  accessToken: string;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
}

/** A thin Graph API client bound to one number's access token. The token never leaves the headers. */
export class MetaGraphClient {
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;

  constructor(private readonly options: MetaGraphClientOptions) {
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.timeoutMs = options.timeoutMs ?? DEFAULT_GRAPH_TIMEOUT_MS;
  }

  get<T>(path: string, query?: Record<string, string | number | undefined>): Promise<T> {
    const url = new URL(`${this.options.baseUrl}/${path.replace(/^\//, '')}`);
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    return this.request<T>(url.toString(), { method: 'GET' });
  }

  postJson<T>(path: string, body: unknown): Promise<T> {
    return this.request<T>(`${this.options.baseUrl}/${path.replace(/^\//, '')}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  postForm<T>(path: string, form: FormData): Promise<T> {
    return this.request<T>(`${this.options.baseUrl}/${path.replace(/^\//, '')}`, { method: 'POST', body: form });
  }

  /**
   * Download a media URL with the bearer token, reading at most `maxBytes`. Larger media is dropped, not
   * truncated: the result then carries no data and the size it was announced at or had reached.
   */
  async download(url: string, maxBytes: number, timeoutMs = this.timeoutMs): Promise<MediaDownload> {
    if (!isMetaMediaHost(url)) {
      throw new Error('Refusing to send the access token to a media URL outside Meta domains');
    }
    const res = await this.fetchImpl(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${this.options.accessToken}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`Meta media download failed with HTTP ${res.status}`);
    const mimetype = res.headers.get('content-type') ?? undefined;
    const announced = Number(res.headers.get('content-length'));
    if (Number.isFinite(announced) && announced > maxBytes) {
      await res.body?.cancel().catch(() => undefined);
      return { sizeBytes: announced, mimetype };
    }
    if (!res.body) return { data: Buffer.alloc(0), sizeBytes: 0, mimetype };
    const reader = res.body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return { sizeBytes: total, mimetype };
      }
      chunks.push(Buffer.from(value));
    }
    return { data: Buffer.concat(chunks), sizeBytes: total, mimetype };
  }

  private async request<T>(url: string, init: RequestInit): Promise<T> {
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        ...init,
        headers: {
          ...(init.headers as Record<string, string> | undefined),
          Authorization: `Bearer ${this.options.accessToken}`,
        },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      throw new ServiceUnavailableException('Meta Graph API is unreachable');
    }
    const text = await res.text();
    let parsed: unknown;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      parsed = undefined;
    }
    if (!res.ok) {
      const error = (parsed as { error?: MetaGraphErrorBody } | undefined)?.error;
      throw mapMetaGraphError(error, res.status);
    }
    if (parsed === undefined) throw mapMetaGraphError({ message: 'Meta answered a body that is not JSON' }, 502);
    return parsed as T;
  }
}
