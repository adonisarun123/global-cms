import { createHash } from 'node:crypto';
import { resolveSecretAsync } from '@gcms/connectors';

/**
 * Read-only import from an external MySQL/PostgreSQL table or view
 * (architecture §6 mode C). The worker:
 *  - connects with the data source's own (read-only) credentials,
 *  - opens a READ ONLY transaction so even a mis-granted user cannot write,
 *  - checks that every mapped column still exists (schema-change detection),
 *  - pages through rows by the stable id column (keyset pagination),
 *  - sends rows to the CMS, which owns mapping, de-duplication and publishing.
 * Identifiers come from the CMS and are re-validated here before being quoted.
 */
const IDENT = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;
const BATCH = Number(process.env.GCMS_IMPORT_BATCH ?? 500);

export interface ImportSource {
  engine: 'postgres' | 'mysql';
  secretRef: string;
  schemaName: string | null;
  relationName: string;
  idColumn: string;
  columns: string[];
}

interface Reader {
  columns(): Promise<string[]>;
  page(after: string | number | null, limit: number): Promise<Record<string, any>[]>;
  close(): Promise<void>;
}

export class SchemaChangeError extends Error {}

function assertIdent(v: string | null, what: string) {
  if (v !== null && !IDENT.test(v)) throw new SchemaChangeError(`${what} "${v}" is not a plain identifier`);
}

async function pgReader(url: string, src: ImportSource): Promise<Reader> {
  const { Client } = await import('pg');
  const client = new Client({ connectionString: url, statement_timeout: 60_000, application_name: 'gcms-import' } as any);
  await client.connect();
  await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
  const schema = src.schemaName ?? 'public';
  const q = (i: string) => `"${i}"`;
  const rel = `${q(schema)}.${q(src.relationName)}`;
  const cols = src.columns.map(q).join(', ');
  return {
    async columns() {
      const r = await client.query('SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 ORDER BY ordinal_position', [schema, src.relationName]);
      return r.rows.map((x: any) => x.column_name);
    },
    async page(after, limit) {
      const r =
        after === null
          ? await client.query(`SELECT ${cols} FROM ${rel} ORDER BY ${q(src.idColumn)} LIMIT $1`, [limit])
          : await client.query(`SELECT ${cols} FROM ${rel} WHERE ${q(src.idColumn)} > $1 ORDER BY ${q(src.idColumn)} LIMIT $2`, [after, limit]);
      return r.rows;
    },
    async close() {
      await client.query('ROLLBACK').catch(() => {});
      await client.end();
    },
  };
}

async function mysqlReader(url: string, src: ImportSource): Promise<Reader> {
  const mysql = await import('mysql2/promise');
  const u = new URL(url);
  const conn = await mysql.createConnection({
    host: u.hostname,
    port: Number(u.port || 3306),
    user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password),
    database: u.pathname.slice(1),
    supportBigNumbers: true,
    bigNumberStrings: true,
    decimalNumbers: false,
    dateStrings: false,
    allowPublicKeyRetrieval: u.searchParams.get('allowPublicKeyRetrieval') === 'true',
  } as any);
  await conn.query('SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ');
  await conn.query('START TRANSACTION READ ONLY');
  const schema = src.schemaName ?? u.pathname.slice(1);
  const q = (i: string) => `\`${i}\``;
  const rel = `${q(schema)}.${q(src.relationName)}`;
  const cols = src.columns.map(q).join(', ');
  return {
    async columns() {
      const [rows]: any = await conn.query('SELECT COLUMN_NAME AS c FROM information_schema.columns WHERE table_schema = ? AND table_name = ? ORDER BY ordinal_position', [schema, src.relationName]);
      return rows.map((x: any) => x.c);
    },
    async page(after, limit) {
      const [rows]: any =
        after === null
          ? await conn.query(`SELECT ${cols} FROM ${rel} ORDER BY ${q(src.idColumn)} LIMIT ?`, [limit])
          : await conn.query(`SELECT ${cols} FROM ${rel} WHERE ${q(src.idColumn)} > ? ORDER BY ${q(src.idColumn)} LIMIT ?`, [after, limit]);
      return rows;
    },
    async close() {
      await conn.query('ROLLBACK').catch(() => {});
      await conn.end();
    },
  };
}

export interface ImportCallbacks {
  batch(rows: Record<string, any>[]): Promise<{ created?: number; updated?: number; unchanged?: number; errors?: string[]; conflicts?: string[] }>;
}

export async function readSource(src: ImportSource, env: NodeJS.ProcessEnv, cb: ImportCallbacks) {
  assertIdent(src.schemaName, 'schema');
  assertIdent(src.relationName, 'relation');
  for (const c of src.columns) assertIdent(c, 'column');
  const url = await resolveSecretAsync(src.secretRef, env);
  if (!url) throw new Error(`Data source secret ${src.secretRef} is not set in the worker environment`);
  const reader = src.engine === 'mysql' ? await mysqlReader(url, src) : await pgReader(url, src);
  try {
    const present = await reader.columns();
    if (!present.length) throw new SchemaChangeError(`Table or view "${src.relationName}" was not found or is not readable by this user`);
    const missing = src.columns.filter((c) => !present.includes(c));
    if (missing.length) {
      throw new SchemaChangeError(
        `Source schema changed: mapped column(s) ${missing.map((m) => `"${m}"`).join(', ')} no longer exist in "${src.relationName}". ` +
          `Available columns: ${present.join(', ')}. Update the field mapping (and bump mappingVersion), then run the import again.`,
      );
    }
    const fingerprint = createHash('sha256').update(present.join(',')).digest('hex').slice(0, 32);
    const seenIds: string[] = [];
    const totals = { rows: 0, created: 0, updated: 0, unchanged: 0, errors: 0, conflicts: 0 };
    const errorSamples: string[] = [];
    let after: any = null;
    for (;;) {
      const rows = await reader.page(after, BATCH);
      if (!rows.length) break;
      const plain = rows.map((r) => {
        const o: Record<string, any> = {};
        for (const [k, v] of Object.entries(r)) o[k] = typeof v === 'bigint' ? v.toString() : v;
        return o;
      });
      const res = await cb.batch(plain);
      totals.rows += rows.length;
      totals.created += res.created ?? 0;
      totals.updated += res.updated ?? 0;
      totals.unchanged += res.unchanged ?? 0;
      totals.errors += res.errors?.length ?? 0;
      totals.conflicts += res.conflicts?.length ?? 0;
      errorSamples.push(...(res.errors ?? []).slice(0, 5), ...(res.conflicts ?? []).slice(0, 5));
      for (const r of plain) seenIds.push(String(r[src.idColumn]));
      after = rows[rows.length - 1][src.idColumn];
      if (rows.length < BATCH) break;
    }
    return { fingerprint, seenIds, totals, errorSamples };
  } finally {
    await reader.close();
  }
}
