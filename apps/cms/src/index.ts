import { defineApp } from '@strapi/strapi';
import { registerDocumentMiddleware } from './platform/middleware';
import { ensureIndexes, tick } from './platform/publishing';
import { closeQueue } from './platform/queue';
import { scheduleDueImports } from './platform/imports';
import { dispatchWritebacks } from './platform/writeback';
import { registerAdminRoutes, registerApproveAction } from './platform/admin-routes';
import { registerMetrics } from './platform/metrics';

let timer: NodeJS.Timeout | null = null;

async function ensureLocales(strapi: any) {
  const wanted = (process.env.GCMS_LOCALES ?? 'en').split(',').map((l) => l.trim()).filter(Boolean);
  const svc = strapi.plugin('i18n').service('locales');
  const existing: string[] = (await svc.find()).map((l: any) => l.code);
  for (const code of wanted) {
    if (!existing.includes(code)) {
      await svc.create({ code, name: code });
      strapi.log.info(`[platform] created locale ${code}`);
    }
  }
}

async function registerConditions(strapi: any) {
  // Admin RBAC: restrict editors to the organizations they belong to (Organization.editors).
  await strapi.admin.services.permission.conditionProvider.registerMany([
    {
      displayName: 'Content of my organizations',
      name: 'gcms-org-content',
      category: 'Global CMS',
      handler: (user: any) => ({ 'site.organization.editors.id': { $eq: user.id } }),
    },
    {
      displayName: 'Sites of my organizations',
      name: 'gcms-org-site',
      category: 'Global CMS',
      handler: (user: any) => ({ 'organization.editors.id': { $eq: user.id } }),
    },
    {
      displayName: 'Destinations of my organizations',
      name: 'gcms-org-destination',
      category: 'Global CMS',
      handler: (user: any) => ({ 'site.organization.editors.id': { $eq: user.id } }),
    },
  ]);
}

export default defineApp({
  async register({ strapi }) {
    const client = strapi.config.get('database.connection.client');
    if (!['mysql', 'postgres'].includes(String(client))) {
      throw new Error(`Global CMS supports MySQL and PostgreSQL only (DATABASE_CLIENT=${client}).`);
    }
    registerDocumentMiddleware(strapi);
    registerAdminRoutes(strapi);
    registerMetrics(strapi);
    await registerApproveAction(strapi);
  },

  async bootstrap({ strapi }) {
    await ensureIndexes();
    await ensureLocales(strapi);
    await registerConditions(strapi);

    if (process.env.GCMS_SCHEDULER !== 'off') {
      const interval = Number(process.env.GCMS_SCHEDULER_INTERVAL_MS ?? 3000);
      let running = false;
      let n = 0;
      timer = setInterval(async () => {
        if (running) return;
        running = true;
        try {
          await tick({ repair: n++ % 20 === 0 });
          await scheduleDueImports();
          await dispatchWritebacks();
        } catch (err: any) {
          strapi.log.warn(`[publishing] scheduler tick failed: ${err?.message}`);
        } finally {
          running = false;
        }
      }, interval);
    }
    strapi.log.info(`[platform] Global CMS ready on ${strapi.config.get('database.connection.client')}`);
  },

  async destroy() {
    if (timer) clearInterval(timer);
    await closeQueue();
  },
});
