// Plans assigned to people (routes/plans.js /:id/assignees, db/assignments.js):
// the words and lists the plan screens show. Pure: no DOM, no fetch.
// An assignee is { username, status: 'not_started'|'in_progress'|'done',
// doneAt?, removed? }; `time` formats an ISO time ("7:40 PM").

// One assignee's status line: "not started", "in progress", "done 7:40 PM",
// "removed it" (they took it off their plans).
export function statusText(a, time) {
  if (a.status === 'done') return a.doneAt ? `done ${time(a.doneAt)}` : 'done';
  if (a.status === 'in_progress') return 'in progress';
  return a.removed ? 'removed it' : 'not started';
}

// The editor's "who it's for" row: "Only you", "You and @flagpost",
// "You and 3 people".
export function whoFor(assignees = []) {
  if (!assignees.length) return 'Only you';
  if (assignees.length === 1) return `You and @${assignees[0].username}`;
  return `You and ${assignees.length} people`;
}

// The owner's card footer: { who: '@flagpost' | '@a, @b' | '@a +2', status }
// with status "done 7:40 PM" (one person) or "1 of 3 done"; null if nobody.
export function withLine(assignees = [], time) {
  if (!assignees.length) return null;
  const names = assignees.map((a) => '@' + a.username);
  const who = names.length <= 2 ? names.join(', ') : `${names[0]} +${names.length - 1}`;
  if (assignees.length === 1)
    return { who, status: statusText(assignees[0], time), done: assignees[0].status === 'done' };
  const done = assignees.filter((a) => a.status === 'done').length;
  return { who, status: `${done} of ${assignees.length} done`, done: done === assignees.length };
}

// Home's "planned" list: my upcoming not-done plans and the one-off plans
// assigned to me (routines stay off Home), by date, then assigned after mine
// on the same day; at most `max`.
export function homePlanned(mine = [], assigned = [], today, max = 3) {
  const own = mine.filter((p) => p.plannedFor >= today && !p.done);
  const theirs = assigned.filter((p) => p.kind === 'plan' && p.plannedFor >= today);
  return own
    .concat(theirs)
    .sort((a, b) =>
      a.plannedFor < b.plannedFor ? -1 : a.plannedFor > b.plannedFor ? 1 : (a.from ? 1 : 0) - (b.from ? 1 : 0),
    )
    .slice(0, max);
}

// The assign sheet's friends list: not assigned yet, matching `filter`
// (a username prefix or substring, case-insensitive), by username.
export function pickable(friends = [], filter = '') {
  const f = String(filter).trim().toLowerCase().replace(/^@/, '');
  return friends.filter((x) => !x.assigned && (!f || x.username.includes(f)));
}

// The new full list after adding / removing one username (the PUT body).
export function nextAssignees(assignees = [], username, add) {
  const names = assignees.map((a) => a.username).filter((n) => n !== username);
  return add ? names.concat(username) : names;
}
