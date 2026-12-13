import { dirname, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { commandName } from '../branding.ts';
import { compilePlan } from '../plan/compiler.js';
import { detectedVersion, readOverlay } from '../plan/config.js';
import { readTree } from '../tree.ts';
import { builtinProviders } from '../wiring/index.ts';
import {
  approvedImageSources, approvedMounts, approvedPlugins, requireCapabilities, resolveCapabilities, summarizeCapabilities,
} from './capabilities.js';
import {
  deny, digest, executableIdentity, identifyCheckout, outsideCheckouts, ownedDirectory, resolveExecutableDirectory,
  sameIdentity, verifyLocation,
} from './identity.js';
import { packageHash } from './package.js';
import { openGrantStore as openStore, readGrant, removeGrant, saveGrant } from '../store/index.js';

const version = 1;
const entry = fileURLToPath(new URL(`../../bin/${commandName}.js`, import.meta.url));

function checkoutRoots(tree, family, linkedRoots = []) {
  return [tree.root, family.root.path, family.common?.path, ...linkedRoots.map(({ path }) => path)].filter(Boolean);
}

// The ports a plan uses, each with the provider bound to it. A caller that names no providers runs on
// the built-in ones.
function usedProviders(plan, authority) {
  const bound = authority.providers ?? builtinProviders();
  const used = { runtime: plan.capabilities.containers.length > 0, processes: plan.capabilities.native.length > 0 };
  return Object.fromEntries(Object.entries(bound).filter(([port]) => used[port]));
}

// A plug-in that settings bound to a port the plan uses. It is pinned like a plug-in the plan names.
function boundPlugins(plan, authority) {
  const used = { runtime: plan.capabilities.containers.length > 0, evidence: plan.capabilities.native.length > 0 };
  return (authority.plugins ?? []).filter(({ port }) => used[port])
    .map(({ port, name, version, sha256 }) => ({ capability: { kind: 'plugin', id: name, scope: { kind: port, version, sha256 } } }));
}

// The type and version, and each program the provider starts, by path and SHA-256.
const pinned = (providers) => Object.fromEntries(Object.entries(providers)
  .map(([port, { type, version, executables }]) => [port, { type, version, ...(executables && { executables }) }]));

// A grant written before providers were recorded stands for the built-in types at this version.
function requireProviders(providers, approved = pinned(builtinProviders())) {
  for (const [port, { type, version, executables }] of Object.entries(providers)) {
    const granted = approved[port];
    if (granted?.type !== type || granted.version !== version) {
      deny('TRUST_PROVIDER', `The ${port} provider is ${type} ${version ?? 'with no version'}, which the grant does not ` +
        `cover${granted ? `. It approved ${granted.type} ${granted.version ?? 'with no version'}` : ''}. Review the plan again.`);
    }
    if (!sameIdentity(granted.executables ?? null, executables ?? null)) {
      deny('TRUST_PROVIDER', `A program the ${port} provider starts differs from the one the grant pinned by path and ` +
        'SHA-256. Review the plan again.');
    }
  }
}

async function locate(path, authority) {
  const tree = await readTree(path ?? process.cwd());
  const family = await identifyCheckout(tree);
  const store = await openStore(authority.grantStore, checkoutRoots(tree, family));
  return { tree, family, store };
}

async function getLauncher(authority, roots) {
  if (typeof authority.launcher !== 'string' || !isAbsolute(authority.launcher)) {
    deny('TRUST_LAUNCHER', 'A trusted absolute launcher path is required.');
  }
  const launcher = await executableIdentity(authority.launcher, 'TRUST_LAUNCHER', (path) => {
    outsideCheckouts(path, roots, 'TRUST_LAUNCHER');
  });
  if (launcher.path !== entry) deny('TRUST_LAUNCHER', 'Use the entry point from the trusted launcher package.');
  const root = dirname(dirname(launcher.path));
  outsideCheckouts(root, roots, 'TRUST_LAUNCHER');
  const node = await executableIdentity(process.execPath, 'TRUST_LAUNCHER', (path) => {
    outsideCheckouts(path, roots, 'TRUST_LAUNCHER');
  });
  return { ...launcher, packageSha256: await packageHash(root), node: { ...node, version: process.version } };
}

async function verifyStore(authority, roots, store) {
  const current = await openStore(authority.grantStore, roots);
  if (!sameIdentity(current, store)) deny('TRUST_STORE', 'The grant store changed during preflight.');
}

async function verifyCheckout(path, initial, linkedRoots) {
  const current = await readTree(path ?? process.cwd());
  if (current.root !== initial.tree.root || current.git?.gitDir !== initial.tree.git?.gitDir ||
      !sameIdentity(await identifyCheckout(current), initial.family)) {
    deny('TRUST_CHECKOUT', 'The checkout family or worktree registration changed during preflight.');
  }
  await verifyLocation(current, linkedRoots);
}

async function prepareReview(options, authority) {
  const initial = await locate(options.tree, authority);
  const { tree, family, store } = initial;
  const linkedRoots = [];
  for (const path of new Set(authority.linkedRoots ?? [])) {
    if (family.kind !== 'git') deny('TRUST_WORKTREE_LOCATION', 'Linked-worktree roots require a Git checkout.');
    linkedRoots.push(await ownedDirectory(path, 'TRUST_WORKTREE_LOCATION'));
  }
  await verifyLocation(tree, linkedRoots);
  const roots = checkoutRoots(tree, family, linkedRoots);
  outsideCheckouts(store.path, roots, 'TRUST_STORE');
  const executableDirs = [];
  for (const directory of new Set(authority.executableDirs ?? [])) {
    const path = await resolveExecutableDirectory(directory);
    outsideCheckouts(path, roots, 'TRUST_EXECUTABLE');
    executableDirs.push(path);
  }
  const plan = await compilePlan({ ...options, plugins: { store: authority.pluginStore, roots } });
  if (plan.inventory.tree.root !== tree.root || plan.inventory.tree.git?.gitDir !== tree.git?.gitDir) {
    deny('TRUST_CHECKOUT', 'The checkout changed during compilation.');
  }
  const seenDigests = new Set();
  const rows = [];
  const collectRows = (items) => {
    for (const item of items) {
      const key = digest(item.capability);
      if (seenDigests.has(key)) continue;
      seenDigests.add(key);
      rows.push(item);
    }
  };
  collectRows([...await resolveCapabilities(plan, executableDirs, roots, usedProviders(plan, authority).runtime), ...boundPlugins(plan, authority)]);
  const providers = { ...usedProviders(plan, authority) };

  if (options.profile === undefined) {
    const rawOverlay = await readOverlay(tree.root, options.config);
    const profileNames = rawOverlay.version === detectedVersion ? Object.keys(rawOverlay.data.profiles ?? {}) : [];
    for (const profileName of profileNames) {
      if (profileName === plan.profile.name) continue;
      const otherPlan = await compilePlan({ ...options, profile: profileName, plugins: { store: authority.pluginStore, roots } });
      collectRows([...await resolveCapabilities(otherPlan, executableDirs, roots, usedProviders(otherPlan, authority).runtime), ...boundPlugins(otherPlan, authority)]);
      Object.assign(providers, usedProviders(otherPlan, authority));
    }
  }

  const launcher = await getLauncher(authority, roots);
  await verifyCheckout(options.tree, initial, linkedRoots);
  await verifyStore(authority, roots, store);
  // The grant pins the type and version. The instance name and its socket are machine facts and stay out of it.
  const policy = {
    version, family, launcher, linkedRoots, executableDirs, store,
    capabilities: rows.map(({ capability }) => capability), providers: pinned(providers),
  };
  return { tree, store, policy, providers, reviewId: digest(policy) };
}

export async function reviewTrust(options, authority) {
  const { tree, policy, providers, reviewId } = await prepareReview(options, authority);
  const rendered = policy.capabilities.find(({ kind }) => kind === 'frontend');
  return {
    version, reviewId, tree: tree.root, family: policy.family, launcher: policy.launcher,
    // Says up front that the configuration under review is an evaluator's output, and which evaluator.
    ...(rendered && { frontend: { type: rendered.id, ...rendered.scope } }),
    linkedRoots: policy.linkedRoots, executableDirs: policy.executableDirs, grantStore: policy.store.path,
    providers: Object.fromEntries(Object.entries(providers)
      .map(([port, { instance, type, version: release, executables }]) =>
        [port, { type, version: release, instance, ...(executables && { executables }) }])),
    capabilities: summarizeCapabilities(policy.capabilities),
  };
}

export async function enrollTrust(options, authority, approvedReviewId) {
  const { tree, store, policy, reviewId } = await prepareReview(options, authority);
  if (approvedReviewId !== reviewId) {
    deny('TRUST_REVIEW_CHANGED', 'The approval does not match this review. Review the current plan before enrolling.');
  }
  await saveGrant(store, policy, reviewId);
  return { version, tree: tree.root, grantId: reviewId, enrolled: true };
}

export async function revokeTrust(path, authority) {
  const { tree, family, store } = await locate(path, authority);
  return { version, tree: tree.root, grantId: await removeGrant(store, family), revoked: true };
}

async function preflight(options, authority) {
  const initial = await locate(options.tree, authority);
  const { tree, family, store } = initial;
  const { grantId, policy } = await readGrant(store, family);
  await verifyLocation(tree, policy.linkedRoots);
  const roots = checkoutRoots(tree, family, policy.linkedRoots);
  outsideCheckouts(store.path, roots, 'TRUST_STORE');

  const launcher = await getLauncher(authority, roots);
  if (!sameIdentity(launcher, policy.launcher)) deny('TRUST_LAUNCHER', 'The launcher differs from the approved launcher.');
  // Compiling may start a plug-in. Only a version this grant approved is started.
  const plugins = { store: authority.pluginStore, roots, pins: approvedPlugins(policy.capabilities) };
  const plan = await compilePlan({ ...options, plugins });
  if (plan.inventory.tree.root !== tree.root || plan.inventory.tree.git?.gitDir !== tree.git?.gitDir) {
    deny('TRUST_CHECKOUT', 'The checkout changed during compilation.');
  }
  const rows = [...await resolveCapabilities(plan, policy.executableDirs, roots, usedProviders(plan, authority).runtime), ...boundPlugins(plan, authority)];
  requireCapabilities(rows, policy.capabilities);
  requireProviders(usedProviders(plan, authority), policy.providers);
  await verifyCheckout(options.tree, initial, policy.linkedRoots);
  await verifyStore(authority, roots, store);
  if ((await readGrant(store, family)).grantId !== grantId) deny('TRUST_POLICY_CHANGED', 'The grant changed during preflight.');

  const capabilities = rows.map(({ capability }) => capability);
  const report = { version, tree: tree.root, grantId, approved: true, capabilities: summarizeCapabilities(capabilities) };
  const executables = capabilities.filter(({ kind }) => kind === 'executable').map(({ id, scope }) => ({ id, ...scope }));
  // Only rows that passed `requireCapabilities` get here, so each mount is one the grant names.
  return {
    plan, executables, mounts: approvedMounts(capabilities), report, plugins,
    imageGrants: approvedImageSources(policy.capabilities),
  };
}

export async function checkTrust(options, authority) {
  return (await preflight(options, authority)).report;
}

// The effect receives the checked snapshot and canonical executable paths.
export async function withApprovedPlan(options, authority, effect) {
  return effect(await preflight(options, authority));
}
