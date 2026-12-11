// Muscle groups for library exercises (exercises.muscle_group).
// A fixed list, in display order. Exactly one per exercise; NULL means "not
// given one yet" and shows as misc. The same list (and order) is in
// frontend/js/muscleGroups.js and in the CHECK constraint added by
// migrations/2026-12-07-muscle-groups.sql ('cardio' added by 2026-12-11-cardio.sql).

const MUSCLE_GROUPS = ['chest', 'back', 'shoulders', 'arms', 'quads', 'hams/glutes', 'core', 'cardio', 'misc'];

// For a request body field that may be absent:
//   undefined          -> { group: undefined }  (not sent: leave as is / NULL on create)
//   null               -> { group: null }       (clear it: shows as misc)
//   one of the list    -> { group }             (case-insensitive, trimmed)
//   anything else      -> { error }             (400)
function parseMuscleGroup(raw) {
  if (raw === undefined) return { group: undefined };
  if (raw === null) return { group: null };
  if (typeof raw === 'string') {
    const g = raw.trim().toLowerCase();
    if (MUSCLE_GROUPS.includes(g)) return { group: g };
  }
  return { error: `group must be one of: ${MUSCLE_GROUPS.join(', ')}` };
}

module.exports = { MUSCLE_GROUPS, parseMuscleGroup };
