/**
 * WhatsApp Cloud API engine plugin (fork feature). Selected with ENGINE_TYPE=meta-cloud-api; every session of
 * the instance then drives a Cloud API number configured in META_CLOUD_CONFIG_FILE.
 */
import { IEnginePlugin, PluginContext, PluginType } from '../../../core/plugins';
import { IWhatsAppEngine } from '../../interfaces/whatsapp-engine.interface';
import { MetaCloudApiAdapter } from '../../adapters/meta-cloud-api.adapter';
import { readMetaCloudSettings } from './meta-cloud-config';

export const META_CLOUD_ENGINE_ID = 'meta-cloud-api';

export class MetaCloudApiPlugin implements IEnginePlugin {
  type = PluginType.ENGINE as const;

  onLoad(context: PluginContext): Promise<void> {
    context.logger.log('Meta Cloud API engine plugin loaded');
    return Promise.resolve();
  }

  onEnable(context: PluginContext): Promise<void> {
    const settings = readMetaCloudSettings();
    // Names only, never values: both are secrets.
    if (!settings.appSecret) context.logger.warn('META_APP_SECRET is not set: every webhook POST will be refused');
    if (!settings.verifyToken) {
      context.logger.warn('META_WEBHOOK_VERIFY_TOKEN is not set: the webhook subscription handshake will be refused');
    }
    context.logger.log('Meta Cloud API engine plugin enabled');
    return Promise.resolve();
  }

  onDisable(context: PluginContext): Promise<void> {
    context.logger.log('Meta Cloud API engine plugin disabled');
    return Promise.resolve();
  }

  createEngine(config: Record<string, unknown>): IWhatsAppEngine {
    return new MetaCloudApiAdapter({
      sessionId: config.sessionId as string,
      sessionName: typeof config.sessionName === 'string' ? config.sessionName : undefined,
      settings: readMetaCloudSettings(),
    });
  }

  getFeatures(): string[] {
    return [
      'text-messages',
      'media-messages',
      'location-messages',
      'contact-messages',
      'message-replies',
      'message-reactions',
      'read-receipts',
      'template-messages',
      'webhook-inbound',
    ];
  }

  getEngineLibrary(): { name: string; version: string } {
    return { name: 'WhatsApp Cloud API (Graph)', version: readMetaCloudSettings().graphVersion };
  }
}
