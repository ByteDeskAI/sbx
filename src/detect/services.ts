interface Descriptor {
  image?: string; port?: number; database?: boolean; secrets?: Record<string, string>;
  keys?: RegExp; url?(id: string, native: boolean): string; external?: boolean;
}
export interface Server { port: number; portFlag: string; hostFlag: string[] }
// What matching knows about well-known services, frameworks and runtimes. It is data for drafting a
// proposal. A person reviews every line it leads to, and none of it reaches a plan unread.

const ref = (path: string) => '$' + `{${path}}`;

// Where a consumer finds a service: on loopback from a native process, by name from a container.
const address = (id: string, native: boolean) => (native ? `127.0.0.1:${ref(`services.${id}.hostPort`)}`
  : `${ref(`services.${id}.host`)}:${ref(`services.${id}.port`)}`);

/**
 * Backing services by name. `image` is the official image, `port` its usual port, `secrets` names the
 * `${generated.*}` value behind each key its recipe generates, `keys` matches environment keys that
 * hold its address and `url` builds that address. `external` marks an outside API, which is always
 * a person's decision.
 */
export const serviceCatalog = Object.freeze<Record<string, Descriptor>>({
  postgres: {
    image: 'postgres', port: 5432, database: true, secrets: { POSTGRES_PASSWORD: 'pg-password' },
    keys: /^(?:POSTGRES(?:QL)?|PG)(?:_PRISMA)?_UR[LI]$/,
    url: (id, native) => `postgres://postgres:${ref('generated.pg-password')}@${address(id, native)}/postgres`,
  },
  mysql: {
    image: 'mysql', port: 3306, database: true, secrets: { MYSQL_ROOT_PASSWORD: 'mysql-password' }, keys: /^MYSQL_UR[LI]$/,
    url: (id, native) => `mysql://root:${ref('generated.mysql-password')}@${address(id, native)}/mysql`,
  },
  mariadb: {
    image: 'mariadb', port: 3306, database: true, secrets: { MARIADB_ROOT_PASSWORD: 'mariadb-password' }, keys: /^MARIADB_UR[LI]$/,
    url: (id, native) => `mysql://root:${ref('generated.mariadb-password')}@${address(id, native)}/mysql`,
  },
  mongo: {
    image: 'mongo', port: 27017, database: true, keys: /^MONGO(?:DB)?_UR[LI]$/,
    url: (id, native) => `mongodb://${address(id, native)}`,
  },
  redis: { image: 'redis', port: 6379, keys: /^REDIS(?:_TLS)?_UR[LI]$/, url: (id, native) => `redis://${address(id, native)}` },
  rabbitmq: {
    image: 'rabbitmq', port: 5672, keys: /^(?:RABBITMQ|AMQP)_UR[LI]$/, url: (id, native) => `amqp://${address(id, native)}`,
  },
  memcached: { image: 'memcached', port: 11211 },
  kafka: { port: 9092 },
  elasticsearch: { port: 9200 },
  s3: { external: true },
});

/** How a framework's dev server takes its port and, inside a container, its listen address. */
export const frameworkServers = Object.freeze<Record<string, Server>>({
  next: { port: 3000, portFlag: '--port', hostFlag: ['--hostname', '0.0.0.0'] },
  nuxt: { port: 3000, portFlag: '--port', hostFlag: ['--host', '0.0.0.0'] },
  vite: { port: 5173, portFlag: '--port', hostFlag: ['--host', '0.0.0.0'] },
  sveltekit: { port: 5173, portFlag: '--port', hostFlag: ['--host', '0.0.0.0'] },
  astro: { port: 4321, portFlag: '--port', hostFlag: ['--host', '0.0.0.0'] },
});

/** The official image that supplies each runtime, for the runtime-image fallback. */
export const runtimeImages = Object.freeze<Record<string, string>>({
  node: 'node', python: 'python', ruby: 'ruby', go: 'golang', java: 'eclipse-temurin', rust: 'rust', php: 'php',
});

const commands: Record<string, string[]> = {
  node: ['node', 'npm', 'npx', 'pnpm', 'yarn'],
  python: ['python', 'python3', 'pip', 'poetry', 'uv', 'flask', 'uvicorn', 'gunicorn'],
  ruby: ['ruby', 'bundle', 'rails', 'rake', 'bin/rails'], go: ['go'], java: ['java', 'mvn', 'gradle', './mvnw', './gradlew'],
  rust: ['cargo'], php: ['php', 'composer'], bun: ['bun', 'bunx'], deno: ['deno'],
};

/** The runtime a command needs, from its first word: `npm` needs node. */
export const runtimeOfCommand = (word?: string): string | undefined => Object.keys(commands).find((runtime) => commands[runtime]?.includes(word ?? ''));

/** Script runners that pass later arguments to the script only after `--`. */
export const scriptRunners = Object.freeze(['npm', 'pnpm']);
