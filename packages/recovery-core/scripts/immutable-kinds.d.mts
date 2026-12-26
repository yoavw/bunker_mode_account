export interface ExpectedImmutable { kind: string; variable: string; contract: string; source: string }
export interface ExpectedContract { source: string; immutables: ExpectedImmutable[] }
export const EXPECTED_IMMUTABLES: Record<string, ExpectedContract>;
export function outReader(outDir: string): (rel: string) => any | undefined;
export function resolveImmutableKinds(read: (rel: string) => any | undefined, file: string, table?: Record<string, ExpectedContract>): Record<string, string>;
