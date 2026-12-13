import type { Detector, Contribution } from '../port.ts';
import type { Content } from '../text.ts';
import type { Data } from '../../compose/yaml.ts';
import { fact } from '../facts.ts';
import { imageParts, plainVersion, runtimeOfImage, runtimeOfName } from '../hints.ts';
import { dirname, eachFile, invalidFile, isObject, keyLine, parseJson } from '../text.ts';

// Resolves a path written in the file against the file's folder. Returns undefined outside the tree.
function treePath(folder: string, path: string) {
  const parts = [];
  for (const part of [...(folder === '.' ? [] : folder.split('/')), ...path.split('/')]) {
    if (part === '..') {
      if (!parts.length) return undefined;
      parts.pop();
    } else if (part && part !== '.') parts.push(part);
  }
  return path.startsWith('/') || path.includes('$') ? undefined : parts.join('/') || undefined;
}

const strings = (value: Data | undefined) => [value].flat().filter((item): item is string => typeof item === 'string' && !!item.trim());

function read(file: Content) {
  const data = parseJson(file, { comments: true });
  if (!isObject(data)) throw invalidFile(file, 1, 'Expected a JSON object.');
  const line = (key: string, ...within: string[]) => keyLine(file.text, key, ...within);
  // With a Compose file the dev container is one of its services.
  const workload = typeof data['service'] === 'string' && data['service'] ? data['service'] : 'web';
  const facts: Contribution[] = [];

  const image = typeof data['image'] === 'string' && !data['image'].includes('$') ? data['image'].trim() : undefined;
  const dockerfile = [(isObject(data['build']) && data['build']['dockerfile']), data['dockerFile']].find((path): path is string => typeof path === 'string' && !!path);
  if (image || dockerfile) {
    const key = image ? 'image' : (isObject(data['build']) && data['build']['dockerfile']) ? 'dockerfile' : 'dockerFile';
    facts.push(fact('workload', { workload, image, build: dockerfile }, file, line(key), image && `"image": "${image}"`));
  }
  const runtime = image && runtimeOfImage(image);
  if (runtime) facts.push(fact('runtime-version', runtime, file, line('image'), `"image": "${image}"`));

  for (const [feature, options] of Object.entries(isObject(data['features']) ? data['features'] : {})) {
    const name = runtimeOfName(imageParts(feature).name ?? '');
    const version = plainVersion(isObject(options) ? options['version'] : options);
    if (name) facts.push(fact('runtime-version', { runtime: name, version }, file, line(feature, 'features'), feature));
  }
  for (const entry of Array.isArray(data['forwardPorts']) ? data['forwardPorts'] : []) {
    const [, host, port] = /^(?:([\w.-]+):)?(\d+)$/.exec(String(entry)) ?? [];
    if (Number(port) >= 1 && Number(port) <= 65535) {
      facts.push(fact('port', { workload: host ?? workload, port: Number(port) }, file, line('forwardPorts')));
    }
  }
  for (const path of strings(data['dockerComposeFile']).map((item) => treePath(dirname(file.path), item)).filter(Boolean)) {
    facts.push(fact('compose-file', { path }, file, line('dockerComposeFile')));
  }

  // The command is reported so a person can see it. Nothing here runs it.
  const setup = data['postCreateCommand'];
  const commands: [string | undefined, Data | undefined][] = isObject(setup) ? Object.entries(setup) : [[undefined, setup]];
  for (const [name, command] of commands) {
    const text = strings(command).join(' ');
    const at = name ? line(name, 'postCreateCommand') : line('postCreateCommand');
    if (text) facts.push(fact('setup-command', { workload, name, command: text }, file, at));
  }
  for (const section of ['containerEnv', 'remoteEnv']) {
    for (const key of Object.keys(isObject(data[section]) ? data[section] : {})) {
      facts.push(fact('environment-key', { key, workload }, file, line(key, section)));
    }
  }
  return facts;
}

// A dev container file says which image the app is developed in and which ports it forwards.
export const devContainersDetector: Detector = {
  type: 'dev-containers',
  tiers: ['declared'],
  files: ['/.devcontainer/devcontainer.json', '/.devcontainer.json'],
  detect: ({ files, warn }) => eachFile(files, warn, read),
};
