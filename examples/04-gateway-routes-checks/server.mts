// A stub app, started twice. It answers every request with the name it was given.
import { createServer } from 'node:http';

createServer((_request, response) => response.end(`${process.argv[2]} ready\n`))
  .listen(Number(process.env['SBX_PORT']), process.env['SBX_HOST']);
