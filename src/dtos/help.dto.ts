import { z } from 'zod';
import type { HelpArticle } from '@prisma/client';
import { HELP_AUDIENCES, HELP_CATEGORIES } from '../models/help.model.js';

const idParam = z.object({ id: z.uuid() });
const slugParam = z.object({ slug: z.string().max(120) });
const ok = z.object({ ok: z.literal(true) });
export const audienceEnum = z.enum(HELP_AUDIENCES);
export const categoryKey = z.enum(HELP_CATEGORIES.map((c) => c.key) as [string, ...string[]]);

export const helpCardDto = z.object({ id: z.string(), slug: z.string(), title: z.string(), summary: z.string(), category: z.string(), audiences: z.array(audienceEnum), featured: z.boolean(), updatedAt: z.string() });
export const toHelpCard = (a: HelpArticle) => ({ id: a.id, slug: a.slug, title: a.title, summary: a.summary, category: a.category, audiences: a.audiences, featured: a.featured, updatedAt: a.updatedAt.toISOString() });

const adminArticleDto = helpCardDto.extend({
  body: z.string(),
  status: z.enum(['DRAFT', 'PUBLISHED']),
  sortOrder: z.number(),
  views: z.number(),
  helpfulYes: z.number(),
  helpfulNo: z.number(),
  publishedAt: z.string().nullable(),
});
export const toAdminArticle = (a: HelpArticle) => ({
  ...toHelpCard(a),
  body: a.body,
  status: a.status,
  sortOrder: a.sortOrder,
  views: a.views,
  helpfulYes: a.helpfulYes,
  helpfulNo: a.helpfulNo,
  publishedAt: a.publishedAt?.toISOString() ?? null,
});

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

// ─── Public contracts ──────────────────────────────────────────────────────

export const helpHome = {
  query: z.object({ audience: audienceEnum.optional() }),
  response: z.object({ categories: z.array(z.object({ key: z.string(), label: z.string(), description: z.string(), articles: z.number() })), featured: z.array(helpCardDto), popular: z.array(helpCardDto) }),
};
export const helpArticles = {
  query: z.object({ q: z.string().trim().max(200).optional(), category: categoryKey.optional(), audience: audienceEnum.optional(), limit: z.coerce.number().int().min(1).max(50).default(20), track: z.enum(['0', '1']).default('1') }),
  response: z.array(helpCardDto),
};
export const helpArticle = { params: slugParam, response: helpCardDto.extend({ body: z.string(), helpfulPct: z.number().nullable(), related: z.array(helpCardDto) }) };
export const helpFeedback = { params: slugParam, body: z.object({ helpful: z.boolean(), comment: z.string().trim().max(1000).optional() }), response: ok };

// ─── Admin contracts ───────────────────────────────────────────────────────

export const adminListArticles = { query: z.object({ status: z.enum(['DRAFT', 'PUBLISHED']).optional(), category: categoryKey.optional(), q: z.string().trim().max(100).optional() }), response: z.array(adminArticleDto) };
export const adminGetArticle = { params: idParam, response: adminArticleDto.extend({ comments: z.array(z.object({ helpful: z.boolean(), comment: z.string(), createdAt: z.string() })) }) };
export const adminCreateArticle = { body: articleInput, response: adminArticleDto };
export const adminUpdateArticle = { params: idParam, body: articleInput.partial(), response: adminArticleDto };
export const adminDeleteArticle = { params: idParam, response: ok };
export const helpInsights = {
  response: z.object({
    searches: z.number(),
    zeroResultRatePct: z.number().nullable(),
    topSearches: z.array(z.object({ query: z.string(), count: z.number(), avgResults: z.number() })),
    noResults: z.array(z.object({ query: z.string(), count: z.number() })),
    leastHelpful: z.array(z.object({ id: z.string(), title: z.string(), views: z.number(), helpfulPct: z.number(), votes: z.number() })),
    mostRead: z.array(z.object({ id: z.string(), title: z.string(), views: z.number() })),
  }),
};
