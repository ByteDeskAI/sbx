// plugins/buildpack-image/main.mts
// An image source that builds an app image with no Dockerfile. It wraps a builder CLI that the
// machine configured: Cloud Native Buildpacks `pack`, or Railpack. It never chooses a program itself.
import { spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { createInterface } from 'node:readline';

type Id = number | string;
interface Image { id: string }
interface Init { protocolVersion: 1; name: 'buildpack-image'; methods: string[] }
type Reply = { id: Id; result: Image | Init } | { id: Id; error: { code: number; message: string } };
interface Settings {
  docker?: string; builder?: string; kind?: string; packBuilder?: string;
  dockerHost?: string; buildkitHost?: string; timeoutSeconds?: number | string;
}
interface Resolve { reference: string; settings: Settings }
interface Build extends Resolve { context: { directory: string } }
type Builder = (reference: string, directory: string, settings: Settings) => string[];

function send(msg: Reply): void {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
}
function refuse(message: string): never { throw new Error(message); }

function validSettings(value: unknown): value is Settings {
  return !!value && typeof value === 'object' && !Array.isArray(value) && Object.entries(value).every(([key, field]) => {
    if (key === 'timeoutSeconds') return (typeof field === 'number' || typeof field === 'string') && Number.isFinite(Number(field));
    return !['docker', 'builder', 'kind', 'packBuilder', 'dockerHost', 'buildkitHost'].includes(key) || typeof field === 'string';
  });
}
function resolveRequest(params: unknown): params is Resolve {
  return !!params && typeof params === 'object' && 'reference' in params && typeof params.reference === 'string' &&
    'settings' in params && validSettings(params.settings);
}
function buildRequest(params: Resolve): params is Build {
  return 'context' in params && !!params.context && typeof params.context === 'object' &&
    'directory' in params.context && typeof params.context.directory === 'string';
}

// Runs one configured program: no shell, a small environment, bounded output and a time limit.
function run(program: string, args: string[], { dockerHost, buildkitHost, timeoutSeconds = 900 }: Settings): Promise<string> {
  if (typeof program !== 'string' || !isAbsolute(program)) refuse('Set an absolute program path in machine settings.');
  return new Promise((resolve, reject) => {
    const env = {
      PATH: '/usr/bin:/bin', HOME: process.env['HOME'], TMPDIR: process.env['TMPDIR'],
      ...(dockerHost && { DOCKER_HOST: String(dockerHost) }), ...(buildkitHost && { BUILDKIT_HOST: String(buildkitHost) }),
    };
    const child = spawn(program, args, { env, shell: false, stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), Number(timeoutSeconds) * 1000);
    child.stdout.on('data', (chunk: Buffer) => { if (out.length < 65536) out += chunk; });
    child.once('error', () => reject(new Error('The program could not be started.')));
    child.once('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out.trim());
      else reject(new Error(`The program ended with exit code ${code}.`));
    });
  });
}

// The engine's own ID for a reference, read with the configured docker CLI. Nothing is pulled.
async function imageId(reference: string, settings: Settings): Promise<Image> {
  if (!settings.docker) refuse('Set `docker` to the absolute path of the docker CLI in machine settings.');
  const id = await run(settings.docker, ['image', 'inspect', '--format', '{{.Id}}', reference], settings);
  return /^sha256:[a-f0-9]{64}$/.test(id) ? { id } : refuse('The engine did not report an image ID.');
}

// The argv of each builder. Neither was run for real when this was written: see the README.
const builders: Record<'pack' | 'railpack', Builder> = {
  // pack build <image> --path <directory> [--builder <builder image>]
  pack: (reference, directory, { packBuilder }) =>
    ['build', reference, '--path', directory, '--pull-policy', 'if-not-present',
      ...(packBuilder ? ['--builder', String(packBuilder)] : [])],
  // railpack build [options] DIRECTORY, as https://railpack.com/reference/cli gives it.
  railpack: (reference, directory) => ['build', '--name', reference, directory],
};

async function build({ reference, context, settings }: Build): Promise<Image> {
  const kind = settings.kind ?? 'pack';
  if (kind !== 'pack' && kind !== 'railpack') refuse('`kind` is pack or railpack.');
  if (!settings.builder) refuse('Set `builder` to the absolute path of the builder CLI in machine settings.');
  if (reference.startsWith('-')) refuse('The image reference is not a name.');
  await run(settings.builder, builders[kind](reference, context.directory, settings), settings);
  return imageId(reference, settings);
}

async function handle(line: string): Promise<void> {
  const message: unknown = JSON.parse(line);
  if (!message || typeof message !== 'object' || !('jsonrpc' in message) || message.jsonrpc !== '2.0' ||
    !('method' in message) || typeof message.method !== 'string') return;
  const { method } = message;
  if (method === 'shutdown') process.exit(0);
  if (!('id' in message) || (typeof message.id !== 'number' && typeof message.id !== 'string')) return;
  const { id } = message;
  if (method === 'initialize') {
    return send({ id, result: { protocolVersion: 1, name: 'buildpack-image', methods: ['resolve', 'build'] } });
  }
  if (method !== 'resolve' && method !== 'build') return send({ id, error: { code: -32601, message: 'Unknown method' } });
  try {
    if (!('params' in message) || !resolveRequest(message.params)) refuse('Invalid image request.');
    const { params } = message;
    if (method === 'resolve') return send({ id, result: await imageId(params.reference, params.settings) });
    if (!buildRequest(params)) refuse('Missing build context.');
    send({ id, result: await build(params) });
  } catch (error) {
    send({ id, error: { code: -32000, message: error instanceof Error ? error.message : 'Image request failed.' } });
  }
}
createInterface({ input: process.stdin }).on('line', (line: string): void => { void handle(line); });
