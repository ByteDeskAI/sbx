// Flag kinds in the form `parseArgs` takes. A command lists the flags it accepts by kind, and the
// dispatcher parses with the union of every registered command's table.
export const text = Object.freeze({ type: 'string' });
export const list = Object.freeze({ type: 'string', multiple: true });
export const flag = Object.freeze({ type: 'boolean' });

// What the envelope reports when a command fails with an error that carries no code of its own.
export const failures = {
  discovery: { code: 'DISCOVERY_FAILED', message: 'Could not complete inventory discovery.' },
  trust: { code: 'TRUST_FAILED', message: 'Could not complete the trust operation.' },
  run: { code: 'RUN_FAILED', message: 'Could not complete the run operation.' },
  plan: { code: 'PLAN_FAILED', message: 'Could not complete plan compilation.' },
  plugin: { code: 'PLUGIN_FAILED', message: 'Could not complete the plug-in operation.' },
};

for (const failure of Object.values(failures)) Object.freeze(failure);
Object.freeze(failures);
