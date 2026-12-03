import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  IsArray,
  IsInt,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { ToStrictArray, ToStrictNumber, ToStrictString } from '../../../common/utils/strict-boolean';
import { CHAT_ID_MAX_LENGTH, CHAT_JID_MESSAGE, CHAT_JID_PATTERN } from '../../message/dto/send-message.dto';

/** Meta template names are lowercase letters, digits and underscores. */
export const META_TEMPLATE_NAME_PATTERN = /^[a-z0-9_]{1,512}$/;
/** A language code with an optional region, as Meta lists them: `de`, `en_US`, `pt_BR`. */
export const META_TEMPLATE_LANGUAGE_PATTERN = /^[a-z]{2,3}(_[A-Za-z]{2,4})?$/;
export const META_TEMPLATE_COMPONENTS_MAX = 20;
export const META_TEMPLATE_PAGE_MAX = 100;

export class SendMetaTemplateDto {
  @ApiProperty({
    description: 'Recipient chat: an individual phone chat (phone@c.us). Groups cannot receive Cloud API messages.',
    example: '4915123456789@c.us',
    maxLength: CHAT_ID_MAX_LENGTH,
  })
  @ToStrictString()
  @IsString()
  @IsNotEmpty()
  @MaxLength(CHAT_ID_MAX_LENGTH)
  @Matches(CHAT_JID_PATTERN, { message: CHAT_JID_MESSAGE })
  chatId!: string;

  @ApiProperty({ description: 'Name of an approved template on the WABA.', example: 'order_update' })
  @ToStrictString()
  @IsString()
  @Matches(META_TEMPLATE_NAME_PATTERN, { message: 'name must be a Meta template name (a-z, 0-9, _)' })
  name!: string;

  @ApiProperty({ description: 'Language code of the approved template translation.', example: 'de' })
  @ToStrictString()
  @IsString()
  @Matches(META_TEMPLATE_LANGUAGE_PATTERN, { message: 'language must be a code such as de or en_US' })
  language!: string;

  @ApiPropertyOptional({
    description:
      'Template components with their parameters (header, body, button), passed to Meta as given. See ' +
      'docs/meta-cloud-api.md.',
    example: [{ type: 'body', parameters: [{ type: 'text', text: 'Ada' }] }],
    type: 'array',
    items: { type: 'object' },
  })
  @IsOptional()
  @ToStrictArray()
  @IsArray()
  @ArrayMaxSize(META_TEMPLATE_COMPONENTS_MAX)
  @IsObject({ each: true })
  components?: Array<Record<string, unknown>>;
}

export class ListMetaTemplatesQueryDto {
  @ApiPropertyOptional({ description: 'Page size.', minimum: 1, maximum: META_TEMPLATE_PAGE_MAX, default: 100 })
  @IsOptional()
  @ToStrictNumber()
  @IsInt()
  @Min(1)
  @Max(META_TEMPLATE_PAGE_MAX)
  limit?: number;

  @ApiPropertyOptional({ description: 'Cursor from the previous page (`after`).' })
  @IsOptional()
  @ToStrictString()
  @IsString()
  @MaxLength(512)
  @Matches(/^[A-Za-z0-9_=-]+$/, { message: 'after must be a paging cursor' })
  after?: string;

  @ApiPropertyOptional({ description: 'Only templates with this status, e.g. APPROVED.', example: 'APPROVED' })
  @IsOptional()
  @ToStrictString()
  @IsString()
  @Matches(/^[A-Za-z_]{1,32}$/, { message: 'status must be a template status such as APPROVED' })
  status?: string;
}
