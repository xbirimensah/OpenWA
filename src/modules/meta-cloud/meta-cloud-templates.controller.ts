import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post, Query } from '@nestjs/common';
import { ApiOperation, ApiParam, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Capability, ChatScoped, RequireRole } from '../auth/decorators/auth.decorators';
import { ApiKeyCapability } from '../auth/api-key-permissions';
import { ApiKeyRole } from '../auth/entities/api-key.entity';
import { MessageResult } from '../../engine/interfaces/whatsapp-engine.interface';
import { MetaTemplatePage } from '../../engine/adapters/meta-cloud-api.adapter';
import { MetaCloudTemplatesService } from './meta-cloud-templates.service';
import { ListMetaTemplatesQueryDto, SendMetaTemplateDto } from './dto/meta-template.dto';

/**
 * WhatsApp Cloud API message templates (fork). Upstream's /templates and /messages/send-template are
 * OpenWA's own stored text templates, so Meta's approved templates live under their own path. Both routes
 * sit behind the API-key guard and answer 501 on a session not driven by the meta-cloud-api engine.
 */
@ApiTags('meta-cloud')
@Controller('sessions/:sessionId/meta-templates')
export class MetaCloudTemplatesController {
  constructor(private readonly templates: MetaCloudTemplatesService) {}

  @Capability(ApiKeyCapability.TEMPLATES_READ)
  @Get()
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({ summary: "List the WhatsApp Business Account's Meta message templates" })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiResponse({ status: 200, description: 'One page of templates and the cursor of the next one' })
  @ApiResponse({ status: 501, description: 'The session does not run the meta-cloud-api engine' })
  list(@Param('sessionId') sessionId: string, @Query() query: ListMetaTemplatesQueryDto): Promise<MetaTemplatePage> {
    return this.templates.list(sessionId, query);
  }

  @ChatScoped('fenced')
  @Capability(ApiKeyCapability.MESSAGES_SEND)
  @Post('send')
  @HttpCode(HttpStatus.CREATED)
  @RequireRole(ApiKeyRole.OPERATOR)
  @ApiOperation({ summary: 'Send an approved Meta template message (works outside the 24h window)' })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiResponse({ status: 201, description: 'Template message accepted by Meta' })
  @ApiResponse({ status: 400, description: 'Invalid request, or Meta rejected the template parameters' })
  @ApiResponse({ status: 501, description: 'The session does not run the meta-cloud-api engine' })
  send(@Param('sessionId') sessionId: string, @Body() dto: SendMetaTemplateDto): Promise<MessageResult> {
    return this.templates.send(sessionId, dto);
  }
}
