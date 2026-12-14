import { createInterface } from 'node:readline';
import { defaultGrantStore } from '../stores.js';
import { resolveProviders } from '../wiring/index.ts';
import { checkTrust, enrollTrust, reviewTrust, revokeTrust } from './index.js';
import { deny } from './identity.ts';

async function operatorInput(prompt) {
  if (!process.stdin.isTTY) deny('TRUST_OPERATOR_REQUIRED', 'Grant changes require an operator terminal.');
  const input = createInterface({ input: process.stdin, output: process.stderr, terminal: true });
  try {
    process.stderr.write(prompt);
    for await (const line of input) return line.trim();
    deny('TRUST_OPERATOR_REQUIRED', 'No operator confirmation was received.');
  } finally {
    input.close();
  }
}

export async function trustCommand(action, options, launcher) {
  const {
    'grant-store': grantStore = defaultGrantStore(), 'plugin-store': pluginStore, 'linked-root': linkedRoots,
    'exec-dir': executableDirs, ...plan
  } = options;
  const authority = { grantStore, pluginStore, linkedRoots, executableDirs, launcher };
  // A grant covers the providers this machine binds for the tree, as `up` will resolve them.
  if (action !== 'revoke') {
    const bound = await resolveProviders({ tree: plan.tree, profile: plan.profile, pluginStore });
    authority.providers = bound.records;
    authority.plugins = bound.plugins;
  }
  switch (action) {
    case 'review':
      return reviewTrust(plan, authority);
    case 'check':
      return checkTrust(plan, authority);
    case 'enroll': {
      const reviewId = await operatorInput('Paste the review ID to enroll this checkout family: ');
      return enrollTrust(plan, authority, reviewId);
    }
    case 'revoke': {
      const confirmation = await operatorInput('Type revoke to remove the grant for the selected checkout family: ');
      if (confirmation !== 'revoke') deny('TRUST_OPERATOR_REQUIRED', 'Revocation requires explicit confirmation.');
      return revokeTrust(plan.tree, authority);
    }
  }
}
