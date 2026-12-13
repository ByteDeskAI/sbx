import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { commandName } from './branding.ts';
import { machineSettings } from './wiring/settings.ts';

export const defaultGrantStore = () => join(homedir(), `.${commandName}-grants`);
export const defaultRunStore = () => join(homedir(), `.${commandName}-runs`);

// Plug-ins are machine configuration, so the store sits next to the machine settings file.
export const defaultPluginStore = () => join(dirname(machineSettings()), 'plugins');
