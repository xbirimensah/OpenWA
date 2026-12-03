import { Controller, Get, Headers, HttpCode, HttpStatus, Post, Req, Res, UnauthorizedException } from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import { ApiExcludeController } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { Public } from '../auth/decorators/auth.decorators';
import { createLogger } from '../../common/services/logger.service';
import { readMetaCloudSettings } from '../../engine/builtin/meta-cloud-api/meta-cloud-config';
import { verifyMetaSignature, verifyTokenMatches } from '../../engine/builtin/meta-cloud-api/meta-cloud-signature';
import { parseWebhookChanges } from '../../engine/builtin/meta-cloud-api/meta-cloud-inbound';
import { metaCloudNumberRegistry } from '../../engine/builtin/meta-cloud-api/meta-cloud-registry';

/** Meta's challenge is a number today; anything else this route would echo is refused. */
const CHALLENGE_RE = /^[A-Za-z0-9._~-]{1,512}$/;

/** A `hub.*` parameter, read whether the query parser kept the dotted key or nested it under `hub`. */
const queryValue = (query: Request['query'], key: 'mode' | 'verify_token' | 'challenge'): unknown => {
  const flat = (query as Record<string, unknown>)[`hub.${key}`];
  const nested = (query as Record<string, unknown>).hub;
  const fromNested =
    nested !== null && typeof nested === 'object' ? (nested as Record<string, unknown>)[key] : undefined;
  return flat !== undefined ? flat : fromNested;
};

/**
 * The WhatsApp Cloud API webhook (fork). @Public because Meta cannot present an API key: the GET handshake is
 * gated by META_WEBHOOK_VERIFY_TOKEN and every POST by an X-Hub-Signature-256 HMAC of the raw body keyed with
 * META_APP_SECRET. Only these two handlers are public; the module is mounted only when ENGINE_TYPE is
 * meta-cloud-api.
 */
@ApiExcludeController()
@Public()
@Controller('meta-cloud')
export class MetaCloudWebhookController {
  private readonly logger = createLogger('MetaCloudWebhook');

  /** Subscription handshake: echo hub.challenge when hub.verify_token matches, else 403. */
  @Get('webhook')
  verify(@Req() req: Request, @Res() res: Response): void {
    const settings = readMetaCloudSettings();
    const challenge = queryValue(req.query, 'challenge');
    if (
      queryValue(req.query, 'mode') === 'subscribe' &&
      verifyTokenMatches(queryValue(req.query, 'verify_token'), settings.verifyToken) &&
      typeof challenge === 'string' &&
      CHALLENGE_RE.test(challenge)
    ) {
      res.status(HttpStatus.OK).type('text/plain').send(challenge);
      return;
    }
    res.status(HttpStatus.FORBIDDEN).json({ statusCode: 403, message: 'Webhook verification failed' });
  }

  /**
   * Notifications. The signature is checked over the exact bytes received (req.rawBody, stashed by the JSON
   * parser) before the body is read. Each change is routed by metadata.phone_number_id to the session that
   * drives that number; an unknown number is acknowledged and ignored. Handling runs after the answer, so
   * Meta gets its 200 at once.
   */
  @Post('webhook')
  @SkipThrottle()
  @HttpCode(HttpStatus.OK)
  receive(
    @Req() req: Request & { rawBody?: Buffer },
    @Headers('x-hub-signature-256') signature: string | undefined,
  ): string {
    if (!verifyMetaSignature(req.rawBody, signature, readMetaCloudSettings().appSecret)) {
      throw new UnauthorizedException('Invalid webhook signature');
    }
    for (const change of parseWebhookChanges(req.body)) {
      const target = metaCloudNumberRegistry.get(change.phoneNumberId);
      if (!target) continue;
      setImmediate(() => {
        target.handleWebhookValue(change.value).catch((error: unknown) =>
          this.logger.warn('Meta Cloud webhook handling failed', {
            error: error instanceof Error ? error.message : String(error),
          }),
        );
      });
    }
    return 'EVENT_RECEIVED';
  }
}
