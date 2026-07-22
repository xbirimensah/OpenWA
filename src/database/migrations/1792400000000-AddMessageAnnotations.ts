import { MigrationInterface, QueryRunner } from 'typeorm';
import { dropMessageAnnotationTriggers, ensureMessageAnnotationTriggers } from '../message-annotation-triggers';

/**
 * Creates `message_annotations` (fork feature): provider-produced derived content (a transcript) kept beside,
 * never inside, a message row, keyed on (sessionId, messageId, provider, kind). It never parses legacy metadata.
 *
 * Hand-authored because `synchronize` is off on the `data` connection for PostgreSQL; `IF NOT EXISTS` keeps it
 * idempotent where synchronize already created the table. The DDL matches what synchronize emits from the entity,
 * so the migration-drift gate sees no difference: `metadata` is `text` (jsonColumnType() is 'simple-json'),
 * `expiresAt` is dateColumnType() ('text' on SQLite) and `createdAt` a plain @CreateDateColumn ('datetime' there).
 *
 * It also installs the triggers that delete a row's annotations when the row is deleted or revoked (see
 * message-annotation-triggers.ts), so an annotation never outlives its message.
 */
export class AddMessageAnnotations1792400000000 implements MigrationInterface {
  name = 'AddMessageAnnotations1792400000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    const isPostgres = queryRunner.connection.options.type === 'postgres';
    const createdTs = isPostgres ? 'timestamp' : 'datetime';
    const expiresTs = isPostgres ? 'timestamp' : 'text';
    const now = isPostgres ? 'NOW()' : `(datetime('now'))`;

    await queryRunner.query(
      `CREATE TABLE IF NOT EXISTS "message_annotations" (` +
        `"sessionId" varchar NOT NULL, "messageId" varchar NOT NULL, "provider" varchar(128) NOT NULL, ` +
        `"kind" varchar(32) NOT NULL, "status" varchar(32) NOT NULL, "language" varchar(35), "text" text, ` +
        `"mediaFingerprint" varchar(64), "processorVersion" varchar(128) NOT NULL, ` +
        `"externalProcessing" boolean NOT NULL, "metadata" text, ` +
        `"createdAt" ${createdTs} NOT NULL DEFAULT ${now}, "expiresAt" ${expiresTs}, ` +
        `PRIMARY KEY ("sessionId", "messageId", "provider", "kind"))`,
    );
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_message_annotations_session_message" ` +
        `ON "message_annotations" ("sessionId", "messageId")`,
    );
    await ensureMessageAnnotationTriggers(queryRunner, isPostgres);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    const isPostgres = queryRunner.connection.options.type === 'postgres';
    await dropMessageAnnotationTriggers(queryRunner, isPostgres);
    await queryRunner.query(`DROP INDEX IF EXISTS "IDX_message_annotations_session_message"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "message_annotations"`);
  }
}
