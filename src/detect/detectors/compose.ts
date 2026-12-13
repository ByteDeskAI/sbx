import type { Detector } from '../port.ts';
import { parseCompose } from '../../compose/reader.ts';
import { fact } from '../facts.ts';
import { eachFile } from '../text.ts';

// The Compose reader that `inventory` and `plan` use, as a detector. It reads the base files at the
// root. Override files are layered by Compose itself, so they are left alone.
export const composeDetector: Detector = {
  type: 'compose',
  tiers: ['declared'],
  files: ['/compose.yaml', '/compose.yml', '/docker-compose.yaml', '/docker-compose.yml'],
  detect: ({ files, serviceOf, warn }) => eachFile(files, warn, async (file) => {
    const { workloads } = await parseCompose(file.text, file.path, { redactErrors: true });
    return workloads.flatMap((workload) => {
      const { id, location: { line } } = workload;
      const need = typeof workload.image === 'string' && !workload.image.includes('$') ? serviceOf(workload.image) : undefined;
      const command = workload.command ?? workload.entrypoint;
      const build = workload.build?.dockerfile ?? workload.build?.context;
      return [
        fact('workload', { workload: id, image: workload.image, build }, file, line),
        // Only an image a recipe knows is a backing service. Any other image is the app itself.
        ...(need?.recipe ? [fact('service-need', { service: need.service, version: need.version, image: need.image }, file, line)]
          : []),
        ...(command?.length ? [fact('start-command', { workload: id, command: [command].flat().join(' ') }, file, line)] : []),
        ...workload.ports.flatMap(port => 'target' in port && typeof port.target === 'number'
          ? [fact('port', { workload: id, port: port.target }, file, port.location.line)] : []),
        // Key names only. The values stay in the file.
        ...workload.environment.map(({ key, location }) => fact('environment-key', { key, workload: id }, file, location.line)),
      ];
    });
  }),
};
