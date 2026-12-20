import { PUBLISHABLE } from './constants';
import { statusForDocument, retry } from './publishing';
import { approvalsFor, canAccess, decide, draftRevision, listRevisions, requestReview, rollback, APPROVE_ACTION, APPROVAL_UID } from './review';

/**
 * Admin-panel API (admin JWT auth, mounted under /gcms). Used by the
 * "Publishing" side panel on the content edit screen. Every call checks that the
 * signed-in admin may access the content's organization.
 */
const s = () => (globalThis as any).strapi as any;
const TYPES: Record<string, string> = { page: 'api::page.page', article: 'api::article.article', 'api::page.page': 'api::page.page', 'api::article.article': 'api::article.article' };

function errorBody(ctx: any, err: any) {
  const map: Record<string, number> = { NotFoundError: 404, ForbiddenError: 403, ValidationError: 400, ApplicationError: 409 };
  ctx.status = map[err?.name] ?? 500;
  ctx.body = { error: { status: ctx.status, name: err?.name ?? 'Error', message: ctx.status === 500 ? 'Internal error' : err?.message } };
  if (ctx.status === 500) s().log.error(err);
}

const guard =
  (fn: (ctx: any, uid: string) => Promise<any>) =>
  async (ctx: any) => {
    try {
      const uid = TYPES[ctx.params.type];
      if (!uid || !PUBLISHABLE[uid]) return errorBody(ctx, { name: 'ValidationError', message: 'Unknown content type' });
      if (!(await canAccess(ctx.state.user, uid, ctx.params.id))) return errorBody(ctx, { name: 'ForbiddenError', message: 'Not allowed for this organization' });
      ctx.body = { data: await fn(ctx, uid) };
    } catch (err) {
      errorBody(ctx, err);
    }
  };

const canApprove = (ctx: any) => !!ctx.state.userAbility?.can(APPROVE_ACTION);

export function registerAdminRoutes(strapi: any) {
  const cfg = { policies: ['admin::isAuthenticatedAdmin'] };
  strapi.server.routes({
    type: 'admin',
    prefix: '/gcms',
    routes: [
      {
        method: 'GET',
        path: '/content/:type/:id',
        config: cfg,
        handler: guard(async (ctx, uid) => {
          const locale = String(ctx.query.locale ?? 'en');
          const d = await draftRevision(uid, ctx.params.id, locale);
          return {
            locale,
            draftRevision: d?.revision ?? null,
            requireApproval: !!d?.site?.requireApproval,
            approvalsRequired: d?.site?.approvalsRequired ?? 1,
            canApprove: canApprove(ctx),
            userId: ctx.state.user.id,
            publications: (await statusForDocument(uid, ctx.params.id)).filter((p: any) => p.locale === locale),
            approvals: await approvalsFor(uid, ctx.params.id, locale),
            revisions: await listRevisions(uid, ctx.params.id, locale),
          };
        }),
      },
      {
        method: 'POST',
        path: '/content/:type/:id/request-review',
        config: cfg,
        handler: guard(async (ctx, uid) => {
          const b = ctx.request.body ?? {};
          return requestReview(uid, ctx.params.id, String(b.locale ?? 'en'), ctx.state.user.id, b.note);
        }),
      },
      {
        method: 'POST',
        path: '/content/:type/:id/rollback',
        config: cfg,
        handler: guard(async (ctx, uid) => {
          const b = ctx.request.body ?? {};
          return rollback(uid, ctx.params.id, String(b.locale ?? 'en'), String(b.revision ?? ''), ctx.state.user.id);
        }),
      },
      {
        method: 'POST',
        path: '/approvals/:approvalId/decide',
        config: cfg,
        handler: async (ctx: any) => {
          try {
            const a = await s().db.query(APPROVAL_UID).findOne({ where: { documentId: ctx.params.approvalId } });
            if (!a) return errorBody(ctx, { name: 'NotFoundError', message: 'Approval not found' });
            if (!(await canAccess(ctx.state.user, a.contentUid, a.contentDocumentId))) return errorBody(ctx, { name: 'ForbiddenError', message: 'Not allowed for this organization' });
            if (!canApprove(ctx)) return errorBody(ctx, { name: 'ForbiddenError', message: 'Your role does not include "Approve content".' });
            const b = ctx.request.body ?? {};
            const decision = b.decision === 'reject' ? 'reject' : b.decision === 'approve' ? 'approve' : null;
            if (!decision) return errorBody(ctx, { name: 'ValidationError', message: 'decision must be approve or reject' });
            ctx.body = { data: await decide(ctx.params.approvalId, ctx.state.user, decision, b.comment) };
          } catch (err) {
            errorBody(ctx, err);
          }
        },
      },
      {
        method: 'POST',
        path: '/publications/:pubId/retry',
        config: cfg,
        handler: async (ctx: any) => {
          try {
            const pub = await s().db.query('api::publication.publication').findOne({ where: { documentId: ctx.params.pubId } });
            if (!pub) return errorBody(ctx, { name: 'NotFoundError', message: 'Publication not found' });
            if (!(await canAccess(ctx.state.user, pub.contentUid, pub.contentDocumentId))) return errorBody(ctx, { name: 'ForbiddenError', message: 'Not allowed' });
            const created = await retry(ctx.params.pubId);
            ctx.body = { data: { publicationId: created?.documentId, generation: created?.generation } };
          } catch (err: any) {
            errorBody(ctx, { name: 'ApplicationError', message: err?.message });
          }
        },
      },
    ],
  });
}

export async function registerApproveAction(strapi: any) {
  await strapi.admin.services.permission.actionProvider.registerMany([
    { section: 'settings', category: 'Global CMS', subCategory: 'Publishing', displayName: 'Approve content for publishing', uid: 'gcms-approve' },
  ]);
}
