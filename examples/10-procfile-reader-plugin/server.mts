// A stub app. It listens where sbx tells it to and answers every request.
import { createServer } from 'node:http';

createServer((_request, response) => response.end('web ready\n')).listen(Number(process.env['SBX_PORT']), process.env['SBX_HOST']);
