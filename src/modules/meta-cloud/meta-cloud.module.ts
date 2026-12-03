import { Module } from '@nestjs/common';
import { MetaCloudWebhookController } from './meta-cloud-webhook.controller';
import { MetaCloudTemplatesController } from './meta-cloud-templates.controller';
import { MetaCloudTemplatesService } from './meta-cloud-templates.service';

/**
 * WhatsApp Cloud API surface (fork): the public webhook and the template routes. Imported by AppModule only
 * when ENGINE_TYPE=meta-cloud-api, so no other deployment exposes the public route.
 */
@Module({
  controllers: [MetaCloudWebhookController, MetaCloudTemplatesController],
  providers: [MetaCloudTemplatesService],
})
export class MetaCloudModule {}
