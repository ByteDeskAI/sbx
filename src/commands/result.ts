import type { CommandInput } from './dispatch.ts';
import type { Command } from './registry.ts';

export interface Report { readonly version: number }
export type CommandResult = Report | undefined;

// Infer the report from execute before checking the exit policy for this action.
type ReportingAction<R extends Report> = Omit<Command<CommandInput, R>, 'exitCode'> & {
  exitCode(result: NoInfer<R>): number;
};
export function reporting<R extends Report>(action: ReportingAction<R>): Command<CommandInput, R> {
  return action;
}
