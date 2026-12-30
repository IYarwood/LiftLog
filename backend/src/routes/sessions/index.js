// /api/sessions (mounted with requireAuth in app.js). The handlers live in
// the modules next to this file; this is the whole route table.
//
// ORDER MATTERS: Express tries routes in registration order, so a specific
// path (/active) must come before the param route that would also match it
// (/:id). Pinned by test/sessions-routes-order.test.js.
const router = require('express').Router();
const crud = require('./crud');
const { finishSession } = require('./finish');
const exercises = require('./exercises');
const sets = require('./sets');

router.get('/', crud.listSessions);
router.get('/active', crud.getActiveSession);
router.get('/:id', crud.getSession);
router.post('/', crud.createSession);
router.patch('/:id/finish', finishSession);
router.delete('/:id', crud.deleteSession); // ?discard=1|empty: discardSession

router.post('/:id/exercises', exercises.addExercise);
router.put('/:id/exercises/order', exercises.reorderExercises);
router.post('/:id/exercises/:exId/swap', exercises.swapExercise);
router.delete('/:id/exercises/:exId', exercises.removeExercise);

router.post('/:id/exercises/:exId/sets', sets.addSet); // with parentSetId: drops.addDrop
router.patch('/:id/exercises/:exId/sets/:setId', sets.updateSet);
router.delete('/:id/exercises/:exId/sets/:setId', sets.deleteSet);

module.exports = router;
