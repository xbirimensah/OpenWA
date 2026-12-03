import { Injectable } from '@nestjs/common';
import { EngineRegistry } from '../../engine/engine-registry.service';
import { EngineNotSupportedError } from '../../common/errors/engine-not-supported.error';
import { MessageResult } from '../../engine/interfaces/whatsapp-engine.interface';
import { MetaCloudApiAdapter, MetaTemplatePage } from '../../engine/adapters/meta-cloud-api.adapter';
import { ListMetaTemplatesQueryDto, SendMetaTemplateDto } from './dto/meta-template.dto';

/** WhatsApp Cloud API templates: list the WABA's templates and send an approved one. Cloud API sessions only. */
@Injectable()
export class MetaCloudTemplatesService {
  constructor(private readonly engines: EngineRegistry) {}

  list(sessionId: string, query: ListMetaTemplatesQueryDto): Promise<MetaTemplatePage> {
    return this.adapter(sessionId, 'listMetaTemplates').listTemplates(query);
  }

  send(sessionId: string, dto: SendMetaTemplateDto): Promise<MessageResult> {
    return this.adapter(sessionId, 'sendMetaTemplate').sendTemplateMessage(dto.chatId, {
      name: dto.name,
      language: dto.language,
      components: dto.components,
    });
  }

  private adapter(sessionId: string, operation: string): MetaCloudApiAdapter {
    const engine = this.engines.require(sessionId);
    if (!(engine instanceof MetaCloudApiAdapter)) throw new EngineNotSupportedError(operation);
    return engine;
  }
}
