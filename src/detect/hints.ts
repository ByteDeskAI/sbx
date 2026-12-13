type Names = Readonly<Record<string, string>>;
type Ecosystems = Readonly<Record<string, Names>>;
interface Image { name: string | undefined; tag: string | undefined }
interface Runtime { runtime: string; version: string | undefined }
// Which backing service a client library points to, by ecosystem. The service is named after its
// official image, so a hint lines up with a CI service container or a Compose service.
const services = {
  node: {
    pg: 'postgres', 'pg-promise': 'postgres', postgres: 'postgres', mysql: 'mysql', mysql2: 'mysql', redis: 'redis',
    ioredis: 'redis', bullmq: 'redis', mongodb: 'mongo', mongoose: 'mongo', kafkajs: 'kafka', amqplib: 'rabbitmq',
    '@elastic/elasticsearch': 'elasticsearch', memcached: 'memcached', memjs: 'memcached', '@aws-sdk/client-s3': 's3',
  },
  python: {
    psycopg: 'postgres', psycopg2: 'postgres', 'psycopg2-binary': 'postgres', asyncpg: 'postgres', mysqlclient: 'mysql',
    pymysql: 'mysql', redis: 'redis', pymongo: 'mongo', motor: 'mongo', 'kafka-python': 'kafka', 'confluent-kafka': 'kafka',
    pika: 'rabbitmq', elasticsearch: 'elasticsearch', pymemcache: 'memcached',
  },
  ruby: {
    pg: 'postgres', mysql2: 'mysql', redis: 'redis', sidekiq: 'redis', mongoid: 'mongo', 'ruby-kafka': 'kafka', bunny: 'rabbitmq',
    dalli: 'memcached',
  },
  go: {
    'github.com/lib/pq': 'postgres', 'github.com/jackc/pgx': 'postgres', 'github.com/go-sql-driver/mysql': 'mysql',
    'github.com/redis/go-redis': 'redis', 'github.com/go-redis/redis': 'redis', 'go.mongodb.org/mongo-driver': 'mongo',
    'github.com/segmentio/kafka-go': 'kafka', 'github.com/rabbitmq/amqp091-go': 'rabbitmq',
  },
  rust: {
    postgres: 'postgres', 'tokio-postgres': 'postgres', mysql: 'mysql', mysql_async: 'mysql', redis: 'redis', mongodb: 'mongo',
    rdkafka: 'kafka', lapin: 'rabbitmq',
  },
};

const frameworks = {
  node: {
    next: 'next', nuxt: 'nuxt', express: 'express', fastify: 'fastify', koa: 'koa', hono: 'hono', '@nestjs/core': 'nestjs',
    '@remix-run/dev': 'remix', '@sveltejs/kit': 'sveltekit', astro: 'astro', vite: 'vite', 'react-scripts': 'create-react-app',
    prisma: 'prisma', '@prisma/client': 'prisma',
  },
  python: { django: 'django', flask: 'flask', fastapi: 'fastapi' },
  ruby: { rails: 'rails', sinatra: 'sinatra' },
  go: { 'github.com/gin-gonic/gin': 'gin', 'github.com/labstack/echo': 'echo', 'github.com/gofiber/fiber': 'fiber' },
  rust: { 'actix-web': 'actix-web', axum: 'axum', rocket: 'rocket' },
};

// Go module paths carry a major-version suffix, such as github.com/jackc/pgx/v5.
function lookup(table: Ecosystems, ecosystem: string, name: string) {
  const known = table[ecosystem] ?? {};
  if (Object.hasOwn(known, name)) return known[name];
  if (ecosystem !== 'go') return undefined;
  const base = Object.keys(known).find((path) => name.startsWith(path + '/'));
  return base && known[base];
}

export const serviceFor = (ecosystem: string, name: string): string | undefined => lookup(services, ecosystem, name);
export const frameworkFor = (ecosystem: string, name: string): string | undefined => lookup(frameworks, ecosystem, name);

/** PEP 503 form of a requirement's name: `Psycopg2_binary[pool]>=2.9` becomes `psycopg2-binary`. */
export const pythonName = (requirement: string): string | undefined =>
  /^[A-Za-z0-9][A-Za-z0-9._-]*/.exec(requirement.trim())?.[0].toLowerCase().replace(/[._]+/g, '-');

const runtimeImages: Names = {
  node: 'node', 'javascript-node': 'node', 'typescript-node': 'node', python: 'python', ruby: 'ruby', golang: 'go', go: 'go',
  rust: 'rust', openjdk: 'java', java: 'java', 'eclipse-temurin': 'java', php: 'php', dotnet: 'dotnet', bun: 'bun', deno: 'deno',
};

/** Splits an image reference into its last name part and its tag. */
export function imageParts(image: string): Image {
  const [, name, tag] = /^(?:.*\/)?([^/:@]+)(?::([^@/]+))?(?:@.*)?$/.exec(image.trim()) ?? [];
  return { name, tag };
}

/** An image's repository without registry defaults, tag or digest: `postgres` for `docker.io/library/postgres:16`. */
export const repository = (image: string): string => image.replace(/^(?:docker\.io\/)?(?:library\/)?/, '').split(/[:@]/)[0] ?? '';

/** Drops a leading `v` and a trailing `.x`. Returns undefined for a range, a tag name or an expression. */
export function plainVersion(value: unknown): string | undefined {
  const text = String(value ?? '').trim().replace(/^v(?=\d)/, '').replace(/(?:\.[x*])+$/i, '');
  return /^\d+(?:\.\d+){0,3}$/.test(text) ? text : undefined;
}

/** The numeric start of an image tag: `16-alpine` gives `16`. */
export const tagVersion = (tag?: string): string | undefined => /^v?(\d+(?:\.\d+){0,3})(?:-|$)/.exec(tag ?? '')?.[1];

/** The runtime an image supplies, such as `node:20` or a dev container image `javascript-node:1-20-bookworm`. */
export function runtimeOfImage(image: string): Runtime | undefined {
  const { name, tag } = imageParts(image);
  const runtime = name && runtimeOfName(name);
  if (!runtime) return undefined;
  const devcontainer = /devcontainers\//.test(image) && /^\d+-(\d+(?:\.\d+)*)(?:-|$)/.exec(tag ?? '')?.[1];
  return { runtime, version: devcontainer || tagVersion(tag) };
}

export const runtimeOfName = (name: string): string | undefined => Object.hasOwn(runtimeImages, name) ? runtimeImages[name] : undefined;

// The names that tools give a database, as the service each one needs. An embedded database, such
// as SQLite or H2, needs no service and is left out.
const databases: Names = {
  postgresql: 'postgres', postgres: 'postgres', pg: 'postgres', postgis: 'postgres', mysql: 'mysql', mysql2: 'mysql', trilogy: 'mysql',
  mariadb: 'mariadb', mongodb: 'mongo', mongo: 'mongo', sqlserver: 'mssql', mssql: 'mssql', oracle: 'oracle', cockroachdb: 'cockroach',
  redis: 'redis',
};

export function databaseFor(name?: string): string | undefined {
  const known = String(name).toLowerCase();
  return Object.hasOwn(databases, known) ? databases[known] : undefined;
}

/** The database kind at the start of a connection URL. Nothing after the scheme is looked at. */
export const databaseOfUrl = (url: string): string | undefined =>
  databaseFor(/^["']?(?:(?:jdbc|r2dbc):)?([a-z][a-z0-9]*)(?:\+[\w.-]+)?:/i.exec(String(url).trim())?.[1]);
