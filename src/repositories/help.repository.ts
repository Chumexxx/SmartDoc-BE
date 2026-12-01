import { Prisma, type HelpStatus } from '@prisma/client';
import { prisma } from '../database/prisma.js';
import { audienceFilter, type HelpAudience } from '../models/help.model.js';

const published = (audience?: HelpAudience) => ({ status: 'PUBLISHED' as const, ...audienceFilter(audience) });

/** Data access for help articles, reader feedback and search statistics. */
export const helpRepository = {
  countByCategory: (audience?: HelpAudience) => prisma.helpArticle.groupBy({ by: ['category'], where: published(audience), _count: true }),
  featured: (audience?: HelpAudience) => prisma.helpArticle.findMany({ where: { ...published(audience), featured: true }, orderBy: { sortOrder: 'asc' }, take: 6 }),
  popular: (audience?: HelpAudience, take = 6) => prisma.helpArticle.findMany({ where: published(audience), orderBy: { views: 'desc' }, take }),
  browse: (filter: { audience?: HelpAudience; category?: string }, take: number) =>
    prisma.helpArticle.findMany({ where: { ...published(filter.audience), ...(filter.category ? { category: filter.category } : {}) }, orderBy: [{ sortOrder: 'asc' }, { title: 'asc' }], take }),

  /** Full-text search (Postgres tsvector, title weighted highest), ranked, then by views. Returns ids in rank order. */
  fullText: async (tsquery: string, audience: HelpAudience | undefined, take: number) => {
    const aud = audience && audience !== 'EVERYONE' ? Prisma.sql`AND ("audiences" && ARRAY['EVERYONE', ${audience}]::"HelpAudience"[])` : Prisma.empty;
    return (
      await prisma.$queryRaw<{ id: string }[]>(Prisma.sql`
        SELECT id FROM "HelpArticle"
        WHERE status = 'PUBLISHED' ${aud} AND "searchVector" @@ to_tsquery('simple', ${tsquery})
        ORDER BY ts_rank("searchVector", to_tsquery('simple', ${tsquery})) DESC, views DESC
        LIMIT ${take}`)
    ).map((r) => r.id);
  },
  byIds: (ids: string[]) => prisma.helpArticle.findMany({ where: { id: { in: ids } } }),
  titleContainsAny: (words: string[], audience: HelpAudience | undefined, take: number) =>
    prisma.helpArticle.findMany({ where: { ...published(audience), OR: words.map((w) => ({ title: { contains: w, mode: 'insensitive' as const } })) }, take }),
  logSearch: (query: string, results: number) => prisma.helpSearch.create({ data: { query, results } }),

  publishedBySlug: (slug: string) => prisma.helpArticle.findFirst({ where: { slug, status: 'PUBLISHED' } }),
  countView: (id: string) => prisma.helpArticle.update({ where: { id }, data: { views: { increment: 1 } } }),
  related: (category: string, exceptId: string) => prisma.helpArticle.findMany({ where: { status: 'PUBLISHED', category, id: { not: exceptId } }, orderBy: { views: 'desc' }, take: 4 }),
  recordFeedback: (articleId: string, helpful: boolean, comment: string | null) =>
    prisma.$transaction([
      prisma.helpArticleFeedback.create({ data: { articleId, helpful, comment } }),
      prisma.helpArticle.update({ where: { id: articleId }, data: helpful ? { helpfulYes: { increment: 1 } } : { helpfulNo: { increment: 1 } } }),
    ]),

  // Admin
  all: (filter: { status?: HelpStatus; category?: string; q?: string }) =>
    prisma.helpArticle.findMany({
      where: { ...(filter.status ? { status: filter.status } : {}), ...(filter.category ? { category: filter.category } : {}), ...(filter.q ? { OR: [{ title: { contains: filter.q, mode: 'insensitive' } }, { slug: { contains: filter.q } }] } : {}) },
      orderBy: [{ category: 'asc' }, { sortOrder: 'asc' }, { title: 'asc' }],
    }),
  withComments: (id: string) => prisma.helpArticle.findUnique({ where: { id }, include: { feedback: { where: { comment: { not: null } }, orderBy: { createdAt: 'desc' }, take: 50 } } }),
  byId: (id: string) => prisma.helpArticle.findUnique({ where: { id } }),
  bySlug: (slug: string) => prisma.helpArticle.findUnique({ where: { slug } }),
  create: (data: Prisma.HelpArticleUncheckedCreateInput) => prisma.helpArticle.create({ data }),
  update: (id: string, data: Prisma.HelpArticleUncheckedUpdateInput) => prisma.helpArticle.update({ where: { id }, data }),
  delete: (id: string) => prisma.helpArticle.delete({ where: { id } }),

  searchStats: (since: Date) =>
    Promise.all([
      prisma.helpSearch.count({ where: { createdAt: { gte: since } } }),
      prisma.helpSearch.count({ where: { createdAt: { gte: since }, results: 0 } }),
      prisma.helpSearch.groupBy({ by: ['query'], where: { createdAt: { gte: since } }, _count: true, _avg: { results: true }, orderBy: { _count: { query: 'desc' } }, take: 15 }),
      prisma.helpSearch.groupBy({ by: ['query'], where: { createdAt: { gte: since }, results: 0 }, _count: true, orderBy: { _count: { query: 'desc' } }, take: 15 }),
    ]),
  publishedStats: () => prisma.helpArticle.findMany({ where: { status: 'PUBLISHED' }, select: { id: true, title: true, views: true, helpfulYes: true, helpfulNo: true } }),
};
