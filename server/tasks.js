'use strict';
// Tasks: a note given to one person. They are told straight away, reminded every 24 hours until it is ticked,
// and whoever gave the task is told when it is done.
const REMIND_EVERY = 24 * 3600 * 1000;

function createTasks({ q, id, now, push, sendToUser, roleIn }) {
  const first = (name) => String(name || 'Someone').split(' ')[0];
  const TEXT = {
    task: (who) => `📋 New task from ${who}`,
    'task-reopened': (who) => `📋 ${who} reopened a task`,
    'task-reminder': (who, own) => (own ? '⏰ Reminder: your task' : `⏰ Reminder: task from ${who}`),
    'task-done': (who) => `✅ ${who} finished a task`,
  };
  const VISIBLE = 'JOIN notes n ON n.id = x.note_id AND n.trashed_at IS NULL JOIN members m ON m.workspace_id = n.workspace_id AND m.user_id = x.user_id';
  const unread = (userId) => q.get(`SELECT COUNT(*) AS c FROM notifications x ${VISIBLE} WHERE x.user_id = ? AND x.read_at IS NULL`, userId).c;

  function notify(userId, type, noteId, actorId) {
    const n = q.get('SELECT workspace_id, title, plain_text FROM notes WHERE id = ?', noteId);
    if (!n || !roleIn(n.workspace_id, userId)) return;
    // The newest message about a task replaces the older unread ones, so reminders don't pile up.
    q.run('DELETE FROM notifications WHERE user_id = ? AND note_id = ? AND read_at IS NULL', userId, noteId);
    q.run('INSERT INTO notifications (id, user_id, note_id, type, actor_id, created_at) VALUES (?, ?, ?, ?, ?, ?)', id(), userId, noteId, type, actorId, now());
    const actor = q.get('SELECT name FROM users WHERE id = ?', actorId || '');
    const count = unread(userId);
    const title = TEXT[type](first(actor?.name), actorId === userId);
    const body = n.title || n.plain_text.split('\n')[0].slice(0, 140) || 'Untitled task';
    sendToUser(userId, { type: 'notification', unread: count, text: `${title}: ${body.slice(0, 100)}`, noteId });
    push.send(userId, { title, body: body.slice(0, 300), url: `/n/${noteId}`, tag: `task-${noteId}`, unread: count }).catch((e) => console.error('Push', e));
  }
  function list(userId) {
    const items = q.all(`SELECT x.id, x.note_id, x.type, x.actor_id, x.created_at, x.read_at, n.title, n.plain_text, u.name, u.color, u.icon
      FROM notifications x ${VISIBLE}
      LEFT JOIN users u ON u.id = x.actor_id WHERE x.user_id = ? ORDER BY x.created_at DESC LIMIT 50`, userId)
      .map(({ plain_text: text, ...x }) => ({ ...x, title: x.title || text.split('\n')[0].slice(0, 140) || 'Untitled task', text: TEXT[x.type](first(x.name), x.actor_id === userId) }));
    return { items, unread: unread(userId) };
  }
  function markRead(userId, { noteId } = {}) {
    const r = noteId ? q.run('UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL AND note_id = ?', now(), userId, String(noteId))
      : q.run('UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL', now(), userId);
    if (r.changes) sendToUser(userId, { type: 'notification', unread: unread(userId) });
    return { unread: unread(userId) };
  }

  // Works out what a change means for the task. `cur` is the note as it was (null for a new one).
  // Returns the columns to set and what to tell people once the change is saved.
  function plan(cur, body, user, assignee) {
    const was = !!cur?.task_at; const wasDone = !!cur?.task_done_at;
    const is = body.task === undefined ? was : !!body.task; const started = is && !was;
    const done = is && (body.task_done === undefined ? wasDone && !started : !!body.task_done);
    const moved = (cur?.assignee_id || null) !== (assignee || null);
    const set = {}; const tell = [];
    if (started) Object.assign(set, { task_at: now(), task_by: user.id });
    if (!is && was) Object.assign(set, { task_at: null, task_by: null, task_done_at: null, task_done_by: null, task_remind_at: null });
    if (is && done !== wasDone) Object.assign(set, done ? { task_done_at: now(), task_done_by: user.id } : { task_done_at: null, task_done_by: null });
    const reopened = is && was && wasDone && !done;
    if (is && (started || moved || reopened || done !== wasDone)) set.task_remind_at = !done && assignee ? now() + REMIND_EVERY : null;
    if (is && !done && assignee && assignee !== user.id && (started || moved || reopened)) tell.push([assignee, reopened && !moved ? 'task-reopened' : 'task']);
    const by = started ? user.id : cur?.task_by;
    if (done && !wasDone && !started && by && by !== user.id) tell.push([by, 'task-done']);
    return { set, tell, closed: was && (!is || (done && !wasDone) || moved) ? cur.assignee_id : null };
  }
  function after(noteId, user, p) {
    if (p.closed) markRead(p.closed, { noteId }); // nothing left to do for them
    for (const [to, type] of p.tell) notify(to, type, noteId, user.id);
  }

  function remind() {
    const t = now();
    for (const n of q.all(`SELECT id, assignee_id, task_by, task_remind_at FROM notes WHERE task_remind_at <= ? AND task_at IS NOT NULL AND task_done_at IS NULL
      AND assignee_id IS NOT NULL AND trashed_at IS NULL AND archived = 0`, t)) {
      let next = n.task_remind_at; while (next <= t) next += REMIND_EVERY; // same time of day; one reminder even if the server was off for days
      q.run('UPDATE notes SET task_remind_at = ? WHERE id = ?', next, n.id);
      notify(n.assignee_id, 'task-reminder', n.id, n.task_by);
    }
  }
  const start = () => { const tick = () => { try { remind(); } catch (e) { console.error('Reminders', e); } }; setTimeout(tick, 5000).unref(); setInterval(tick, Number(process.env.REMINDER_CHECK_MS) || 60000).unref(); };
  return { plan, after, list, markRead, start };
}
module.exports = { createTasks };
