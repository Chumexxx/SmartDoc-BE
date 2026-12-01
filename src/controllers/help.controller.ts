import type { CtxOf, PublicCtxOf } from '../models/handler-context.model.js';
import { helpService as svc } from '../services/help.service.js';
import type { adminCreateArticle, adminDeleteArticle, adminGetArticle, adminListArticles, adminUpdateArticle, helpArticle, helpArticles, helpFeedback, helpHome } from '../dtos/help.dto.js';

export const helpController = {
  home: ({ query }: PublicCtxOf<typeof helpHome>) => svc.home(query.audience),
  articles: ({ query }: PublicCtxOf<typeof helpArticles>) => svc.articles(query),
  article: ({ params }: PublicCtxOf<typeof helpArticle>) => svc.read(params.slug),
  feedback: ({ params, body }: PublicCtxOf<typeof helpFeedback>) => svc.feedback(params.slug, body.helpful, body.comment),

  // Admins
  list: ({ query }: CtxOf<typeof adminListArticles>) => svc.list(query),
  get: ({ params }: CtxOf<typeof adminGetArticle>) => svc.get(params.id),
  create: ({ auth, meta, body }: CtxOf<typeof adminCreateArticle>) => svc.create(meta, auth.userId, body),
  update: ({ auth, meta, params, body }: CtxOf<typeof adminUpdateArticle>) => svc.update(meta, auth.userId, params.id, body),
  remove: ({ meta, params }: CtxOf<typeof adminDeleteArticle>) => svc.remove(meta, params.id),
  insights: () => svc.insights(),
};
