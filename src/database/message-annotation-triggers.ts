/**
 * Content-lifetime triggers for `message_annotations` (fork feature).
 *
 * An annotation (a transcript, say) is derived from one message row and must never outlive it. Every way a row
 * leaves (retention, chat purge, session deletion, a replace-all import) is a DELETE on `messages`, and a revoke
 * rewrites the row with `type = 'revoked'`. Two triggers follow those writes and delete the row's annotations,
 * the same way the SQLite full-text index follows `messages` through its own triggers, so no deletion path has
 * to remember the side table.
 *
 * Idempotent on both dialects. The migration installs them; the annotation service installs any that are missing
 * at boot, because a SQLite deployment under DATABASE_SYNCHRONIZE=true runs no migrations and a synchronize table
 * rebuild of `messages` drops its triggers (SQLite drops a table's triggers with it, without firing them).
 */

/** The trigger names, shared with the down migration and the specs. */
export const MESSAGE_ANNOTATION_TRIGGERS = {
  deleted: 'message_annotations_message_ad',
  revoked: 'message_annotations_message_revoked',
} as const;

/** PostgreSQL trigger function both triggers run. */
export const MESSAGE_ANNOTATION_TRIGGER_FUNCTION = 'message_annotations_follow_message';

type Queryable = { query(sql: string, parameters?: unknown[]): Promise<unknown> };

const sqliteTableExists = async (db: Queryable, name: string): Promise<boolean> =>
  ((await db.query(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`, [name])) as unknown[]).length >
  0;

const pgTableExists = async (db: Queryable, name: string): Promise<boolean> =>
  ((await db.query(`SELECT to_regclass($1) AS oid`, [`"${name}"`])) as Array<{ oid: unknown }>)[0]?.oid != null;

async function ensureSqlite(db: Queryable): Promise<void> {
  if (!(await sqliteTableExists(db, 'messages')) || !(await sqliteTableExists(db, 'message_annotations'))) return;
  await db.query(`CREATE TRIGGER IF NOT EXISTS "${MESSAGE_ANNOTATION_TRIGGERS.deleted}" AFTER DELETE ON "messages" BEGIN
      DELETE FROM "message_annotations" WHERE "sessionId" = old."sessionId" AND "messageId" = old."id";
    END`);
  // Only the transition into 'revoked': an ack or reaction on an already revoked row has nothing left to clear.
  await db.query(`CREATE TRIGGER IF NOT EXISTS "${MESSAGE_ANNOTATION_TRIGGERS.revoked}" AFTER UPDATE OF "type" ON "messages"
    WHEN NEW."type" = 'revoked' AND OLD."type" IS NOT 'revoked' BEGIN
      DELETE FROM "message_annotations" WHERE "sessionId" = new."sessionId" AND "messageId" = new."id";
    END`);
}

async function ensurePostgres(db: Queryable): Promise<void> {
  if (!(await pgTableExists(db, 'messages')) || !(await pgTableExists(db, 'message_annotations'))) return;
  // `messages.id` is a uuid on PostgreSQL while `messageId` is varchar, hence the cast.
  await db.query(`CREATE OR REPLACE FUNCTION "${MESSAGE_ANNOTATION_TRIGGER_FUNCTION}"() RETURNS trigger
    LANGUAGE plpgsql AS $$
    BEGIN
      DELETE FROM "message_annotations" WHERE "sessionId" = OLD."sessionId" AND "messageId" = OLD."id"::text;
      RETURN NULL;
    END
    $$`);
  const definitions: Record<string, string> = {
    [MESSAGE_ANNOTATION_TRIGGERS.deleted]: `AFTER DELETE ON "messages" FOR EACH ROW`,
    [MESSAGE_ANNOTATION_TRIGGERS.revoked]:
      `AFTER UPDATE OF "type" ON "messages" FOR EACH ROW ` +
      `WHEN (NEW."type" = 'revoked' AND OLD."type" IS DISTINCT FROM 'revoked')`,
  };
  for (const [name, timing] of Object.entries(definitions)) {
    const present = (await db.query(
      `SELECT 1 FROM pg_trigger WHERE tgname = $1 AND tgrelid = to_regclass('"messages"') AND NOT tgisinternal`,
      [name],
    )) as unknown[];
    if (present.length > 0) continue;
    try {
      await db.query(`CREATE TRIGGER "${name}" ${timing} EXECUTE PROCEDURE "${MESSAGE_ANNOTATION_TRIGGER_FUNCTION}"()`);
    } catch (error) {
      // Another replica created it between the probe and the create: that is the state we wanted.
      const code = (error as { code?: string; driverError?: { code?: string } } | null)?.driverError?.code;
      if ((code ?? (error as { code?: string } | null)?.code) !== '42710') throw error;
    }
  }
}

/** Install whichever annotation lifecycle triggers are missing. A no-op until both tables exist. */
export async function ensureMessageAnnotationTriggers(db: Queryable, isPostgres: boolean): Promise<void> {
  await (isPostgres ? ensurePostgres(db) : ensureSqlite(db));
}

/** Remove the triggers (and the PostgreSQL function), for the down migration. */
export async function dropMessageAnnotationTriggers(db: Queryable, isPostgres: boolean): Promise<void> {
  for (const name of Object.values(MESSAGE_ANNOTATION_TRIGGERS)) {
    if (isPostgres) {
      if (await pgTableExists(db, 'messages')) await db.query(`DROP TRIGGER IF EXISTS "${name}" ON "messages"`);
    } else {
      await db.query(`DROP TRIGGER IF EXISTS "${name}"`);
    }
  }
  if (isPostgres) await db.query(`DROP FUNCTION IF EXISTS "${MESSAGE_ANNOTATION_TRIGGER_FUNCTION}"()`);
}
