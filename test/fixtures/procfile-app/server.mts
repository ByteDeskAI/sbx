import { createServer } from 'node:http';

createServer((_request, response) => response.end('ready\n')).listen(Number(process.env['PORT'] ?? 0), '127.0.0.1');
