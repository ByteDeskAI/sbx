// A stub app. A real one would open DATABASE_URL.
import { createServer } from 'node:http';

createServer((_request, response) => response.end(process.env['DATABASE_URL'] ? 'web ready\n' : 'no database\n'))
  .listen(Number(process.env['SBX_PORT']), process.env['SBX_HOST']);
