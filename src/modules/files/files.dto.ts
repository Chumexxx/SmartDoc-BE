import { z } from 'zod';
import { idParam } from '../../core/http/define-route.js';

export const getFileUrl = { params: idParam, response: z.object({ url: z.string(), expiresAt: z.string() }) };
export const downloadFile = { params: idParam, query: z.object({ u: z.uuid(), exp: z.coerce.number().int(), sig: z.string().min(10) }) };
