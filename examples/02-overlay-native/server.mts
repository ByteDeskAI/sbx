// A stub app. It listens where sbx tells it to and answers every request.
import { createServer } from 'node:http';

const { GREETING, PUBLIC_URL, SBX_HOST, SBX_PORT } = process.env;
createServer((_request, response) => response.end(`${GREETING} from ${PUBLIC_URL}\n`)).listen(Number(SBX_PORT), SBX_HOST);
