import type { Detector, Lookup, Contribution } from '../port.ts';
import type { Content } from '../text.ts';
import { fact } from '../facts.ts';
import { eachFile, yamlDocuments, yamlList as list, yamlMap as map, yamlScalar as scalar } from '../text.ts';

const folders = ['k8s', 'kubernetes', 'kube', 'deploy', 'deployment', 'deployments', 'manifests'];
const workloadKinds = ['Deployment', 'StatefulSet', 'DaemonSet'];
const probes = ['readinessProbe', 'livenessProbe', 'startupProbe'];

import type { YamlNode } from '../../compose/yaml.ts';
type Label = ReturnType<typeof scalar>;
interface Found {
  pods: {name: string; labels: Map<string, Label>}[];
  services: {name: string; file: Content; ports: {port: number; line: number}[]; selector: [string, Label][]}[];
}
function text(node?: YamlNode): string | undefined {
  const value = scalar(node);
  return typeof value === 'string' && value.trim() ? value : undefined;
}
// An image or name written as an expression is known only when a tool renders the file.
const fixed = (value?: string) => (value && !/[${]/.test(value) ? value : undefined);
const strings = (node?: YamlNode) => list(node).map(scalar).filter((item) => typeof item === 'string' || typeof item === 'number').map(String);

// A Deployment, StatefulSet or DaemonSet runs a pod template. Its first container is the app.
function workload(name: string, spec: ReturnType<typeof map>, file: Content, at: number, serviceOf: Lookup) {
  const pod = map(map(spec.get('template')).get('spec'));
  const containers = list(pod.get('containers')).map(map);
  const main = containers[0] ?? map();
  const image = fixed(text(main.get('image')));
  const need = image ? serviceOf(image) : undefined;
  const facts = [fact('workload', { workload: name, image }, file, at, image && `image: ${image}`)];
  // Only an image a recipe knows is a backing service. Any other image is the app itself.
  if (need?.recipe) {
    facts.push(fact('service-need', { service: need.service, version: need.version, image }, file, main.get('image')?.location.line,
      `image: ${image}`));
  }
  const command = [...strings(main.get('command')), ...strings(main.get('args'))];
  if (command.length) {
    facts.push(fact('start-command', { workload: name, command: command.join(' ') }, file,
      (main.get('command') ?? main.get('args'))?.keyLocation?.line));
  }
  for (const container of containers) {
    for (const item of list(container.get('ports'))) {
      const port = scalar(map(item).get('containerPort'));
      if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) continue;
      facts.push(fact('port', { workload: name, port }, file, item.location.line));
    }
    // The name of each variable. `value`, `valueFrom` and `envFrom` are never looked at.
    for (const item of list(container.get('env'))) {
      const key = text(map(item).get('name'));
      if (key) facts.push(fact('environment-key', { key, workload: name }, file, item.location.line));
    }
  }
  const probe = probes.map((kind) => map(map(main.get(kind)).get('httpGet')).get('path')).find((node) => text(node)?.startsWith('/'));
  if (probe) facts.push(fact('health-path', { workload: name, path: text(probe)?.split(/[?#]/)[0] }, file, probe.location.line));
  const labels = new Map([...map(map(map(spec.get('template')).get('metadata')).get('labels'))].map(([key, node]) => [key, scalar(node)]));
  return { facts, pod: { name, labels } };
}

function read(file: Content, serviceOf: Lookup, found: Found) {
  // A Helm template is not YAML until Helm renders it, and rendering means running it.
  if (file.text.includes('{{') || !/^apiVersion:/m.test(file.text) || !/^kind:/m.test(file.text)) return [];
  const facts: Contribution[] = [];
  for (const document of yamlDocuments(file).map(map)) {
    const kind = text(document.get('kind'));
    const name = fixed(text(map(document.get('metadata')).get('name')));
    // Secret and ConfigMap data, and every other kind, are left alone.
    if (!text(document.get('apiVersion')) || !name) continue;
    const spec = map(document.get('spec'));
    const at = map(document.get('metadata')).get('name')?.location.line ?? 1;
    if (kind && workloadKinds.includes(kind)) {
      const result = workload(name, spec, file, at, serviceOf);
      facts.push(...result.facts);
      found.pods.push(result.pod);
    } else if (kind === 'Service') {
      const ports = list(spec.get('ports')).flatMap((item) => {
        const target = scalar(map(item).get('targetPort')) ?? scalar(map(item).get('port'));
        return typeof target === 'number' && Number.isInteger(target) && target >= 1 && target <= 65535
          ? [{ port: target, line: item.location.line ?? 1 }] : [];
      });
      found.services.push({ name, file, ports, selector: [...map(spec.get('selector'))].map(([key, node]) => [key, scalar(node)]) });
    }
  }
  return facts;
}

// Plain Kubernetes manifests in the usual folders. A manifest states the image, ports, variables
// and probes of each workload. Kustomize and Helm are not rendered.
export const kubernetesDetector: Detector = {
  type: 'kubernetes',
  tiers: ['declared'],
  files: [
    ...folders.flatMap((folder) => [`**/${folder}/**/*.yaml`, `**/${folder}/**/*.yml`]),
    '**/charts/*/templates/**/*.yaml', '**/charts/*/templates/**/*.yml',
  ],
  async detect({ files, serviceOf, warn }) {
    const found: Found = { pods: [], services: [] };
    const facts = await eachFile(files, warn, (file) => read(file, serviceOf, found));
    // A Service's ports belong to the one workload its selector picks, or else to its own name.
    for (const { name, file, ports, selector } of found.services) {
      const picked = selector.length ? found.pods.filter(({ labels }) => selector.every(([key, value]) => labels.get(key) === value)) : [];
      const names = [...new Set(picked.map((pod) => pod.name))];
      facts.push(...ports.map(({ port, line }) => fact('port', { workload: names.length === 1 ? names[0] : name, port }, file, line)));
    }
    return facts;
  },
};
