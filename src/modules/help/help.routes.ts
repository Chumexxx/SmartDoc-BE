import { Router } from 'express';
import { z } from 'zod';
import { Prisma, type HelpArticle } from '@prisma/client';
import { prisma } from '../../core/database/prisma.js';
import { defineRoute, idParam, okResponse } from '../../core/http/define-route.js';
import { conflict, notFound } from '../../core/errors/app-error.js';
import { audit } from '../audit/audit.service.js';
import { HELP_CATEGORIES } from '../support/support.config.js';

/**
 * Help centre. Reading is public (no account needed). Search is Postgres full text over title, summary and body,
 * with a prefix fallback so partial words still find something. Every search is counted (query text only, no user),
 * so admins can see what people looked for and didn't find.
 */
export const helpRouter = Router();
const M = '/help';
const tags = ['Help centre'];

const audienceEnum = z.enum(['EVERYONE', 'PATIENT', 'DOCTOR', 'HOSPITAL']);
const categoryKey = z.enum(HELP_CATEGORIES.map((c) => c.key) as [string, ...string[]]);

const cardDto = z.object({ id: z.string(), slug: z.string(), title: z.string(), summary: z.string(), category: z.string(), audiences: z.array(audienceEnum), featured: z.boolean(), updatedAt: z.string() });
const articleDto = cardDto.extend({ body: z.string(), helpfulPct: z.number().nullable(), related: z.array(cardDto) });

const toCard = (a: HelpArticle) => ({ id: a.id, slug: a.slug, title: a.title, summary: a.summary, category: a.category, audiences: a.audiences, featured: a.featured, updatedAt: a.updatedAt.toISOString() });
const audienceFilter = (audience?: string) => (audience && audience !== 'EVERYONE' ? { audiences: { hasSome: ['EVERYONE', audience] as ('EVERYONE' | 'PATIENT' | 'DOCTOR' | 'HOSPITAL')[] } } : {});

/** Full-text search with ranking; falls back to prefix matching on titles for very short or partial queries. */
async function searchArticles(q: string, audience: string | undefined, limit: number) {
  const words = q.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter((w) => w.length > 1).slice(0, 8);
  if (!words.length) return [];
  const tsquery = words.map((w) => `${w}:*`).join(' & ');
  const aud = audience && audience !== 'EVERYONE' ? Prisma.sql`AND ("audiences" && ARRAY['EVERYONE', ${audience}]::"HelpAudience"[])` : Prisma.empty;
  const ids = await prisma.$queryRaw<{ id: string }[]>(Prisma.sql`
    SELECT id FROM "HelpArticle"
    WHERE status = 'PUBLISHED' ${aud} AND "searchVector" @@ to_tsquery('simple', ${tsquery})
    ORDER BY ts_rank("searchVector", to_tsquery('simple', ${tsquery})) DESC, views DESC
    LIMIT ${limit}`);
  let rows = ids.length ? await prisma.helpArticle.findMany({ where: { id: { in: ids.map((i) => i.id) } } }) : [];
  if (!rows.length) {
    rows = await prisma.helpArticle.findMany({ where: { status: 'PUBLISHED', ...audienceFilter(audience), OR: words.map((w) => ({ title: { contains: w, mode: 'insensitive' as const } })) }, take: limit });
  }
  const order = new Map(ids.map((i, n) => [i.id, n]));
  return rows.sort((a, b) => (order.get(a.id) ?? 99) - (order.get(b.id) ?? 99));
}

defineRoute(helpRouter, M, {
  method: 'get',
  path: '',
  summary: 'Help centre home: categories with article counts, featured and most-read articles',
  tags,
  public: true,
  query: z.object({ audience: audienceEnum.optional() }),
  response: z.object({
    categories: z.array(z.object({ key: z.string(), label: z.string(), description: z.string(), articles: z.number() })),
    featured: z.array(cardDto),
    popular: z.array(cardDto),
  }),
  handler: async ({ query }) => {
    const where = { status: 'PUBLISHED' as const, ...audienceFilter(query.audience) };
    const [counts, featured, popular] = await Promise.all([
      prisma.helpArticle.groupBy({ by: ['category'], where, _count: true }),
      prisma.helpArticle.findMany({ where: { ...where, featured: true }, orderBy: { sortOrder: 'asc' }, take: 6 }),
      prisma.helpArticle.findMany({ where, orderBy: { views: 'desc' }, take: 6 }),
    ]);
    return {
      categories: HELP_CATEGORIES.map((c) => ({ ...c, articles: counts.find((x) => x.category === c.key)?._count ?? 0 })).filter((c) => c.articles > 0),
      featured: featured.map(toCard),
      popular: popular.map(toCard),
    };
  },
});

defineRoute(helpRouter, M, {
  method: 'get',
  path: '/articles',
  summary: 'Search or browse published articles',
  tags,
  public: true,
  query: z.object({ q: z.string().trim().max(200).optional(), category: categoryKey.optional(), audience: audienceEnum.optional(), limit: z.coerce.number().int().min(1).max(50).default(20), track: z.enum(['0', '1']).default('1') }),
  response: z.array(cardDto),
  handler: async ({ query }) => {
    if (query.q) {
      const rows = (await searchArticles(query.q, query.audience, query.limit)).filter((a) => !query.category || a.category === query.category);
      if (query.track === '1' && query.q.length >= 3) await prisma.helpSearch.create({ data: { query: query.q.toLowerCase().slice(0, 200), results: rows.length } });
      return rows.map(toCard);
    }
    const rows = await prisma.helpArticle.findMany({ where: { status: 'PUBLISHED', ...audienceFilter(query.audience), ...(query.category ? { category: query.category } : {}) }, orderBy: [{ sortOrder: 'asc' }, { title: 'asc' }], take: query.limit });
    return rows.map(toCard);
  },
});

defineRoute(helpRouter, M, {
  method: 'get',
  path: '/articles/:slug',
  summary: 'Read an article (counts a view)',
  tags,
  public: true,
  params: z.object({ slug: z.string().max(120) }),
  response: articleDto,
  handler: async ({ params }) => {
    const a = await prisma.helpArticle.findFirst({ where: { slug: params.slug, status: 'PUBLISHED' } });
    if (!a) throw notFound('Article');
    await prisma.helpArticle.update({ where: { id: a.id }, data: { views: { increment: 1 } } });
    const related = await prisma.helpArticle.findMany({ where: { status: 'PUBLISHED', category: a.category, id: { not: a.id } }, orderBy: { views: 'desc' }, take: 4 });
    const votes = a.helpfulYes + a.helpfulNo;
    return { ...toCard(a), body: a.body, helpfulPct: votes ? Math.round((a.helpfulYes / votes) * 100) : null, related: related.map(toCard) };
  },
});

defineRoute(helpRouter, M, {
  method: 'post',
  path: '/articles/:slug/feedback',
  summary: 'Was this article helpful? (optional comment when it wasn’t)',
  tags,
  public: true,
  params: z.object({ slug: z.string().max(120) }),
  body: z.object({ helpful: z.boolean(), comment: z.string().trim().max(1000).optional() }),
  response: okResponse,
  handler: async ({ params, body }) => {
    const a = await prisma.helpArticle.findFirst({ where: { slug: params.slug, status: 'PUBLISHED' } });
    if (!a) throw notFound('Article');
    await prisma.$transaction([
      prisma.helpArticleFeedback.create({ data: { articleId: a.id, helpful: body.helpful, comment: body.comment || null } }),
      prisma.helpArticle.update({ where: { id: a.id }, data: body.helpful ? { helpfulYes: { increment: 1 } } : { helpfulNo: { increment: 1 } } }),
    ]);
    return { ok: true as const };
  },
});

// ─── Admin: write and measure articles ─────────────────────────────────────

export const helpAdminRouter = Router();
const A = '/admin/help';
const base = { tags: ['Admin help centre'], admin: true as const, permissions: ['admin:support:manage' as const] };
const adminArticle = articleDto.omit({ related: true, helpfulPct: true }).extend({
  status: z.enum(['DRAFT', 'PUBLISHED']),
  sortOrder: z.number(),
  views: z.number(),
  helpfulYes: z.number(),
  helpfulNo: z.number(),
  publishedAt: z.string().nullable(),
});
const toAdmin = (a: HelpArticle) => ({ ...toCard(a), body: a.body, status: a.status, sortOrder: a.sortOrder, views: a.views, helpfulYes: a.helpfulYes, helpfulNo: a.helpfulNo, publishedAt: a.publishedAt?.toISOString() ?? null });
const articleInput = z.object({
  slug: z.string().trim().toLowerCase().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Use lowercase words separated by hyphens').max(120),
  title: z.string().trim().min(3).max(160),
  summary: z.string().trim().min(3).max(300),
  body: z.string().trim().min(10).max(30_000),
  category: categoryKey,
  audiences: z.array(audienceEnum).min(1),
  status: z.enum(['DRAFT', 'PUBLISHED']).default('DRAFT'),
  featured: z.boolean().default(false),
  sortOrder: z.number().int().min(0).max(1000).default(0),
});

defineRoute(helpAdminRouter, A, {
  ...base,
  method: 'get',
  path: '/articles',
  summary: 'All articles including drafts, with views and helpfulness',
  query: z.object({ status: z.enum(['DRAFT', 'PUBLISHED']).optional(), category: categoryKey.optional(), q: z.string().trim().max(100).optional() }),
  response: z.array(adminArticle),
  handler: async ({ query }) => {
    const rows = await prisma.helpArticle.findMany({
      where: { ...(query.status ? { status: query.status } : {}), ...(query.category ? { category: query.category } : {}), ...(query.q ? { OR: [{ title: { contains: query.q, mode: 'insensitive' } }, { slug: { contains: query.q } }] } : {}) },
      orderBy: [{ category: 'asc' }, { sortOrder: 'asc' }, { title: 'asc' }],
    });
    return rows.map(toAdmin);
  },
});

defineRoute(helpAdminRouter, A, {
  ...base,
  method: 'get',
  path: '/articles/:id',
  summary: 'One article for editing, with recent reader comments',
  params: idParam,
  response: adminArticle.extend({ comments: z.array(z.object({ helpful: z.boolean(), comment: z.string(), createdAt: z.string() })) }),
  handler: async ({ params }) => {
    const a = await prisma.helpArticle.findUnique({ where: { id: params.id }, include: { feedback: { where: { comment: { not: null } }, orderBy: { createdAt: 'desc' }, take: 50 } } });
    if (!a) throw notFound('Article');
    return { ...toAdmin(a), comments: a.feedback.map((f) => ({ helpful: f.helpful, comment: f.comment!, createdAt: f.createdAt.toISOString() })) };
  },
});

defineRoute(helpAdminRouter, A, {
  ...base,
  method: 'post',
  path: '/articles',
  summary: 'Write an article',
  body: articleInput,
  status: 201,
  response: adminArticle,
  handler: async ({ auth, body, req }) => {
    if (await prisma.helpArticle.findUnique({ where: { slug: body.slug } })) throw conflict('An article already uses that address');
    const a = await prisma.helpArticle.create({ data: { ...body, updatedById: auth.userId, publishedAt: body.status === 'PUBLISHED' ? new Date() : null } });
    await audit(req, { action: 'admin.help.create', resourceType: 'help_article', resourceId: a.id, metadata: { status: a.status } });
    return toAdmin(a);
  },
});

defineRoute(helpAdminRouter, A, {
  ...base,
  method: 'patch',
  path: '/articles/:id',
  summary: 'Edit, publish or unpublish an article',
  params: idParam,
  body: articleInput.partial(),
  response: adminArticle,
  handler: async ({ auth, params, body, req }) => {
    const before = await prisma.helpArticle.findUnique({ where: { id: params.id } });
    if (!before) throw notFound('Article');
    if (body.slug && body.slug !== before.slug && (await prisma.helpArticle.findUnique({ where: { slug: body.slug } }))) throw conflict('An article already uses that address');
    const a = await prisma.helpArticle.update({
      where: { id: params.id },
      data: { ...body, updatedById: auth.userId, ...(body.status === 'PUBLISHED' && before.status !== 'PUBLISHED' ? { publishedAt: new Date() } : {}) },
    });
    await audit(req, { action: 'admin.help.update', resourceType: 'help_article', resourceId: a.id, metadata: { status: a.status, fields: Object.keys(body) } });
    return toAdmin(a);
  },
});

defineRoute(helpAdminRouter, A, {
  ...base,
  method: 'delete',
  path: '/articles/:id',
  summary: 'Delete an article',
  params: idParam,
  response: okResponse,
  handler: async ({ params, req }) => {
    await prisma.helpArticle.delete({ where: { id: params.id } }).catch(() => { throw notFound('Article'); });
    await audit(req, { action: 'admin.help.delete', resourceType: 'help_article', resourceId: params.id });
    return { ok: true as const };
  },
});

defineRoute(helpAdminRouter, A, {
  ...base,
  method: 'get',
  path: '/insights',
  summary: 'What people search for and don’t find, and which articles aren’t helping (last 30 days)',
  response: z.object({
    searches: z.number(),
    zeroResultRatePct: z.number().nullable(),
    topSearches: z.array(z.object({ query: z.string(), count: z.number(), avgResults: z.number() })),
    noResults: z.array(z.object({ query: z.string(), count: z.number() })),
    leastHelpful: z.array(z.object({ id: z.string(), title: z.string(), views: z.number(), helpfulPct: z.number(), votes: z.number() })),
    mostRead: z.array(z.object({ id: z.string(), title: z.string(), views: z.number() })),
  }),
  handler: async () => {
    const since = new Date(Date.now() - 30 * 86400_000);
    const [total, zero, top, none, articles] = await Promise.all([
      prisma.helpSearch.count({ where: { createdAt: { gte: since } } }),
      prisma.helpSearch.count({ where: { createdAt: { gte: since }, results: 0 } }),
      prisma.helpSearch.groupBy({ by: ['query'], where: { createdAt: { gte: since } }, _count: true, _avg: { results: true }, orderBy: { _count: { query: 'desc' } }, take: 15 }),
      prisma.helpSearch.groupBy({ by: ['query'], where: { createdAt: { gte: since }, results: 0 }, _count: true, orderBy: { _count: { query: 'desc' } }, take: 15 }),
      prisma.helpArticle.findMany({ where: { status: 'PUBLISHED' }, select: { id: true, title: true, views: true, helpfulYes: true, helpfulNo: true } }),
    ]);
    const voted = articles.filter((a) => a.helpfulYes + a.helpfulNo >= 3).map((a) => ({ id: a.id, title: a.title, views: a.views, votes: a.helpfulYes + a.helpfulNo, helpfulPct: Math.round((a.helpfulYes / (a.helpfulYes + a.helpfulNo)) * 100) }));
    return {
      searches: total,
      zeroResultRatePct: total ? Math.round((zero / total) * 1000) / 10 : null,
      topSearches: top.map((t) => ({ query: t.query, count: t._count, avgResults: Math.round((t._avg.results ?? 0) * 10) / 10 })),
      noResults: none.map((n) => ({ query: n.query, count: n._count })),
      leastHelpful: voted.sort((a, b) => a.helpfulPct - b.helpfulPct).slice(0, 10),
      mostRead: [...articles].sort((a, b) => b.views - a.views).slice(0, 10).map((a) => ({ id: a.id, title: a.title, views: a.views })),
    };
  },
});
