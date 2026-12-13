import { field, list, text } from './wire.ts';
import { RunError } from '../errors.ts';
import { imageName } from './manifests.ts';

export interface Distribution {
  name: 'kind' | 'k3s' | 'minikube' | 'docker-desktop' | 'unknown';
  cluster?: string;
  tested: boolean;
}

// Images are local only: sbx never pulls, and a pod's pull policy is `Never`. An image must already
// be on every node. Loading one is a separate step that the operator runs.

/** The full name a node lists an image under: `busybox:1.37` is `docker.io/library/busybox:1.37`. */
export function canonicalImage(reference: string): string | undefined {
  if (typeof reference !== 'string' || !imageName.test(reference) || reference.includes('//')) return undefined;
  const [first = '', ...rest] = reference.split('/');
  const hosted = rest.length > 0 && (/[.:]/.test(first) || first === 'localhost');
  const path = hosted ? reference : 'docker.io/' + (rest.length ? reference : 'library/' + reference);
  const last = path.slice(path.lastIndexOf('/') + 1);
  return last.includes(':') || last.includes('@') ? path : path + ':latest';
}

/** Which local cluster tool made these nodes. Only kind is tested. */
export function distribution(nodes: unknown[]): Distribution {
  const [node] = nodes;
  const provider = text(field(node, 'spec', 'providerID')) ?? '';
  const labels = field(node, 'metadata', 'labels');
  const kind = /^kind:\/\/[^/]+\/([^/]+)\//.exec(provider)?.[1];
  if (kind) return { name: 'kind', cluster: kind, tested: true };
  if (provider.startsWith('k3s://') || field(labels, 'node.kubernetes.io/instance-type') === 'k3s') return { name: 'k3s', tested: false };
  const cluster = text(field(labels, 'minikube.k8s.io/name'));
  if (cluster) return { name: 'minikube', cluster, tested: false };
  if (field(node, 'metadata', 'name') === 'docker-desktop') return { name: 'docker-desktop', tested: false };
  return { name: 'unknown', tested: false };
}

/**
 * How to load an image into the cluster. sbx prints this and runs nothing. A later image source
 * provider can own the step by replacing this one function.
 */
export function loadCommand(reference: string, { name, cluster }: Partial<Distribution> = {}): string | undefined {
  if (name === 'kind') return `kind load docker-image ${reference} --name ${cluster}`;
  if (name === 'minikube') return `minikube image load ${reference} --profile ${cluster}`;
  if (name === 'k3s') return `k3d image import ${reference}`;
  return undefined;
}

/**
 * Looks for an image on every node, from the node list. Returns the canonical reference a pod uses,
 * or `undefined` when a node lacks the image. A node lists a loaded image after a few seconds, and
 * lists only its largest images when it holds very many. The kubelet resolves a loaded image by its
 * tag only, so the tag is the reference: with pull policy `Never` it names what the node holds.
 */
export function imageOnNodes(nodes: unknown[], reference: string): string | undefined {
  const wanted = canonicalImage(reference);
  if (!wanted || !nodes.length) return undefined;
  const holds = (node: unknown) => list(field(node, 'status', 'images'))
    .some((image) => list(field(image, 'names')).includes(wanted));
  return nodes.every(holds) ? wanted : undefined;
}

export function missingImage(reference: string, cluster: Distribution): RunError {
  const command = loadCommand(reference, cluster);
  return new RunError('IMAGE_NOT_LOCAL', `The image "${reference}" is not on every node of the cluster. sbx does not pull ` +
    `or load images.${command ? ` Load it first: \`${command}\`.` : ' Load it into the cluster first.'}`);
}
