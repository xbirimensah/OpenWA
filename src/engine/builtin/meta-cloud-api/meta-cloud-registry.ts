import type { MetaWebhookValue } from './meta-cloud-inbound';

/** What the webhook hands a number's notifications to: the running adapter of the session that owns it. */
export interface MetaCloudWebhookTarget {
  handleWebhookValue(value: MetaWebhookValue): Promise<void>;
}

/**
 * Routes webhook notifications by `metadata.phone_number_id` to the adapter that registered the number.
 * The adapters are built by the engine plugin outside Nest's container, so this is a process-wide registry
 * rather than an injectable. A number belongs to one session at a time.
 */
export class MetaCloudNumberRegistry {
  private readonly targets = new Map<string, MetaCloudWebhookTarget>();

  register(phoneNumberId: string, target: MetaCloudWebhookTarget): void {
    const holder = this.targets.get(phoneNumberId);
    if (holder && holder !== target) {
      throw new Error('This Meta phone number id is already driven by another running session');
    }
    this.targets.set(phoneNumberId, target);
  }

  /** Drops the number only when `target` is the one holding it, so a stale adapter cannot evict its successor. */
  unregister(phoneNumberId: string, target: MetaCloudWebhookTarget): void {
    if (this.targets.get(phoneNumberId) === target) this.targets.delete(phoneNumberId);
  }

  get(phoneNumberId: string): MetaCloudWebhookTarget | undefined {
    return this.targets.get(phoneNumberId);
  }

  clear(): void {
    this.targets.clear();
  }
}

export const metaCloudNumberRegistry = new MetaCloudNumberRegistry();
