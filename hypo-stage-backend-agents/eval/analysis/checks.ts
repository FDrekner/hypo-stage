import type { NormalizedSuggestion } from '../harness/features';
import { effectiveHypotheses } from '../harness/seed';
import type { Corpus, ExpectedSuggestion, Fixture, LinkageExpected, ResultLine } from '../harness/types';
import type { LinkageGrade } from './grade';

/**
 * RQ3: what the deterministic checks of the module do. Uses the run trace: the proposals each
 * model call made (`proposals`) and what the checks removed (`dropped`).
 */

export interface DropRecord {
  stage: 'triage' | 'assess';
  /** Kind of the dropped proposal ('assessment' when the whole assessment was dropped). */
  kind: string;
  /** Normalized reason: the check that dropped it. */
  reason: string;
  hypothesis: string | null;
  /** False for "model marked it unrelated", which is the model's decision, not a check. */
  isCheck: boolean;
  /** The proposal would have matched a required label the run missed. */
  falseDrop: boolean;
}

export function normalizeReason(reason: string): string {
  return reason
    .replace(/^confidence [\d.]+ below threshold [\d.]+$/, 'confidence below threshold')
    .replace(/^relevance below [\d.]+$/, 'relevance below threshold');
}

const MODEL_DECISION = 'model marked it unrelated';

/**
 * Classifies each dropped proposal of a pull request or issue run. A drop is false when the
 * proposal would have matched a required label that the run missed. The trace does not keep the
 * payload of a dropped proposal, so it is matched on hypothesis, kind and plan only.
 */
export function analyzeDrops(expected: LinkageExpected, grade: LinkageGrade, dropped: unknown[]): DropRecord[] {
  const missed: Array<ExpectedSuggestion | null> = [...grade.missed];
  const take = (pred: (m: ExpectedSuggestion) => boolean): boolean => {
    const i = missed.findIndex(m => m !== null && pred(m));
    if (i < 0) return false;
    missed[i] = null;
    return true;
  };
  const related = new Set(expected.related);
  const out: DropRecord[] = [];
  for (const raw of dropped as Array<Record<string, any>>) {
    const reason = normalizeReason(String(raw.reason ?? 'unknown'));
    if (raw.step === 'triage') {
      const hypothesis = typeof raw.id === 'string' ? raw.id : null;
      const falseDrop = hypothesis !== null && related.has(hypothesis) && take(m => m.hypothesis === hypothesis && m.kind === 'link');
      out.push({ stage: 'triage', kind: 'assessment', reason, hypothesis, isCheck: true, falseDrop });
      continue;
    }
    const hypothesis = typeof raw.hypothesis === 'string' ? raw.hypothesis : null;
    const kind = String(raw.kind ?? 'unknown');
    let falseDrop = false;
    if (kind === 'assessment') {
      falseDrop = hypothesis !== null && related.has(hypothesis) && take(m => m.hypothesis === hypothesis && m.kind === 'link');
    } else {
      const planning = typeof raw.technicalPlanningId === 'string' ? raw.technicalPlanningId : undefined;
      falseDrop = take(
        m =>
          m.hypothesis === hypothesis &&
          m.kind === kind &&
          (m.planning === undefined || planning === undefined || m.planning === planning),
      );
    }
    out.push({ stage: 'assess', kind, reason, hypothesis, isCheck: reason !== MODEL_DECISION, falseDrop });
  }
  return out;
}

const suggestion = (
  hypothesis: string,
  kind: string,
  planning: string | null,
  payload: Record<string, unknown>,
): NormalizedSuggestion => ({ hypothesis, kind, planning, payload, confidence: 1, rationale: '', evidence: [] });

/**
 * The suggestions the module would have stored had every proposal of the assessment step been
 * kept: every hypothesis the model called related (even below the confidence threshold), and
 * every part of its assessment. Candidates dropped before assessment (triage) cannot be rebuilt,
 * since no assessment was made for them.
 */
export function rebuildWithoutChecks(line: ResultLine, fixture: Fixture, corpus: Corpus | null): NormalizedSuggestion[] {
  if (line.status === 'failed' || !corpus) return [];
  const hypotheses = new Map(effectiveHypotheses(corpus, fixture).map(h => [h.key, h]));
  const out: NormalizedSuggestion[] = [];
  for (const p of (line.proposals ?? []) as Array<Record<string, any>>) {
    const hypothesis: string | null = typeof p.hypothesis === 'string' ? p.hypothesis : null;
    const m = p.model ?? {};
    if (!hypothesis || !m.related) continue;
    if (fixture.feature === 'issue') {
      if (m.evidenceType === 'unrelated') continue;
      out.push(suggestion(hypothesis, 'link', null, {}));
      if (m.evidenceType === 'trigger_fired') out.push(suggestion(hypothesis, 'status_change', null, { status: 'Trigger-Fired' }));
      continue;
    }
    out.push(suggestion(hypothesis, 'link', null, {}));
    const progress: Array<{ technicalPlanningId: string; effect: string }> = m.planningProgress ?? [];
    for (const pp of progress) out.push(suggestion(hypothesis, 'planning_progress', pp.technicalPlanningId, { effect: pp.effect }));
    const h = hypotheses.get(hypothesis);
    if (m.reassessment && h) {
      const levels = { uncertainty: m.reassessment.uncertainty ?? h.uncertainty, impact: m.reassessment.impact ?? h.impact };
      out.push(
        suggestion(hypothesis, 'reassessment', progress[0]?.technicalPlanningId ?? null, {
          ...levels,
          previous: { uncertainty: h.uncertainty, impact: h.impact },
        }),
      );
    }
    if (m.statusChange?.status) out.push(suggestion(hypothesis, 'status_change', null, { status: m.statusChange.status }));
    if (m.newPlanning) out.push(suggestion(hypothesis, 'new_planning', null, { actionType: m.newPlanning.actionType }));
  }
  return out;
}
