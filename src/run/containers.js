import { lstat, realpath } from 'node:fs/promises';
import { posix } from 'node:path';
import { imageSource } from '../images/index.ts';
import { RunError } from './errors.ts';
import { supports } from './providers.js';
import { runtimeValues, unsupported } from './values.js';

function command(raw, location) {
  if (raw == null) return undefined;
  if (!Array.isArray(raw) || raw.some((arg) => typeof arg !== 'string' || arg.includes('\0'))) {
    unsupported('Use an explicit command and entrypoint argv list.', location);
  }
  return raw;
}

function checkStorage(workload, engine) {
  const retained = workload.storage?.find(({ lifetime }) => lifetime === 'persistent');
  if (retained && (engine?.type !== 'docker' || !supports(engine, 'persistent-volumes'))) {
    throw new RunError('PROVIDER_CAPABILITY', 'This runtime cannot provide persistent-volumes.', { location: retained.location });
  }
}

export function validateContainer(workload, engine) {
  checkStorage(workload, engine);
  if (workload.build && !imageSource().capabilities.includes('build')) {
    unsupported('Container images must already be loaded in the accepted local engine.', workload.location);
  }
  const keyOf = ({ target, protocol }) => `${target}/${protocol}`;
  const distinct = new Set(workload.ports.map(keyOf));
  if (workload.ports.some(({ target, protocol, bind, published }) => !Number.isInteger(target) ||
      !['tcp', 'udp'].includes(protocol) || bind !== '127.0.0.1' || published !== 'auto' ||
      target < 1 || target > 65535) || distinct.size !== workload.ports.length) {
    unsupported('Use distinct fixed target ports with automatic 127.0.0.1 publications.', workload.location);
  }
  command(workload.argvData ? undefined : workload.argv, workload.location);
  command(workload.entrypoint, workload.location);
}

// Checked again at the last moment: the granted directory must still be a real directory at its own path.
async function treeMount(workload, mounts, engine) {
  if (!workload.mount) return undefined;
  const mount = mounts?.get(workload.id);
  const { location } = workload;
  if (!mount) throw new RunError('TRUST_MOUNT', 'The mount capability is outside the approved grant.', { location });
  // An engine, built in or a plug-in, is sent a host path only if it declared that it takes one.
  if (!engine.capabilities?.().includes('mount')) unsupported('This engine cannot mount a directory of the tree.', location);
  const real = await realpath(mount.source).catch(() => null);
  if (real !== mount.source || !(await lstat(real)).isDirectory()) {
    throw new RunError('TRUST_MOUNT', 'The mounted directory changed after it was approved.', { location });
  }
  return { source: mount.source, target: mount.target };
}

// `granted` holds the tree mounts the grant approved, by workload. Without it no host path is ever sent.
// `forwards` opens the endpoints of an engine that declares `forward` in place of `publish`. See ./forwards.ts.
// `sourceFor(workload)` may name another source for one workload, such as an image plug-in.
export function containerLauncher(run, engine, values, source = imageSource(), granted, forwards, sourceFor = () => undefined) {
  const images = new Map();
  const keyOf = ({ image, imageSource: from }) => JSON.stringify([from?.source ?? source.type, image]);
  const named = new Map();
  const forwarded = supports(engine, 'forward') && !supports(engine, 'publish');
  let network;
  // An engine with scoped volumes keeps each volume inside the run network, so the request names it.
  const scoped = supports(engine, 'scoped-volumes');
  const volume = (logical) => run.create('volume', logical, scoped ? { network: { id: network } } : undefined);
  return {
    // Restarts any forwarder of a workload that has exited.
    restore: (id, opened) => forwards.restore(id, opened),
    async prepare(workloads) {
      if (!workloads.length) return;
      try {
        await run.pinEngine();
      } catch (error) {
        if (error instanceof RunError) error.step ??= 'engine';
        throw error;
      }
      for (const workload of workloads) {
        const { id, image } = workload;
        if (images.has(keyOf(workload))) continue;
        try {
          images.set(keyOf(workload), await (await sourceFor(workload) ?? source).resolve(image, engine));
        } catch (error) {
          if (error instanceof RunError) error.step ??= id;
          throw error;
        }
      }
    },
    // Asks the engine for neutral resources: the run's private network, run volumes, then the workload
    // with its endpoints. The engine turns each into its own objects.
    async start(workload, health) {
      checkStorage(workload, engine);
      const argv = values.argv(workload.argvData, workload) ?? workload.argv;
      const image = images.get(keyOf(workload));
      network ??= await run.create('network', 'private');
      const mounts = [];
      for (const { lifetime, source, target, readOnly, noCopy } of workload.storage) {
        if (lifetime === 'persistent') {
          const retained = await run.attachVolume(workload.id, source, target, readOnly ?? false);
          mounts.push({ volume: retained, target, readOnly, noCopy: true });
          continue;
        }
        if (!named.has(source)) named.set(source, await volume(source));
        mounts.push({ volume: named.get(source), target, readOnly, noCopy });
      }
      for (const target of image.volumes) {
        if (!target.startsWith('/') || target === '/' || posix.normalize(target) !== target ||
            target.endsWith('/') || /[\x00-\x1f]/.test(target)) {
          unsupported('The image declares an unsupported volume target.', workload.location);
        }
        if (!mounts.some((mount) => mount.target === target)) {
          mounts.push({ volume: await volume(workload.id + ':' + target), target });
        }
      }
      const id = await run.create('container', workload.id, {
        image: image.id, argv, entrypoint: workload.entrypoint ?? undefined, env: values.environment(workload),
        network: { id: network, aliases: [workload.id, ...(workload.networkAliases ?? [])] }, mounts,
        mount: await treeMount(workload, granted, engine),
        endpoints: workload.ports.map(({ target, protocol, bind, published }) =>
          ({ target, protocol, host: bind, port: published })),
        health, engineOptions: workload.engineOptions?.[engine.type],
      });
      const started = await run.startContainer(id);
      if (forwarded && workload.ports.length && !forwards) {
        throw new RunError('ENGINE_PUBLICATION', 'This engine needs sbx to forward its endpoints. This entry point cannot.');
      }
      // The engine published nothing. sbx opens each endpoint itself, on a loopback port it picks.
      const opened = forwarded && workload.ports.length ? await forwards.open(id, workload.ports) : undefined;
      const actual = opened?.map(({ target, protocol, host, port }) => ({ target, protocol, host, port })) ?? started;
      if (actual.length !== workload.ports.length || workload.ports.some(({ target, protocol }) =>
        actual.filter((binding) => binding.host === '127.0.0.1' && binding.target === target &&
          binding.protocol === protocol && Number.isInteger(binding.port) &&
          binding.port > 0 && binding.port <= 65535).length !== 1)) {
        throw new RunError('ENGINE_PUBLICATION', 'The engine did not report exactly the requested loopback publications.');
      }
      return { id, publications: actual, ...(opened && { forwards: opened }) };
    },
  };
}

// Compatibility entry point for clients of the original container supervisor.
export async function launchContainers(plan, run, engine) {
  const workloads = new Map(plan.workloads.filter(({ active, run }) => active && ['native', 'container'].includes(run))
    .map((workload) => [workload.id, workload]));
  const skipped = new Set(plan.jobs.filter(({ status }) => status === 'skipped').map(({ id }) => id));
  const ordered = [];
  const queued = new Set(skipped);
  function add(workload) {
    if (queued.has(workload.id)) return;
    queued.add(workload.id);
    if (workload.run !== 'container' || workload.role !== 'long-running') {
      unsupported('This entry point starts only long-running containers.', workload.location);
    }
    validateContainer(workload, engine);
    for (const edge of [...workload.dependencies, ...workload.references]) {
      const target = workloads.get(edge.effectiveTarget ?? edge.target);
      if (target && !skipped.has(target.id)) {
        if (edge.condition !== 'started') unsupported('This entry point supports started dependencies.', edge.location);
        add(target);
      }
    }
    ordered.push(workload);
  }
  workloads.forEach(add);
  if (plan.instance.listeners.length) unsupported('Listeners require a gateway supervisor.', plan.instance.listeners[0].location);
  const executor = containerLauncher(run, engine, runtimeValues(plan, workloads, new Map()));
  await executor.prepare(ordered);
  const publications = [];
  for (const workload of ordered) {
    const started = await executor.start(workload);
    publications.push(...started.publications.map((port) => ({ workload: workload.id, ...port })));
  }
  return { publications };
}
