import { Router } from 'express';
import { defineRoute } from './define-route.js';
import { filesController as c } from '../controllers/files.controller.js';
import { downloadFile, getFileUrl } from '../dtos/files.dto.js';

export const filesRouter = Router();
const M = '/files';
const tags = ['Files'];

defineRoute(filesRouter, M, {
  ...getFileUrl,
  method: 'get',
  path: '/:id/url',
  tags,
  summary: 'Get a short-lived download link for a file you are allowed to see',
  handler: c.url,
});

defineRoute(filesRouter, M, {
  ...downloadFile,
  method: 'get',
  path: '/:id/content',
  tags,
  public: true,
  summary: 'Download a file using a signed link',
  handler: c.download,
});
