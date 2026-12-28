export interface E2eTest {
  project: string;
  status: string;
  ms: number;
}
export function testsOf(report: unknown): Map<string, E2eTest>;
export function problems(input: {
  results: Record<string, string | undefined>;
  listed: Map<string, unknown>;
  ran: Map<string, E2eTest> | null;
}): string[];
export function table(ran: Map<string, E2eTest>): string;
