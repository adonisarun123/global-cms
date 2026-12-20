#!/usr/bin/env node
// Controlled engine migration (architecture §5, EXT-17): MySQL <-> PostgreSQL.
//
//   node scripts/engine-migrate.mjs --source-env source.env --target-env target.env [--workdir ./migration]
//
// Each env file holds DATABASE_* (and APP_KEYS etc.) for one installation. The
// script:
//   1. exports content, media binaries and configuration from the source with
//      Strapi's engine-neutral data transfer (no SQL dumps between engines),
//   2. imports into the (empty or disposable) target, which creates its schema,
//   3. compares row counts of every content table on both sides and fails if
//      anything differs.
// Admin users and API tokens are not transferred by design: recreate them on the
// target (see docs/operations.md). Site delivery keys are kept (stored hashed).
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cmsDir = path.join(root, 'apps/cms');
const require = createRequire(path.join(cmsDir, 'package.json'));

export function readEnvFile(file) {
  const out = {};
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m) out[m[1]] = m[2].replace(/^"(.*)"$/, '$1');
  }
  return out;
}

const strapiBin = [path.join(cmsDir, 'node_modules/@strapi/strapi/bin/strapi.js'), path.join(root, 'node_modules/@strapi/strapi/bin/strapi.js')].find((f) => fs.existsSync(f));

function strapi(args, env) {
  const r = spawnSync(process.execPath, [strapiBin, ...args], {
    cwd: cmsDir,
    env: { ...process.env, ...env, GCMS_SCHEDULER: 'off', STRAPI_TELEMETRY_DISABLED: 'true', NODE_ENV: 'production' },
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.status !== 0) throw new Error(`strapi ${args[0]} failed (exit ${r.status}):\n${(r.stdout ?? '').slice(-2000)}\n${(r.stderr ?? '').slice(-2000)}`);
  return r.stdout;
}

const CONTENT_TABLE = /^(gcms_|pages|articles|organizations|sites|destinations|data_sources|files|upload_folders|i18n_locale|components_)/;

async function connect(env) {
  if (env.DATABASE_CLIENT === 'mysql') {
    const mysql = require('mysql2/promise');
    const c = await mysql.createConnection({ host: env.DATABASE_HOST, port: Number(env.DATABASE_PORT ?? 3306), user: env.DATABASE_USERNAME, password: env.DATABASE_PASSWORD, database: env.DATABASE_NAME, allowPublicKeyRetrieval: env.DATABASE_ALLOW_PUBLIC_KEY_RETRIEVAL === 'true' });
    return {
      tables: async () => (await c.query('SELECT table_name AS t FROM information_schema.tables WHERE table_schema = DATABASE()'))[0].map((r) => r.t ?? r.T ?? r.TABLE_NAME),
      count: async (t) => Number((await c.query(`SELECT COUNT(*) AS n FROM \`${t}\``))[0][0].n),
      close: () => c.end(),
    };
  }
  const { Client } = require('pg');
  const c = new Client({ host: env.DATABASE_HOST, port: Number(env.DATABASE_PORT ?? 5432), user: env.DATABASE_USERNAME, password: env.DATABASE_PASSWORD, database: env.DATABASE_NAME });
  await c.connect();
  const schema = env.DATABASE_SCHEMA ?? 'public';
  return {
    tables: async () => (await c.query('SELECT table_name AS t FROM information_schema.tables WHERE table_schema = $1', [schema])).rows.map((r) => r.t),
    count: async (t) => Number((await c.query(`SELECT COUNT(*) AS n FROM "${schema}"."${t}"`)).rows[0].n),
    close: () => c.end(),
  };
}

export async function compareCounts(sourceEnv, targetEnv) {
  const a = await connect(sourceEnv);
  const b = await connect(targetEnv);
  try {
    const ta = new Set((await a.tables()).filter((t) => CONTENT_TABLE.test(t)));
    const tb = new Set((await b.tables()).filter((t) => CONTENT_TABLE.test(t)));
    const rows = [];
    for (const t of [...new Set([...ta, ...tb])].sort()) {
      const na = ta.has(t) ? await a.count(t) : null;
      const nb = tb.has(t) ? await b.count(t) : null;
      rows.push({ table: t, source: na, target: nb, ok: na === nb });
    }
    return rows;
  } finally {
    await a.close();
    await b.close();
  }
}

export async function migrate({ sourceEnv, targetEnv, workdir, beforeImport }) {
  fs.mkdirSync(workdir, { recursive: true });
  const base = path.join(workdir, `gcms-${sourceEnv.DATABASE_CLIENT}-to-${targetEnv.DATABASE_CLIENT}-${Date.now()}`);
  strapi(['export', '--no-encrypt', '--no-compress', '-f', base], sourceEnv);
  const file = `${base}.tar`;
  if (!fs.existsSync(file)) throw new Error(`export did not produce ${file}`);
  if (beforeImport) await beforeImport(file);
  strapi(['import', '-f', file, '--force'], targetEnv);
  const report = await compareCounts(sourceEnv, targetEnv);
  return { file, report, ok: report.every((r) => r.ok) };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const arg = (n) => {
    const i = process.argv.indexOf(n);
    return i > 0 ? process.argv[i + 1] : undefined;
  };
  const s = arg('--source-env');
  const t = arg('--target-env');
  if (!s || !t) {
    console.error('Usage: node scripts/engine-migrate.mjs --source-env source.env --target-env target.env [--workdir dir]');
    process.exit(2);
  }
  const res = await migrate({ sourceEnv: readEnvFile(s), targetEnv: readEnvFile(t), workdir: arg('--workdir') ?? path.join(root, 'migration') });
  console.table(res.report);
  console.log(res.ok ? `Migration verified. Archive: ${res.file}` : 'Row counts differ: do not switch traffic to the target.');
  process.exit(res.ok ? 0 : 1);
}
