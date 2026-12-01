import type { CtxOf, PublicCtxOf, ResOf } from '../routes/define-route.js';
import { audit } from '../services/audit.service.js';
import { filesService } from '../services/files.service.js';
import type { downloadFile, getFileUrl } from '../dtos/files.dto.js';

export const filesController = {
  url: ({ auth, params }: CtxOf<typeof getFileUrl>): Promise<ResOf<typeof getFileUrl>> => filesService.signedUrl(auth, params.id),

  async download({ params, query, req, res }: PublicCtxOf<typeof downloadFile>) {
    const { attachment: a, data, actor } = await filesService.download(params.id, query);
    await audit(req, { action: 'file.download', resourceType: 'attachment', resourceId: a.id, patientId: a.encounter?.patientId ?? null }, actor);
    res.setHeader('Content-Type', a.mimeType);
    res.setHeader('Content-Length', data.length.toString());
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Disposition', 'inline');
    res.end(data);
  },
};
