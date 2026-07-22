import 'reflect-metadata';
import { DataSource, QueryRunner } from 'typeorm';
import { AddMessageAnnotations1792400000000 } from '../1792400000000-AddMessageAnnotations';
import { MESSAGE_ANNOTATION_TRIGGERS } from '../../message-annotation-triggers';

describe('AddMessageAnnotations migration', () => {
  let dataSource: DataSource;
  let runner: QueryRunner;

  const insertAnnotation = (messageId: string, sessionId = 's1', provider = 'provider'): Promise<unknown> =>
    runner.query(
      `INSERT INTO message_annotations (sessionId, messageId, provider, kind, status, processorVersion, externalProcessing) ` +
        `VALUES (?, ?, ?, 'transcript', 'complete', '1.0.0', 0)`,
      [sessionId, messageId, provider],
    );
  const annotationIds = async (): Promise<string[]> =>
    (
      (await runner.query(`SELECT messageId FROM message_annotations ORDER BY messageId`)) as Array<{
        messageId: string;
      }>
    ).map(row => row.messageId);

  beforeEach(async () => {
    dataSource = new DataSource({ type: 'better-sqlite3', database: ':memory:', entities: [], synchronize: false });
    await dataSource.initialize();
    runner = dataSource.createQueryRunner();
    // The slice of `messages` the triggers read; the real chain created it long before this migration.
    await runner.query(
      `CREATE TABLE "messages" ("id" varchar PRIMARY KEY NOT NULL, "sessionId" varchar NOT NULL, "type" varchar NOT NULL)`,
    );
  });

  afterEach(async () => {
    await runner.release();
    await dataSource.destroy();
  });

  it('creates an idempotent, session-scoped annotation store and removes it on down', async () => {
    const migration = new AddMessageAnnotations1792400000000();

    await migration.up(runner);
    await expect(migration.up(runner)).resolves.toBeUndefined();
    const annotations = await runner.getTable('message_annotations');
    expect(annotations?.primaryColumns.map(column => column.name)).toEqual([
      'sessionId',
      'messageId',
      'provider',
      'kind',
    ]);
    expect(annotations?.columns.map(column => column.name)).toEqual(
      expect.arrayContaining([
        'status',
        'language',
        'text',
        'mediaFingerprint',
        'processorVersion',
        'externalProcessing',
        'metadata',
        'createdAt',
        'expiresAt',
      ]),
    );

    await insertAnnotation('m1');
    await expect(insertAnnotation('m1')).rejects.toThrow();

    await migration.down(runner);
    expect(await runner.hasTable('message_annotations')).toBe(false);
    const triggers = (await runner.query(`SELECT name FROM sqlite_master WHERE type = 'trigger'`)) as unknown[];
    expect(triggers).toEqual([]);
    // Down is idempotent too.
    await expect(migration.down(runner)).resolves.toBeUndefined();
  });

  it('deletes a message row’s annotations with the row, and only that row’s', async () => {
    await new AddMessageAnnotations1792400000000().up(runner);
    await runner.query(
      `INSERT INTO messages (id, sessionId, type) VALUES ('m1', 's1', 'voice'), ('m2', 's1', 'voice')`,
    );
    await insertAnnotation('m1');
    await insertAnnotation('m1', 's1', 'other-provider');
    await insertAnnotation('m2');

    await runner.query(`DELETE FROM messages WHERE id = 'm1'`);

    expect(await annotationIds()).toEqual(['m2']);
  });

  it('deletes annotations when the row is revoked, and not on any other update', async () => {
    await new AddMessageAnnotations1792400000000().up(runner);
    await runner.query(
      `INSERT INTO messages (id, sessionId, type) VALUES ('m1', 's1', 'voice'), ('m2', 's1', 'voice')`,
    );
    await insertAnnotation('m1');
    await insertAnnotation('m2');

    await runner.query(`UPDATE messages SET type = 'audio' WHERE id = 'm2'`);
    expect(await annotationIds()).toEqual(['m1', 'm2']);

    await runner.query(`UPDATE messages SET type = 'revoked' WHERE id = 'm1'`);
    expect(await annotationIds()).toEqual(['m2']);
  });

  it('keys the cleanup on the session as well, so another session’s annotation is untouched', async () => {
    await new AddMessageAnnotations1792400000000().up(runner);
    await runner.query(`INSERT INTO messages (id, sessionId, type) VALUES ('m1', 's1', 'voice')`);
    await insertAnnotation('m1', 's2');

    await runner.query(`DELETE FROM messages WHERE id = 'm1'`);

    expect(await annotationIds()).toEqual(['m1']);
  });

  it('installs both triggers when synchronize created the table first', async () => {
    await runner.query(
      `CREATE TABLE "message_annotations" ("sessionId" varchar NOT NULL, "messageId" varchar NOT NULL, ` +
        `"provider" varchar(128) NOT NULL, "kind" varchar(32) NOT NULL, "status" varchar(32) NOT NULL, ` +
        `"processorVersion" varchar(128) NOT NULL, "externalProcessing" boolean NOT NULL, ` +
        `PRIMARY KEY ("sessionId", "messageId", "provider", "kind"))`,
    );

    await new AddMessageAnnotations1792400000000().up(runner);

    const triggers = (
      (await runner.query(`SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name`)) as Array<{
        name: string;
      }>
    ).map(row => row.name);
    expect(triggers).toEqual([MESSAGE_ANNOTATION_TRIGGERS.deleted, MESSAGE_ANNOTATION_TRIGGERS.revoked].sort());
  });
});
