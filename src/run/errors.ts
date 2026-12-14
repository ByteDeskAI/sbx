import type { SourceLocation } from '../errors.ts';

export interface RunFailureDetails {
  readonly from?: import('./journal.ts').RunStatus;
  readonly to?: import('./journal.ts').RunStatus;
  readonly location?: SourceLocation;
  readonly exitCode?: number | null | undefined;
  readonly step?: string;
  readonly runId?: string;
  readonly log?: string;
  readonly issues?: readonly import('./controller.ts').Issue[];
  readonly plugin?: string;
  readonly pluginCode?: string;
  readonly refused?: boolean;
  readonly sqlstate?: string;
}

export class RunError<TCode extends string = string> extends Error {
  readonly code: TCode;
  declare exitCode?: number | null;
  declare step?: string;
  declare runId?: string;
  declare log?: string;
  declare location?: SourceLocation;

  constructor(code: TCode, message: string, details?: RunFailureDetails) {
    super(message);
    this.code = code;
    Object.assign(this, details);
  }
}
