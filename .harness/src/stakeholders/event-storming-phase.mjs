// Whether a tactical design run starts with event storming: the approved requirements have rules to work from and the user has not confirmed
// the result for them. A run that only revises an existing design, or repairs a gap a later stage reported, goes straight to the design,
// unless the rules changed under the confirmed result.
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { mergedStageId } from '../workflow/worktree-stages.mjs';
import { STORM_VERSION, activities, outdatedMethod, emptyStorm, requirementsGap, stormStep } from './event-storming.mjs';

export const EVENT_STORMING_GUIDE = '.harness/internal-skills/event-storming/GUIDE.md';

const readStorm = (root, planSetId) => {
  try { const storm = JSON.parse(readFileSync(join(root, '.io/runtime/stakeholders', planSetId, 'event-storming/storm.json'), 'utf8')); return storm?.version === STORM_VERSION ? storm : null; } catch { return null; }
};

// The user's decisions on open points that requirements.md does not hold yet, as text; null when there are none.
export const decidedGaps = (root, planSetId) => { const storm = planSetId && readStorm(root, planSetId); return storm ? requirementsGap(storm) : null; };

export function eventStormingStep(root, planSetId) {
  let parts;
  const read = (name) => readFileSync(join(root, 'docs/specs', planSetId, name), 'utf8');
  let analysis = '';
  try { analysis = read('stakeholder-analysis.md'); } catch { /* the requirements may come without one */ }
  try { parts = activities(read('requirements.md'), analysis); } catch { return null; }
  if (!parts) return null;
  return stormStep(readStorm(root, planSetId) ?? emptyStorm(), parts);
}

export function eventStormingFirst({ root, planSetId, stageId, context = {} }) {
  if (mergedStageId(stageId) !== 'tactical-design' || !planSetId || !existsSync(join(root, EVENT_STORMING_GUIDE))) return false;
  const designed = existsSync(join(root, 'docs/specs', planSetId, 'tactical-design.md'));
  // What the user says while the result still waits for the confirmation is about that result, not about the old design.
  const storm = readStorm(root, planSetId), waiting = storm && (!storm.confirmed_by || outdatedMethod(storm)) && Object.keys({ ...storm.activities, ...storm.work }).length > 0;
  const step = eventStormingStep(root, planSetId);
  // A confirmed result covered every activity there was: whatever it still needs came with the requirements since, a new activity too.
  if (designed && !waiting && !storm?.confirmed_by && !(storm && ['update', 'probe'].includes(step)) && (context.user_revision || context.reopen?.reason === 'dependency_gap')) return false;
  return step !== null && step !== 'done';
}
