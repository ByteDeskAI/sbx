export interface SourceLocation {
  readonly file: string;
  readonly path?: string;
  readonly line?: number;
  readonly column?: number;
}

export class DiscoveryError<TCode extends string = string> extends Error {
  readonly code: TCode;
  readonly location: SourceLocation | undefined;

  constructor(code: TCode, message: string, location?: SourceLocation) {
    super(message);
    this.code = code;
    this.location = location;
  }
}
