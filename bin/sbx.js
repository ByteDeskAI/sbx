#!/usr/bin/env node
import { fileURLToPath } from 'node:url';
import { commands, dispatch } from '../src/commands/index.ts';

// Trust pins the launcher, so its path is taken here, from the executable itself.
const exitCode = await dispatch(commands, process.argv.slice(2), { launcher: fileURLToPath(import.meta.url) });
if (exitCode) process.exitCode = exitCode;
