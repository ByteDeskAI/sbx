import type { Data } from '../compose/yaml.ts';
import type { Execute } from './client.ts';

export type ColumnType = {
  type: string; native?: string; labels?: string[] | null;
  length?: number | null | undefined; precision?: number | null | undefined; scale?: number | null | undefined;
};
export type Column = ColumnType & {
  name: string; notNull?: boolean; default?: boolean; identity?: boolean; generated?: boolean;
};
export type ForeignKey = {
  schema: string; table: string; columns: string[]; references: string[]; match?: string;
};
export type Table = {
  schema: string; name: string; kind?: string; columns: Column[];
  unique?: { columns: string[]; nullsNotDistinct?: boolean }[];
  foreignKeys?: ForeignKey[];
  oid?: number; ancestors?: number[] | null; partition?: boolean; foreignDescendant?: boolean;
  external?: boolean; created?: string | null; withoutRowid?: boolean;
  readable?: boolean; excluded?: string;
};
export type Row = Record<string, Data>;
export interface Rule { rows?: number; app?: boolean; skip?: string }
export interface Settings {
  schemas: string[]; rows: number; tables: Record<string, Rule>;
  user?: string; name?: string; file?: string;
}
export interface Entry {
  schema: string; table: string; status: string; reason?: string; rows?: number; sqlstate?: string; constraint?: string;
}
export interface Report { seed: number; tables: Entry[] }
export interface Outcome { status?: string; rows?: number; sqlstate?: string; constraint?: string | null }
export type Sql = (statement: string) => Promise<unknown>;
export interface Seeder<Q = Sql> {
  type: string;
  label: string;
  connect(settings: Settings, execute: Execute, signal: AbortSignal, timeoutMs?: number): Q;
  catalog(query: Q, settings: Settings): Promise<Table[]>;
  hasRows(query: Q, table: Table): Promise<boolean>;
  keys(query: Q, table: Table, columns: string[]): Promise<Data[][]>;
  insert(query: Q, table: Table, rows: Row[]): Promise<Outcome>;
  readable(table: Table): boolean;
  excluded(table: Table): string | undefined;
  schemas?(settings: Pick<Settings, 'name' | 'user' | 'file'>): string[];
  file?: boolean;
}
