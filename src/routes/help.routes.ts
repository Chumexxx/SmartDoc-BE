import { Router } from 'express';
import { defineRoute } from './define-route.js';
import { helpController as c } from '../controllers/help.controller.js';
import { adminCreateArticle, adminDeleteArticle, adminGetArticle, adminListArticles, adminUpdateArticle, helpArticle, helpArticles, helpFeedback, helpHome, helpInsights } from '../dtos/help.dto.js';

/** Help centre: public reading and search. */
export const helpRouter = Router();
const M = '/help';
const tags = ['Help centre'];

defineRoute(helpRouter, M, {
  ...helpHome,
  method: 'get',
  path: '',
  tags,
  public: true,
  summary: 'Help centre home: categories with article counts, featured and most-read articles',
  handler: c.home,
});

defineRoute(helpRouter, M, {
  ...helpArticles,
  method: 'get',
  path: '/articles',
  tags,
  public: true,
  summary: 'Search or browse published articles',
  handler: c.articles,
});

defineRoute(helpRouter, M, {
  ...helpArticle,
  method: 'get',
  path: '/articles/:slug',
  tags,
  public: true,
  summary: 'Read an article (counts a view)',
  handler: c.article,
});

defineRoute(helpRouter, M, {
  ...helpFeedback,
  method: 'post',
  path: '/articles/:slug/feedback',
  tags,
  public: true,
  summary: 'Was this article helpful? (optional comment when it wasn’t)',
  handler: c.feedback,
});

/** Help centre: writing and measuring articles (SmartDoc admins). */
export const helpAdminRouter = Router();
const A = '/admin/help';
const base = { tags: ['Admin help centre'], admin: true as const, permissions: ['admin:support:manage' as const] };

defineRoute(helpAdminRouter, A, {
  ...base,
  ...adminListArticles,
  method: 'get',
  path: '/articles',
  summary: 'All articles including drafts, with views and helpfulness',
  handler: c.list,
});

defineRoute(helpAdminRouter, A, {
  ...base,
  ...adminGetArticle,
  method: 'get',
  path: '/articles/:id',
  summary: 'One article for editing, with recent reader comments',
  handler: c.get,
});

defineRoute(helpAdminRouter, A, {
  ...base,
  ...adminCreateArticle,
  method: 'post',
  path: '/articles',
  status: 201,
  summary: 'Write an article',
  handler: c.create,
});

defineRoute(helpAdminRouter, A, {
  ...base,
  ...adminUpdateArticle,
  method: 'patch',
  path: '/articles/:id',
  summary: 'Edit, publish or unpublish an article',
  handler: c.update,
});

defineRoute(helpAdminRouter, A, {
  ...base,
  ...adminDeleteArticle,
  method: 'delete',
  path: '/articles/:id',
  summary: 'Delete an article',
  handler: c.remove,
});

defineRoute(helpAdminRouter, A, {
  ...base,
  ...helpInsights,
  method: 'get',
  path: '/insights',
  summary: 'What people search for and don’t find, and which articles aren’t helping (last 30 days)',
  handler: c.insights,
});
