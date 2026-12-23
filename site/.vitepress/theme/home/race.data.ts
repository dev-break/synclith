import { readFileSync } from 'node:fs';
import { defineLoader } from 'vitepress';

/** One measured case. Times are medians in milliseconds. */
export interface RaceCase {
  network: string;
  situation: string;
  baseline: Measured;
  synclith: Measured;
}

export interface Measured {
  ready: number;
  verified: number;
  requests: number;
  bytes: number;
}

export interface RaceData {
  runs: number;
  date: string;
  networks: string[];
  situations: string[];
  cases: RaceCase[];
}

interface Row {
  kind: string;
  app: 'baseline' | 'optimized';
  protocol: string;
  profile: string;
  scenario: string;
  readyMs: { median: number };
  verifiedMs: { median: number };
  requests: { median: number };
  bytes: { median: number };
}

declare const data: RaceData;
export { data };

const SOURCE = '../../../../benchmarks/results/client.json';

/** Takes the numbers from the benchmark itself, so that the page cannot disagree with it. */
export default defineLoader({
  watch: [SOURCE],
  load(): RaceData {
    const report = JSON.parse(readFileSync(new URL(SOURCE, import.meta.url), 'utf8')) as {
      environment: { runs: number; date: string };
      results: Row[];
    };
    const rows = report.results.filter(({ kind }) => kind === 'load');
    const networkOf = (row: Row) => `${row.profile}|${row.protocol}`;
    const measured = (row: Row): Measured => ({
      ready: row.readyMs.median,
      verified: row.verifiedMs.median,
      requests: row.requests.median,
      bytes: row.bytes.median,
    });
    const cases = rows
      .filter(({ app }) => app === 'baseline')
      .map((row) => {
        const other = rows.find(
          (candidate) =>
            candidate.app === 'optimized' &&
            networkOf(candidate) === networkOf(row) &&
            candidate.scenario === row.scenario,
        )!;
        return {
          network: networkOf(row),
          situation: row.scenario,
          baseline: measured(row),
          synclith: measured(other),
        };
      });
    return {
      runs: report.environment.runs,
      date: report.environment.date,
      networks: [...new Set(cases.map(({ network }) => network))],
      situations: [...new Set(cases.map(({ situation }) => situation))],
      cases,
    };
  },
});
