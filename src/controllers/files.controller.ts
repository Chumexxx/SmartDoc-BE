import type { CtxOf, PublicCtxOf } from '../models/handler-context.model.js';
import { sendFile } from '../utils/http-response.js';
import { filesService as svc } from '../services/files.service.js';
import type { downloadFile, getFileUrl } from '../dtos/files.dto.js';

export const filesController = {
  url: ({ auth, params }: CtxOf<typeof getFileUrl>) => svc.signedUrl(auth, params.id),
  download: async ({ meta, params, query, res }: PublicCtxOf<typeof downloadFile>) => sendFile(res, await svc.download(meta, params.id, query)),
};
