import type { HelpStatus } from '@prisma/client';
import { conflict, notFound } from '../errors/app-error.js';
import { helpRepository as repo } from '../repositories/help.repository.js';
import { HELP_CATEGORIES, helpfulPct, type HelpAudience } from '../models/help.model.js';
import { toAdminArticle, toHelpCard } from '../dtos/help.dto.js';
import type { RequestMeta } from '../models/request.model.js';
import { audit } from './audit.service.js';

/**
 * Help centre. Reading is public. Search is full text over title, summary and body with a prefix fallback so partial
 * words still find something. Every search is counted (query text only, no user) so admins can see what people looked
 * for and didn't find.
 */
export const helpService = {
  async home(audience?: HelpAudience) {
    const [counts, featured, popular] = await Promise.all([repo.countByCategory(audience), repo.featured(audience), repo.popular(audience)]);
    return {
      categories: HELP_CATEGORIES.map((c) => ({ ...c, articles: counts.find((x) => x.category === c.key)?._count ?? 0 })).filter((c) => c.articles > 0),
      featured: featured.map(toHelpCard),
      popular: popular.map(toHelpCard),
    };
  },

  async search(q: string, opts: { audience?: HelpAudience; category?: string; limit: number; track: boolean }) {
    const words = q.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter((w) => w.length > 1).slice(0, 8);
    let rows: Awaited<ReturnType<typeof repo.byIds>> = [];
    if (words.length) {
      const ids = await repo.fullText(words.map((w) => `${w}:*`).join(' & '), opts.audience, opts.limit);
      const order = new Map(ids.map((id, n) => [id, n]));
      rows = ids.length ? (await repo.byIds(ids)).sort((a, b) => (order.get(a.id) ?? 99) - (order.get(b.id) ?? 99)) : await repo.titleContainsAny(words, opts.audience, opts.limit);
    }
    if (opts.category) rows = rows.filter((a) => a.category === opts.category);
    if (opts.track && q.length >= 3) await repo.logSearch(q.toLowerCase().slice(0, 200), rows.length);
    return rows;
  },

  browse: (filter: { audience?: HelpAudience; category?: string }, limit: number) => repo.browse(filter, limit),

  /** Article cards: full-text search when there's a query, otherwise a browse by section / audience. */
  async articles(q: { q?: string; category?: string; audience?: HelpAudience; limit: number; track: '0' | '1' }) {
    const rows = q.q ? await this.search(q.q, { ...q, track: q.track === '1' }) : await this.browse(q, q.limit);
    return rows.map(toHelpCard);
  },

  /** Reading an article counts a view and suggests related ones from the same section. */
  async read(slug: string) {
    const a = await repo.publishedBySlug(slug);
    if (!a) throw notFound('Article');
    await repo.countView(a.id);
    const related = await repo.related(a.category, a.id);
    return { ...toHelpCard(a), body: a.body, helpfulPct: helpfulPct(a), related: related.map(toHelpCard) };
  },

  async feedback(slug: string, helpful: boolean, comment?: string) {
    const a = await repo.publishedBySlug(slug);
    if (!a) throw notFound('Article');
    await repo.recordFeedback(a.id, helpful, comment || null);
    return { ok: true as const };
  },

  // ─── Writing articles (admins) ───

  list: async (filter: { status?: HelpStatus; category?: string; q?: string }) => (await repo.all(filter)).map(toAdminArticle),

  async get(id: string) {
    const a = await repo.withComments(id);
    if (!a) throw notFound('Article');
    return { ...toAdminArticle(a), comments: a.feedback.map((f) => ({ helpful: f.helpful, comment: f.comment!, createdAt: f.createdAt.toISOString() })) };
  },

  async create(meta: RequestMeta, authorId: string, input: { slug: string; title: string; summary: string; body: string; category: string; audiences: HelpAudience[]; status: HelpStatus; featured: boolean; sortOrder: number }) {
    if (await repo.bySlug(input.slug)) throw conflict('An article already uses that address');
    const a = await repo.create({ ...input, updatedById: authorId, publishedAt: input.status === 'PUBLISHED' ? new Date() : null });
    await audit(meta, { action: 'admin.help.create', resourceType: 'help_article', resourceId: a.id, metadata: { status: a.status } });
    return toAdminArticle(a);
  },

  async update(meta: RequestMeta, authorId: string, id: string, input: Partial<{ slug: string; title: string; summary: string; body: string; category: string; audiences: HelpAudience[]; status: HelpStatus; featured: boolean; sortOrder: number }>) {
    const before = await repo.byId(id);
    if (!before) throw notFound('Article');
    if (input.slug && input.slug !== before.slug && (await repo.bySlug(input.slug))) throw conflict('An article already uses that address');
    const a = await repo.update(id, { ...input, updatedById: authorId, ...(input.status === 'PUBLISHED' && before.status !== 'PUBLISHED' ? { publishedAt: new Date() } : {}) });
    await audit(meta, { action: 'admin.help.update', resourceType: 'help_article', resourceId: a.id, metadata: { status: a.status, fields: Object.keys(input) } });
    return toAdminArticle(a);
  },

  async remove(meta: RequestMeta, id: string) {
    await repo.delete(id).catch(() => { throw notFound('Article'); });
    await audit(meta, { action: 'admin.help.delete', resourceType: 'help_article', resourceId: id });
    return { ok: true as const };
  },

  /** What people search for and don't find, and which articles aren't helping (last 30 days). */
  async insights() {
    const [[total, zero, top, none], articles] = await Promise.all([repo.searchStats(new Date(Date.now() - 30 * 86400_000)), repo.publishedStats()]);
    const voted = articles
      .filter((a) => a.helpfulYes + a.helpfulNo >= 3)
      .map((a) => ({ id: a.id, title: a.title, views: a.views, votes: a.helpfulYes + a.helpfulNo, helpfulPct: Math.round((a.helpfulYes / (a.helpfulYes + a.helpfulNo)) * 100) }));
    return {
      searches: total,
      zeroResultRatePct: total ? Math.round((zero / total) * 1000) / 10 : null,
      topSearches: top.map((t) => ({ query: t.query, count: t._count, avgResults: Math.round((t._avg.results ?? 0) * 10) / 10 })),
      noResults: none.map((n) => ({ query: n.query, count: n._count })),
      leastHelpful: voted.sort((a, b) => a.helpfulPct - b.helpfulPct).slice(0, 10),
      mostRead: [...articles].sort((a, b) => b.views - a.views).slice(0, 10).map((a) => ({ id: a.id, title: a.title, views: a.views })),
    };
  },
};
