import {
  BadGatewayException,
  BadRequestException,
  HttpException,
  HttpStatus,
  UnprocessableEntityException,
} from '@nestjs/common';

/** The `error` object of a Graph API error response. */
export interface MetaGraphErrorBody {
  message?: string;
  type?: string;
  code?: number;
  error_subcode?: number;
  error_user_title?: string;
  error_user_msg?: string;
  error_data?: { messaging_product?: string; details?: string };
  fbtrace_id?: string;
}

/** Outside the 24h customer service window: only an approved template message can be sent. */
export const META_REENGAGEMENT_CODE = 131047;

const RATE_LIMIT_CODES = new Set([4, 80007, 130429, 131048, 131056]);
const REQUEST_CODES = new Set([
  100, 131008, 131009, 131021, 131051, 132000, 132001, 132005, 132007, 132012, 132015, 132016, 135000,
]);
const UNDELIVERABLE_CODES = new Set([131026, 131049]);
const TOKEN_CODES = new Set([0, 190]);

const SEND_TEMPLATE_ROUTE = 'POST /api/sessions/{sessionId}/meta-templates/send';

function describe(error: MetaGraphErrorBody): string {
  const detail = error.error_data?.details || error.error_user_msg || error.message || 'no detail given';
  return `Meta error ${error.code ?? 'unknown'}: ${detail}`;
}

function bodyFor(status: number, message: string, error: MetaGraphErrorBody): Record<string, unknown> {
  return {
    statusCode: status,
    message,
    metaError: { code: error.code, subcode: error.error_subcode, fbtraceId: error.fbtrace_id },
  };
}

/**
 * Turn a Graph API error into the HTTP error the OpenWA client sees. Account, token and permission problems
 * are the deployment's, not the caller's request, so they answer 502 rather than a 401/403 a client would
 * read as its own API key being refused. The token is never part of a Graph error, so nothing secret is
 * echoed here.
 */
export function mapMetaGraphError(error: MetaGraphErrorBody | undefined, httpStatus: number): HttpException {
  const err = error ?? {};
  const code = err.code;
  if (code === META_REENGAGEMENT_CODE) {
    return new UnprocessableEntityException(
      bodyFor(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'Template required: more than 24 hours have passed since the recipient last messaged this number, so ' +
          `Meta accepts only an approved template message (Meta error 131047). Send one with ${SEND_TEMPLATE_ROUTE}.`,
        err,
      ),
    );
  }
  if (code !== undefined && RATE_LIMIT_CODES.has(code)) {
    return new HttpException(
      bodyFor(HttpStatus.TOO_MANY_REQUESTS, `Rate limited by Meta. ${describe(err)}`, err),
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }
  if (code !== undefined && REQUEST_CODES.has(code)) {
    return new BadRequestException(bodyFor(HttpStatus.BAD_REQUEST, `Meta rejected the request. ${describe(err)}`, err));
  }
  if (code !== undefined && UNDELIVERABLE_CODES.has(code)) {
    return new UnprocessableEntityException(
      bodyFor(HttpStatus.UNPROCESSABLE_ENTITY, `Meta did not deliver the message. ${describe(err)}`, err),
    );
  }
  if (code !== undefined && TOKEN_CODES.has(code)) {
    return new BadGatewayException(
      bodyFor(
        HttpStatus.BAD_GATEWAY,
        `Meta refused the access token configured for this number. ${describe(err)}`,
        err,
      ),
    );
  }
  const prefix = httpStatus >= 500 ? 'Meta Graph API failed' : 'Meta refused the request for this number';
  return new BadGatewayException(bodyFor(HttpStatus.BAD_GATEWAY, `${prefix}. ${describe(err)}`, err));
}
