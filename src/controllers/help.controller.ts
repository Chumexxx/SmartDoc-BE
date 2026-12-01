import type { CtxOf, PublicCtxOf, ResOf } from '../routes/define-route.js';
import { audit } from '../services/audit.service.js';
import { helpService as svc } from '../services/help.service.js';
import { helpfulPct } from '../models/help.model.js';
import {
  toAdminArticle,
  toHelpCard,
  type adminCreateArticle,
  type adminDeleteArticle,
  type adminGetArticle,
  type adminListArticles,
  type adminUpdateArticle,
  type helpArticle,
  type helpArticles,
  type helpFeedback,
  type helpHome,
  type helpInsights,
} from '../dtos/help.dto.js';

export const helpController = {
  async home({ query }: PublicCtxOf<typeof helpHome>): Promise<ResOf<typeof helpHome>> {
    const h = await svc.home(query.audience);
    return { categories: h.categories, featured: h.featured.map(toHelpCard), popular: h.popular.map(toHelpCard) };
  },

  async articles({ query }: PublicCtxOf<typeof helpArticles>): Promise<ResOf<typeof helpArticles>> {
    const rows = query.q ? await svc.search(query.q, { ...query, track: query.track === '1' }) : await svc.browse(query, query.limit);
    return rows.map(toHelpCard);
  },

  async article({ params }: PublicCtxOf<typeof helpArticle>): Promise<ResOf<typeof helpArticle>> {
    const { article: a, related } = await svc.read(params.slug);
    return { ...toHelpCard(a), body: a.body, helpfulPct: helpfulPct(a), related: related.map(toHelpCard) };
  },

  async feedback({ params, body }: PublicCtxOf<typeof helpFeedback>): Promise<ResOf<typeof helpFeedback>> {
    await svc.feedback(params.slug, body.helpful, body.comment);
    return { ok: true };
  },

  // ─── Admin ───

  list: async ({ query }: CtxOf<typeof adminListArticles>): Promise<ResOf<typeof adminListArticles>> => (await svc.list(query)).map(toAdminArticle),

  async get({ params }: CtxOf<typeof adminGetArticle>): Promise<ResOf<typeof adminGetArticle>> {
    const a = await svc.get(params.id);
    return { ...toAdminArticle(a), comments: a.feedback.map((f) => ({ helpful: f.helpful, comment: f.comment!, createdAt: f.createdAt.toISOString() })) };
  },

  async create({ auth, body, req }: CtxOf<typeof adminCreateArticle>): Promise<ResOf<typeof adminCreateArticle>> {
    const a = await svc.create(auth.userId, body);
    await audit(req, { action: 'admin.help.create', resourceType: 'help_article', resourceId: a.id, metadata: { status: a.status } });
    return toAdminArticle(a);
  },

  async update({ auth, params, body, req }: CtxOf<typeof adminUpdateArticle>): Promise<ResOf<typeof adminUpdateArticle>> {
    const a = await svc.update(auth.userId, params.id, body);
    await audit(req, { action: 'admin.help.update', resourceType: 'help_article', resourceId: a.id, metadata: { status: a.status, fields: Object.keys(body) } });
    return toAdminArticle(a);
  },

  async remove({ params, req }: CtxOf<typeof adminDeleteArticle>): Promise<ResOf<typeof adminDeleteArticle>> {
    await svc.remove(params.id);
    await audit(req, { action: 'admin.help.delete', resourceType: 'help_article', resourceId: params.id });
    return { ok: true };
  },

  insights: (): Promise<ResOf<typeof helpInsights>> => svc.insights(),
};
