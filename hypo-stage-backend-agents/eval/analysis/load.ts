import fs from 'fs';
import path from 'path';
import type { Corpus, Fixture, ResultLine } from '../harness/types';
import { FEATURES } from '../harness/types';

export const DATASET_DIR = path.join(__dirname, '..', 'dataset');

export interface Dataset {
  corpora: Map<string, Corpus>;
  fixtures: Map<string, Fixture>;
}

function readJsonDir<T>(dir: string): T[] {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter(f => f.endsWith('.json'))
    .sort()
    .map(f => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) as T);
}

/** Loads every corpus and fixture of the dataset (labels as they are now, not as they were run). */
export function loadDataset(dir = DATASET_DIR): Dataset {
  const corpora = new Map(readJsonDir<Corpus>(path.join(dir, 'corpora')).map(c => [c.id, c]));
  const fixtures = new Map<string, Fixture>();
  for (const feature of FEATURES) {
    for (const f of readJsonDir<Fixture>(path.join(dir, feature))) fixtures.set(f.id, f);
  }
  return { corpora, fixtures };
}

export function readResultLines(file: string): ResultLine[] {
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter(l => l.trim())
    .map((l, i) => {
      try {
        return JSON.parse(l) as ResultLine;
      } catch (e) {
        throw new Error(`${file}:${i + 1}: invalid JSON (${(e as Error).message})`);
      }
    });
}

export interface LoadOptions {
  includeExamples?: boolean;
  /** Only these model keys (default: all). */
  models?: string[] | null;
}

export interface LoadedLines {
  lines: ResultLine[];
  /** Lines removed because they failed on rate limits, overload or connection errors. */
  infraFailures: number;
  /** Lines replaced by a later line for the same fixture × model × repetition. */
  duplicates: number;
  /** Lines whose fixture is not in the dataset (renamed or removed). */
  unknownFixtures: string[];
  commits: string[];
  warnings: string[];
}

/**
 * Reads result files in order. A later line for the same fixture × model × repetition replaces an
 * earlier one, so a resumed or rerun file can simply be listed after the original.
 */
export function loadLines(files: string[], dataset: Dataset, options: LoadOptions = {}): LoadedLines {
  const byKey = new Map<string, ResultLine>();
  let duplicates = 0;
  for (const file of files) {
    for (const line of readResultLines(file)) {
      const key = `${line.fixtureId}|${line.model}|${line.rep}`;
      if (byKey.has(key)) duplicates++;
      byKey.set(key, line);
    }
  }
  let infraFailures = 0;
  const unknown = new Set<string>();
  const lines: ResultLine[] = [];
  for (const line of byKey.values()) {
    if (options.models && !options.models.includes(line.model)) continue;
    const fixture = dataset.fixtures.get(line.fixtureId);
    if (!fixture) {
      unknown.add(line.fixtureId);
      continue;
    }
    if (fixture.example && !options.includeExamples) continue;
    if (line.status === 'failed' && line.failureKind === 'infra') {
      infraFailures++;
      continue;
    }
    lines.push(line);
  }
  const commits = [...new Set(lines.map(l => l.commit ?? 'unknown'))].sort();
  const warnings: string[] = [];
  if (commits.length > 1) warnings.push(`lines come from ${commits.length} commits: ${commits.join(', ')}`);
  if (commits.some(c => c.endsWith('+dirty'))) warnings.push('some lines were run from a dirty working tree');
  if (unknown.size > 0) warnings.push(`${unknown.size} fixture(s) not in the dataset: ${[...unknown].join(', ')}`);
  if (infraFailures > 0) warnings.push(`${infraFailures} line(s) failed on infrastructure errors and were excluded`);
  return { lines, infraFailures, duplicates, unknownFixtures: [...unknown], commits, warnings };
}
