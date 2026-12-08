export interface PreserveOptions {
  columns?: string[];
  chunk?: number;
  quiet?: boolean;
  filter?: (row: Record<string, unknown>) => boolean;
}

export type PreservePlanEntry = [string, PreserveOptions];

export declare const PRESERVE_TABLES: string[];
export declare function intersectColumns(
  oldCols: string[],
  newCols: string[],
  opts?: { columns?: string[] },
): string[];

export declare function buildPreservePlan(cutoff?: number): PreservePlanEntry[];
