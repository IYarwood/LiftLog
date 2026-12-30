// Planned-row targets (targetReps / targetDuration / targetWeight) sent with
// POST .../sets, for a set (./sets.js) or a drop (./drops.js).
const { MAX_DURATION, MAX_WEIGHT } = require('../../validation/setFields');
const { isTimed } = require('../../validation/tracking');
const { round2 } = require('./shared');

// A planned row's targetReps (same range as a plan's reps, validation/plan.js).
const MAX_TARGET_REPS = 100;

// Planned-row targets (POST .../sets): valid values and the 400 messages.
const isTargetReps = (n) => Number.isInteger(n) && n >= 1 && n <= MAX_TARGET_REPS;
const isTargetDuration = (n) => Number.isInteger(n) && n >= 1 && n <= MAX_DURATION;
const isTargetWeight = (n) => typeof n === 'number' && n >= 0 && n <= MAX_WEIGHT;
const TARGET_ERRORS = Object.freeze({
  liveOnly: 'targetReps/targetDuration/targetWeight are for a live workout (?live=1)',
  repsAndDuration: 'a planned row has targetReps or targetDuration, not both',
  reps: `targetReps must be a whole number from 1 to ${MAX_TARGET_REPS}`,
  duration: `targetDuration must be a whole number of seconds from 1 to ${MAX_DURATION}`,
  weight: `targetWeight must be 0–${MAX_WEIGHT}, with targetReps or targetDuration`,
});

// A target of the wrong kind for an exercise that logs `tracks`: its 400
// message, or null.
function targetKindError(tracks, tReps, tDur) {
  if (tReps !== null && isTimed(tracks)) return 'this exercise logs time: use targetDuration';
  if (tDur !== null && !isTimed(tracks)) return "this exercise doesn't log time: use targetReps";
  return null;
}

// Targets of a planned row (POST .../sets): { tReps, tWeight, tDur } or { error }.
// `drop`: a drop may carry a target weight alone (see the route above).
function readSetTargets(body, live, drop = false) {
  const tReps = body.targetReps ?? null,
    tWeight = body.targetWeight ?? null;
  const tDur = body.targetDuration ?? null;
  if ((tReps !== null || tWeight !== null || tDur !== null) && !live) return { error: TARGET_ERRORS.liveOnly };
  if (tReps !== null && tDur !== null) return { error: TARGET_ERRORS.repsAndDuration };
  if (tReps !== null && !isTargetReps(tReps)) return { error: TARGET_ERRORS.reps };
  if (tDur !== null && !isTargetDuration(tDur)) return { error: TARGET_ERRORS.duration };
  if (tWeight !== null && ((!drop && tReps === null && tDur === null) || !isTargetWeight(tWeight))) {
    return { error: TARGET_ERRORS.weight };
  }
  return { tReps, tWeight: tWeight === null ? null : round2(tWeight), tDur };
}

module.exports = {
  isTargetReps,
  isTargetDuration,
  isTargetWeight,
  TARGET_ERRORS,
  targetKindError,
  readSetTargets,
};
