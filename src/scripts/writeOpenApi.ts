/** Writes openapi.json so the web and mobile repos can regenerate their typed clients offline. */
import { writeFileSync } from 'node:fs';
import { buildOpenApiDocument, createApp } from '../app.js';

createApp(); // importing app registers every route
writeFileSync('openapi.json', JSON.stringify(buildOpenApiDocument(), null, 2));
console.log('Wrote openapi.json');
process.exit(0);
