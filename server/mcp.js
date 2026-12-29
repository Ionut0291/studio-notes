'use strict';
// MCP (Model Context Protocol) endpoint so Claude can read and write notes.
// Transport: Streamable HTTP, JSON responses only (POST /mcp). Every request needs an
// OAuth access token (see oauth.js). All changes go through the same API handlers the app
// uses, so validation, permissions and live updates in open browsers behave identically.
// Nothing here can permanently delete a note: the worst it can do is move one to the bin,
// and replacing a note's whole content first saves a backup copy in the bin.
const crypto = require('node:crypto');

const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const PRIORITY_NAMES = ['none', 'low', 'medium', 'high', 'urgent'];
const STATUS_NAMES = ['idea', 'research', 'scripting', 'filming', 'editing', 'scheduled', 'published'];
const VIDEO_TYPE_NAMES = ['long', 'short', 'live', 'community', 'podcast'];
const COLORS = ['gray', 'brown', 'red', 'orange', 'amber', 'green', 'teal', 'blue', 'indigo', 'purple', 'pink'];
const TEXT_TYPES = new Set(['p', 'h1', 'h2', 'h3', 'ul', 'ol', 'todo', 'quote', 'callout', 'code']);

class ToolError extends Error {}
const fail = (msg) => { throw new ToolError(msg); };
const bid = () => crypto.randomBytes(6).toString('base64url');

// ---------- markdown <-> editor blocks ----------
const escHtml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const decodeEntities = (s) => String(s).replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');

function inlineToHtml(text) {
  const slots = [];
  const keep = (h) => `\u0000${slots.push(h) - 1}\u0000`;
  let s = String(text ?? '');
  s = s.replace(/`([^`]+)`/g, (_, c) => keep(`<code>${escHtml(c)}</code>`));
  s = s.replace(/\[([^\]]+)\]\(((?:https?:\/\/|mailto:)[^\s)]+)\)/g, (_, t, u) => keep(`<a href="${escHtml(u)}">${inlineToHtml(t)}</a>`));
  s = escHtml(s);
  s = s.replace(/\*\*(?=\S)(.+?)\*\*/g, '<b>$1</b>').replace(/__(?=\S)(.+?)__/g, '<b>$1</b>')
    .replace(/~~(?=\S)(.+?)~~/g, '<s>$1</s>').replace(/==(?=\S)(.+?)==/g, '<mark>$1</mark>')
    .replace(/(^|[^*\w])\*(?=\S)(.+?)(?<=\S)\*(?!\*)/g, '$1<i>$2</i>')
    .replace(/(^|[^\w])_(?=\S)(.+?)(?<=\S)_(?!\w)/g, '$1<i>$2</i>');
  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => slots[Number(i)]);
}
const linesToHtml = (lines) => lines.map(inlineToHtml).join('<br>');

function htmlToMd(html) {
  return decodeEntities(String(html || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<(b|strong)>([\s\S]*?)<\/\1>/gi, '**$2**').replace(/<(i|em)>([\s\S]*?)<\/\1>/gi, '*$2*')
    .replace(/<(s|strike)>([\s\S]*?)<\/\1>/gi, '~~$2~~').replace(/<code>([\s\S]*?)<\/code>/gi, '`$1`')
    .replace(/<mark>([\s\S]*?)<\/mark>/gi, '==$1==')
    .replace(/<a [^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, '[$2]($1)')
    .replace(/<[^>]+>/g, ''));
}
const codeToText = (html) => decodeEntities(String(html || '').replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, ''));
const textToCode = (text) => String(text).split('\n').map(escHtml).join('<br>');

function youtubeId(url) {
  const m = String(url).match(/(?:youtube\.com\/(?:watch\?(?:.*&)?v=|shorts\/|embed\/|live\/)|youtu\.be\/)([\w-]{11})/i);
  return m ? m[1] : null;
}
const indentOf = (ws) => { const n = Math.min(3, Math.floor(ws.replace(/\t/g, '  ').length / 2)); return n ? { indent: n } : {}; };

function mdToBlocks(md) {
  const lines = String(md ?? '').replace(/\r\n?/g, '\n').split('\n');
  const blocks = []; let para = []; let i = 0;
  const push = (type, text, extra = {}) => blocks.push({ id: bid(), type, text, ...extra });
  const flush = () => { if (para.length) { push('p', linesToHtml(para)); para = []; } };
  while (i < lines.length) {
    const line = lines[i].replace(/\s+$/, '');
    let m;
    if (!line.trim()) { flush(); i++; continue; }
    if (/^\s*(```|~~~)/.test(line)) {
      flush(); const fence = line.trim().slice(0, 3); const buf = []; i++;
      while (i < lines.length && !lines[i].trim().startsWith(fence)) buf.push(lines[i++]);
      i++; push('code', textToCode(buf.join('\n'))); continue;
    }
    if ((m = line.match(/^\s*(#{1,6})\s+(.*)$/))) { flush(); push('h' + Math.min(3, m[1].length), inlineToHtml(m[2].replace(/\s+#+\s*$/, ''))); i++; continue; }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { flush(); blocks.push({ id: bid(), type: 'divider' }); i++; continue; }
    if ((m = line.match(/^(\s*)[-*+]\s+\[([ xX])\]\s*(.*)$/))) { flush(); push('todo', inlineToHtml(m[3]), { checked: m[2].toLowerCase() === 'x', ...indentOf(m[1]) }); i++; continue; }
    if ((m = line.match(/^(\s*)[-*+]\s+(.*)$/))) { flush(); push('ul', inlineToHtml(m[2]), indentOf(m[1])); i++; continue; }
    if ((m = line.match(/^(\s*)\d+[.)]\s+(.*)$/))) { flush(); push('ol', inlineToHtml(m[2]), indentOf(m[1])); i++; continue; }
    if (/^\s*>/.test(line)) {
      flush(); const buf = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) buf.push(lines[i++].replace(/^\s*>\s?/, '').replace(/\s+$/, ''));
      const c = buf[0].match(/^\[!([^\]\s]+)(?:\s+([a-z]+))?\]\s*(.*)$/i);
      if (c) {
        buf[0] = c[3];
        const col = (c[2] || '').toLowerCase();
        push('callout', linesToHtml(buf[0] ? buf : buf.slice(1)), { emoji: c[1], color: COLORS.includes(col) ? col : 'amber' });
      } else push('quote', linesToHtml(buf));
      continue;
    }
    if ((m = line.match(/^\s*!\[([^\]]*)\]\(([^)\s]+)\)\s*$/)) && /^(https?:\/\/|\/uploads\/)/i.test(m[2])) {
      flush(); blocks.push({ id: bid(), type: 'image', src: m[2], caption: escHtml(m[1]) }); i++; continue;
    }
    if ((m = line.match(/^\s*<?(https?:\/\/[^\s<>]+)>?\s*$/))) {
      flush(); blocks.push({ id: bid(), type: youtubeId(m[1]) ? 'video' : 'bookmark', url: m[1] }); i++; continue;
    }
    para.push(line.trim()); i++;
  }
  flush();
  return blocks;
}

function blockToMd(b) {
  const pad = '  '.repeat(b.indent || 0);
  const t = htmlToMd(b.text);
  const one = t.replace(/\n+/g, ' ');
  switch (b.type) {
    case 'h1': return `# ${one}`;
    case 'h2': return `## ${one}`;
    case 'h3': return `### ${one}`;
    case 'ul': return `${pad}- ${one}`;
    case 'ol': return `${pad}1. ${one}`;
    case 'todo': return `${pad}- [${b.checked ? 'x' : ' '}] ${one}`;
    case 'quote': return t.split('\n').map((x) => `> ${x}`).join('\n');
    case 'callout': { const ls = t.split('\n'); return [`> [!${b.emoji || '💡'} ${b.color || 'amber'}] ${ls[0]}`, ...ls.slice(1).map((x) => `> ${x}`)].join('\n'); }
    case 'code': return '```\n' + codeToText(b.text) + '\n```';
    case 'divider': return '---';
    case 'image': return b.src ? `![${htmlToMd(b.caption).replace(/\n/g, ' ')}](${b.src})` : '';
    case 'bookmark': case 'video': return b.url || '';
    default: return t;
  }
}
function blocksToMd(blocks) {
  const out = []; let prevList = false;
  for (const b of Array.isArray(blocks) ? blocks : []) {
    const md = blockToMd(b);
    if (!md) continue;
    const isList = ['ul', 'ol', 'todo'].includes(b.type);
    if (out.length && !(isList && prevList)) out.push('');
    out.push(md); prevList = isList;
  }
  return out.join('\n');
}

// Find-and-replace inside single blocks, leaving every other block exactly as it was.
function applyEdits(blocks, edits) {
  const src = (b) => (b.type === 'code' ? codeToText(b.text) : htmlToMd(b.text));
  for (const e of edits) {
    const find = String(e?.find ?? '');
    if (!find) fail('Each edit needs a non-empty "find"');
    const rep = String(e.replace ?? '');
    const hits = blocks.filter((b) => TEXT_TYPES.has(b.type) && src(b).includes(find));
    const count = hits.reduce((n, b) => n + src(b).split(find).length - 1, 0);
    if (!count) fail(`Could not find this text in the note: "${find.slice(0, 120)}". Use get_note to see the exact current wording (one edit cannot span two paragraphs or list items).`);
    if (count > 1) fail(`This text appears ${count} times in the note: "${find.slice(0, 120)}". Include more surrounding words so it matches only once.`);
    const b = hits[0];
    const next = src(b).split(find).join(rep);
    b.text = b.type === 'code' ? textToCode(next) : linesToHtml(next.split('\n'));
  }
  return blocks;
}

// ---------- tool definitions ----------
const MD_HELP = 'Markdown. Supported: # / ## / ### headings, paragraphs, **bold**, *italic*, ~~strike~~, ==highlight==, `code`, [links](https://…), - bullets, 1. numbered lists, - [ ] / - [x] to-dos (indent 2 spaces to nest), > quotes, ``` code blocks, --- dividers, ![caption](https://image-url). A callout box: a quote whose first line starts with [!emoji colour], e.g. "> [!🎬 red] B-roll needed here" (colours: gray, brown, red, orange, amber, green, teal, blue, indigo, purple, pink). A URL alone on its own line becomes a link preview card, or a playable embed for YouTube links.';
const ws = { type: 'string', description: 'Workspace id or name. Leave out to use the default (personal) workspace.' };
const noteMeta = {
  category: { type: 'string', description: 'Category name or id (see get_workspace_setup). Empty string clears it.' },
  status: { type: 'string', enum: [...STATUS_NAMES, 'none'], description: 'Pipeline stage. "none" clears it.' },
  priority: { type: 'string', enum: PRIORITY_NAMES },
  video_type: { type: 'string', enum: [...VIDEO_TYPE_NAMES, 'none'], description: 'long = long-form video, short = YouTube Short. "none" clears it.' },
  publish_date: { type: 'string', description: 'Planned publish date YYYY-MM-DD, or empty string to clear.' },
  due_date: { type: 'string', description: 'Due date YYYY-MM-DD, or empty string to clear.' },
  icon: { type: 'string', description: 'One emoji shown next to the title, e.g. 🎬' },
  folder: { type: 'string', description: 'Folder name or id. Empty string removes it from its folder.' },
  task_for: { type: 'string', description: 'Turn the note into a task for this member (name, see get_workspace_setup). They get a notification straight away and a reminder every 24 hours until it is completed. Empty string: no longer a task.' },
};

const TOOLS = [
  { name: 'list_workspaces', title: 'List workspaces', description: 'List the Studio Notes workspaces this account can use, with your role in each.',
    inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
  { name: 'get_workspace_setup', title: 'Get categories, tags and folders',
    description: 'Get a workspace\'s categories, tags, folders, members, the pipeline statuses and a count of notes per status. Call this before creating notes so you use the existing category and tag names.',
    inputSchema: { type: 'object', properties: { workspace: ws } }, annotations: { readOnlyHint: true } },
  { name: 'list_notes', title: 'List notes',
    description: 'List notes (titles and details, not full content), newest change first. Filter by status, category, tag or folder. Use get_note to read one in full.',
    inputSchema: { type: 'object', properties: {
      workspace: ws, status: { type: 'string', enum: STATUS_NAMES }, category: { type: 'string' }, tag: { type: 'string' }, folder: { type: 'string' },
      tasks: { type: 'string', enum: ['open', 'completed'], description: 'Only notes that are tasks, open or completed.' },
      include_archived: { type: 'boolean', description: 'Include archived notes (default false).' },
      in_bin: { type: 'boolean', description: 'List only notes in the bin instead (default false).' },
      sort: { type: 'string', enum: ['updated', 'publish_date', 'due_date', 'priority', 'created'], description: 'Default: updated.' },
      limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Default 50.' },
    } }, annotations: { readOnlyHint: true } },
  { name: 'search_notes', title: 'Search notes', description: 'Search note titles and text. Returns matching notes with a snippet around the match.',
    inputSchema: { type: 'object', properties: { query: { type: 'string' }, workspace: ws }, required: ['query'] }, annotations: { readOnlyHint: true } },
  { name: 'get_note', title: 'Read a note', description: 'Read one note in full: its details, its content as Markdown and its latest comments.',
    inputSchema: { type: 'object', properties: { note_id: { type: 'string' } }, required: ['note_id'] }, annotations: { readOnlyHint: true } },
  { name: 'create_note', title: 'Create a note',
    description: 'Create a note: a video idea, script, research notes, sponsor deal, checklist… It appears straight away in the app for everyone in the workspace.',
    inputSchema: { type: 'object', properties: {
      title: { type: 'string' }, content: { type: 'string', description: 'The note body as ' + MD_HELP },
      ...noteMeta, tags: { type: 'array', items: { type: 'string' }, description: 'Tag names. Tags that do not exist yet are created.' }, workspace: ws,
    }, required: ['title'] }, annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false } },
  { name: 'update_note', title: 'Edit a note',
    description: 'Change a note. Give only what should change. To change wording use "edits" (exact find-and-replace inside the note, every other line is left untouched) or "append" (adds to the end). "content" replaces the whole body; a backup copy of the old version is then put in the bin for 30 days.',
    inputSchema: { type: 'object', properties: {
      note_id: { type: 'string' }, title: { type: 'string' },
      edits: { type: 'array', description: 'Find-and-replace changes. "find" must match the current text exactly once (as get_note shows it, including Markdown like **bold**) and stay within one paragraph, heading or list item.',
        items: { type: 'object', properties: { find: { type: 'string' }, replace: { type: 'string' } }, required: ['find', 'replace'] } },
      append: { type: 'string', description: 'Markdown to add at the end of the note. ' },
      content: { type: 'string', description: 'Replace the entire body with this ' + MD_HELP },
      ...noteMeta,
      tags: { type: 'array', items: { type: 'string' }, description: 'Replace all tags with these names.' },
      add_tags: { type: 'array', items: { type: 'string' }, description: 'Tag names to add, keeping the existing ones.' },
      task_completed: { type: 'boolean', description: 'Tick a task as completed (the person who gave it is notified), or false to reopen it.' },
      pinned: { type: 'boolean' }, archived: { type: 'boolean' },
    }, required: ['note_id'] }, annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false } },
  { name: 'add_comment', title: 'Comment on a note', description: 'Add a comment to a note, shown in its comments panel under your name.',
    inputSchema: { type: 'object', properties: { note_id: { type: 'string' }, text: { type: 'string' } }, required: ['note_id', 'text'] },
    annotations: { readOnlyHint: false, destructiveHint: false } },
  { name: 'move_note_to_bin', title: 'Move a note to the bin', description: 'Move a note to the bin. It can be restored for 30 days (restore_note), after which the app removes it.',
    inputSchema: { type: 'object', properties: { note_id: { type: 'string' } }, required: ['note_id'] }, annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true } },
  { name: 'restore_note', title: 'Restore a note from the bin', description: 'Bring a note back from the bin.',
    inputSchema: { type: 'object', properties: { note_id: { type: 'string' } }, required: ['note_id'] }, annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true } },
];

module.exports = function createMcp({ callRoute, listWorkspaces, oauth, APP_NAME, VERSION }) {
  const iso = (t) => (t ? new Date(t).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : null);

  function pickWorkspace(user, wanted) {
    const list = listWorkspaces(user.id);
    if (!list.length) fail('This account has no workspaces.');
    if (!wanted) return list[0];
    const w = String(wanted).trim().toLowerCase();
    return list.find((x) => x.id.toLowerCase() === w) || list.find((x) => x.name.toLowerCase() === w)
      || fail(`No workspace called "${wanted}". Available: ${list.map((x) => `${x.name} (${x.id})`).join(', ')}`);
  }
  const loadWs = (user, wsId) => callRoute('GET', `/api/workspaces/${wsId}/data`, user);

  function findIn(list, wanted, kind, data) {
    const w = String(wanted).trim().replace(/^#/, '').toLowerCase();
    return list.find((x) => x.id.toLowerCase() === w) || list.find((x) => x.name.toLowerCase() === w)
      || fail(`No ${kind} called "${wanted}". Existing ${kind === 'category' ? 'categories' : kind + 's'}: ${list.map((x) => x.name).join(', ') || 'none'}.${kind === 'folder' || kind === 'member' ? '' : ' Create it in the app (Settings → Categories & tags) or use one of these.'}`);
  }
  function folderPath(folders, id) {
    const parts = []; let f = folders.find((x) => x.id === id);
    while (f) { parts.unshift(f.name); f = folders.find((x) => x.id === f.parent_id); }
    return parts.join(' / ') || null;
  }
  function summary(n, data, withExcerpt = true) {
    const cat = data.categories.find((c) => c.id === n.category_id);
    return {
      id: n.id, title: n.title || 'Untitled', icon: n.icon || undefined,
      category: cat ? cat.name : null, status: n.status || null, priority: PRIORITY_NAMES[n.priority] || 'none',
      video_type: n.video_type || null, publish_date: n.publish_date || null, due_date: n.due_date || null,
      tags: (n.tags || []).map((t) => data.tags.find((x) => x.id === t)?.name).filter(Boolean),
      folder: n.folder_id ? folderPath(data.folders, n.folder_id) : null,
      assignee: n.assignee_id ? data.members.find((m) => m.id === n.assignee_id)?.name || null : null,
      task: n.task_at ? { given_by: data.members.find((m) => m.id === n.task_by)?.name || null, completed: !!n.task_done_at, completed_at: iso(n.task_done_at) || undefined } : undefined,
      words: n.word_count, todos: n.todo_total ? `${n.todo_done}/${n.todo_total} done` : undefined,
      pinned: n.pinned ? true : undefined, archived: n.archived ? true : undefined, in_bin: n.trashed_at ? true : undefined,
      updated: iso(n.updated_at),
      ...(withExcerpt && n.excerpt ? { excerpt: n.excerpt.replace(/\s+/g, ' ').slice(0, 160) } : {}),
    };
  }

  // Turns the friendly tool arguments into the fields the notes API expects.
  async function noteFields(user, args, data, wsId) {
    const out = {};
    if (args.title !== undefined) out.title = String(args.title);
    if (args.icon !== undefined) out.icon = String(args.icon);
    if (args.category !== undefined) out.category_id = args.category === '' ? null : findIn(data.categories, args.category, 'category').id;
    if (args.folder !== undefined) out.folder_id = args.folder === '' ? null : findIn(data.folders, args.folder, 'folder').id;
    if (args.status !== undefined) out.status = args.status === 'none' ? null : (STATUS_NAMES.includes(args.status) ? args.status : fail(`Status must be one of: ${STATUS_NAMES.join(', ')}`));
    if (args.priority !== undefined) { const p = PRIORITY_NAMES.indexOf(String(args.priority).toLowerCase()); out.priority = p < 0 ? fail(`Priority must be one of: ${PRIORITY_NAMES.join(', ')}`) : p; }
    if (args.video_type !== undefined) out.video_type = args.video_type === 'none' ? null : (VIDEO_TYPE_NAMES.includes(args.video_type) ? args.video_type : fail(`video_type must be one of: ${VIDEO_TYPE_NAMES.join(', ')}`));
    if (args.publish_date !== undefined) out.publish_date = args.publish_date || null;
    if (args.due_date !== undefined) out.due_date = args.due_date || null;
    if (args.task_for !== undefined) { const m = args.task_for === '' ? null : findIn(data.members, String(args.task_for).replace(/^@/, ''), 'member'); out.task = !!m; out.assignee_id = m?.id || null; }
    if (args.task_completed !== undefined) out.task_done = !!args.task_completed;
    if (args.pinned !== undefined) out.pinned = !!args.pinned;
    if (args.archived !== undefined) out.archived = !!args.archived;
    const tagIds = async (names) => {
      const ids = [];
      for (const raw of names || []) {
        const name = String(raw).trim().replace(/^#/, ''); if (!name) continue;
        let t = data.tags.find((x) => x.id === name || x.name.toLowerCase() === name.toLowerCase());
        if (!t) { t = await callRoute('POST', `/api/workspaces/${wsId}/tags`, user, { name, color: 'gray' }); data.tags.push(t); }
        if (!ids.includes(t.id)) ids.push(t.id);
      }
      return ids;
    };
    if (Array.isArray(args.tags)) out.tags = await tagIds(args.tags);
    return { out, tagIds };
  }

  async function wsOfNote(user, noteId) {
    const note = await callRoute('GET', `/api/notes/${encodeURIComponent(noteId)}`, user);
    return note;
  }

  const tools = {
    async list_workspaces(user) {
      return listWorkspaces(user.id).map((w) => ({ id: w.id, name: w.name, icon: w.icon.startsWith('data:') ? '(picture)' : w.icon, role: w.role, personal: !!w.personal, members: w.member_count, default: undefined }))
        .map((w, i) => ({ ...w, default: i === 0 ? true : undefined }));
    },
    async get_workspace_setup(user, a) {
      const w = pickWorkspace(user, a.workspace); const d = await loadWs(user, w.id);
      const live = d.notes.filter((n) => !n.trashed_at && !n.archived);
      const byStatus = Object.fromEntries([...STATUS_NAMES, 'no status'].map((s) => [s, live.filter((n) => (n.status || 'no status') === s).length]));
      return {
        workspace: { id: w.id, name: w.name, your_role: w.role },
        categories: d.categories.map((c) => ({ name: c.name, icon: c.icon || undefined, notes: live.filter((n) => n.category_id === c.id).length })),
        tags: d.tags.map((t) => t.name),
        folders: d.folders.map((f) => folderPath(d.folders, f.id)),
        members: d.members.map((m) => ({ name: m.name, role: m.role })),
        statuses: STATUS_NAMES, priorities: PRIORITY_NAMES, video_types: VIDEO_TYPE_NAMES,
        notes_by_status: byStatus, total_notes: live.length,
      };
    },
    async list_notes(user, a) {
      const w = pickWorkspace(user, a.workspace); const d = await loadWs(user, w.id);
      let list = d.notes.filter((n) => (a.in_bin ? !!n.trashed_at : !n.trashed_at) && (a.include_archived || a.in_bin || !n.archived));
      if (a.tasks) list = list.filter((n) => n.task_at && !!n.task_done_at === (a.tasks === 'completed'));
      if (a.status) list = list.filter((n) => n.status === a.status);
      if (a.category) { const c = findIn(d.categories, a.category, 'category'); list = list.filter((n) => n.category_id === c.id); }
      if (a.tag) { const t = findIn(d.tags, a.tag, 'tag'); list = list.filter((n) => (n.tags || []).includes(t.id)); }
      if (a.folder) { const f = findIn(d.folders, a.folder, 'folder'); list = list.filter((n) => n.folder_id === f.id); }
      const by = a.sort || 'updated';
      const key = { updated: (n) => -n.updated_at, created: (n) => -n.created_at, priority: (n) => -n.priority,
        publish_date: (n) => n.publish_date || '9999', due_date: (n) => n.due_date || '9999' }[by] || ((n) => -n.updated_at);
      list.sort((x, y) => (key(x) < key(y) ? -1 : key(x) > key(y) ? 1 : 0));
      const limit = Math.max(1, Math.min(200, Number(a.limit) || 50));
      return { workspace: w.name, total: list.length, showing: Math.min(limit, list.length), notes: list.slice(0, limit).map((n) => summary(n, d)) };
    },
    async search_notes(user, a) {
      const w = pickWorkspace(user, a.workspace);
      const query = String(a.query || '').trim() || fail('Give a search query');
      const hits = await callRoute('GET', `/api/workspaces/${w.id}/search?q=${encodeURIComponent(query)}`, user);
      const d = await loadWs(user, w.id);
      return { workspace: w.name, results: hits.map((hit) => { const n = d.notes.find((x) => x.id === hit.id); return n ? { ...summary(n, d, false), snippet: hit.snippet } : null; }).filter(Boolean) };
    },
    async get_note(user, a) {
      const note = await wsOfNote(user, a.note_id);
      const d = await loadWs(user, note.workspace_id);
      const comments = await callRoute('GET', `/api/notes/${note.id}/comments`, user);
      return {
        text: JSON.stringify({ ...summary(note, d, false), workspace: listWorkspaces(user.id).find((x) => x.id === note.workspace_id)?.name, created: iso(note.created_at),
          comments: comments.slice(-20).map((c) => ({ by: c.name || 'Someone', at: iso(c.created_at), text: c.body })) }, null, 1)
          + '\n\n--- Content (Markdown) ---\n\n' + (blocksToMd(note.content) || '(empty)'),
      };
    },
    async create_note(user, a) {
      const w = pickWorkspace(user, a.workspace);
      if (w.role === 'viewer') fail('You are a viewer in this workspace and cannot create notes.');
      const d = await loadWs(user, w.id);
      const { out } = await noteFields(user, { ...a, title: a.title ?? 'Untitled' }, d, w.id);
      out.content = mdToBlocks(a.content || '');
      const n = await callRoute('POST', `/api/workspaces/${w.id}/notes`, user, out);
      return { created: true, workspace: w.name, note: summary(n, d, false) };
    },
    async update_note(user, a) {
      let note = await wsOfNote(user, a.note_id);
      const wsId = note.workspace_id; const d = await loadWs(user, wsId);
      const { out, tagIds } = await noteFields(user, a, d, wsId);
      if (Array.isArray(a.add_tags) && a.add_tags.length) out.tags = [...new Set([...(out.tags || note.tags || []), ...(await tagIds(a.add_tags))])];
      const changes = [a.content !== undefined, Array.isArray(a.edits) && a.edits.length > 0, !!a.append].filter(Boolean).length;
      if (changes > 1) fail('Use only one of "content", "edits" or "append" per call.');
      let backup = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        const body = { ...out };
        if (a.content !== undefined) {
          if (attempt === 0) {
            const copy = await callRoute('POST', `/api/notes/${note.id}/duplicate`, user);
            await callRoute('PATCH', `/api/notes/${copy.id}`, user, { title: `Backup of ${note.title || 'Untitled'} (${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC)`, pinned: false });
            await callRoute('DELETE', `/api/notes/${copy.id}`, user);
            backup = copy.id;
          }
          body.content = mdToBlocks(a.content);
        } else if (Array.isArray(a.edits) && a.edits.length) {
          body.content = applyEdits(structuredClone(note.content), a.edits);
        } else if (a.append) {
          body.content = [...note.content, ...mdToBlocks(a.append)];
        }
        if (body.content) { body.baseVersion = note.version; body.keepVersion = true; }
        if (!Object.keys(body).length) fail('Nothing to change. Give at least one field to update.');
        try {
          const n = await callRoute('PATCH', `/api/notes/${note.id}`, user, body);
          return { updated: true, note: summary(n, d, false), ...(backup ? { backup_in_bin: `A copy of the previous version was saved in the bin (note id ${backup}).` } : {}) };
        } catch (e) {
          if (e.status === 409 && attempt === 0) { note = await wsOfNote(user, a.note_id); continue; } // someone else saved: retry on the newest version
          throw e;
        }
      }
      return fail('The note kept changing while saving. Try again.');
    },
    async add_comment(user, a) {
      const text = String(a.text || '').trim() || fail('The comment is empty');
      const c = await callRoute('POST', `/api/notes/${encodeURIComponent(a.note_id)}/comments`, user, { body: text });
      return { commented: true, id: c.id };
    },
    async move_note_to_bin(user, a) {
      const n = await callRoute('DELETE', `/api/notes/${encodeURIComponent(a.note_id)}`, user, {});
      return { moved_to_bin: true, title: n.title, note: 'It can be restored with restore_note for 30 days.' };
    },
    async restore_note(user, a) {
      const n = await callRoute('POST', `/api/notes/${encodeURIComponent(a.note_id)}/restore`, user, {});
      return { restored: true, title: n.title };
    },
  };

  async function callTool(user, name, args) {
    const fn = tools[name];
    if (!fn) return { content: [{ type: 'text', text: `Unknown tool: ${name}` }], isError: true };
    try {
      const r = await fn(user, args || {});
      const text = r && typeof r.text === 'string' ? r.text : JSON.stringify(r, null, 1);
      return { content: [{ type: 'text', text }] };
    } catch (e) {
      if (e instanceof ToolError || (e.status && e.status < 500)) return { content: [{ type: 'text', text: `Error: ${e.message}` }], isError: true };
      console.error('MCP tool error', name, e);
      return { content: [{ type: 'text', text: 'Error: something went wrong on the Studio Notes server.' }], isError: true };
    }
  }

  const INSTRUCTIONS = `${APP_NAME} is the user's self-hosted workspace for their YouTube channel: video ideas, scripts, research, sponsor deals and the video pipeline (idea → research → scripting → filming → editing → scheduled → published). `
    + 'Before creating notes, call get_workspace_setup to learn the existing categories and tags, and use them. Write scripts and notes in Markdown. '
    + 'To change part of a note, read it with get_note first, then use update_note with "edits" or "append" rather than replacing the whole content. Nothing can be permanently deleted through this connector.';

  async function rpc(user, msg) {
    const { id, method, params } = msg || {};
    const isRequest = id !== undefined && id !== null;
    const reply = (result) => (isRequest ? { jsonrpc: '2.0', id, result } : null);
    const error = (code, message) => (isRequest ? { jsonrpc: '2.0', id, error: { code, message } } : null);
    if (!msg || msg.jsonrpc !== '2.0' || typeof method !== 'string') return msg && (msg.result !== undefined || msg.error) ? null : error(-32600, 'Invalid request');
    switch (method) {
      case 'initialize': {
        const asked = params?.protocolVersion;
        return reply({ protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[1],
          capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'studio-notes', title: APP_NAME, version: VERSION }, instructions: INSTRUCTIONS });
      }
      case 'ping': return reply({});
      case 'tools/list': return reply({ tools: TOOLS });
      case 'tools/call': return reply(await callTool(user, params?.name, params?.arguments));
      case 'resources/list': return reply({ resources: [] });
      case 'resources/templates/list': return reply({ resourceTemplates: [] });
      case 'prompts/list': return reply({ prompts: [] });
      default:
        if (method.startsWith('notifications/')) return null;
        return error(-32601, `Method not found: ${method}`);
    }
  }

  async function handle(req, res) {
    const cors = oauth.CORS;
    if (req.method === 'OPTIONS') { res.writeHead(204, { ...cors, 'access-control-allow-methods': 'POST, GET, DELETE, OPTIONS', 'access-control-allow-headers': 'authorization, content-type, mcp-protocol-version, mcp-session-id' }); res.end(); return; }
    const user = oauth.bearerUser(req);
    if (!user) {
      res.writeHead(401, { 'content-type': 'application/json', 'www-authenticate': oauth.challengeHeader(req), 'access-control-expose-headers': 'www-authenticate', ...cors });
      res.end(JSON.stringify({ error: 'invalid_token', error_description: 'Sign in to connect' }));
      return;
    }
    if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST', ...cors }); res.end(); return; }
    const chunks = []; let size = 0;
    for await (const c of req) { size += c.length; if (size > 8 * 1024 * 1024) { res.writeHead(413, cors); res.end(); return; } chunks.push(c); }
    let body;
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {
      res.writeHead(400, { 'content-type': 'application/json', ...cors });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })); return;
    }
    const batch = Array.isArray(body);
    const replies = [];
    for (const m of batch ? body : [body]) { const r = await rpc(user, m); if (r) replies.push(r); }
    if (!replies.length) { res.writeHead(202, cors); res.end(); return; }
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store', ...cors });
    res.end(JSON.stringify(batch ? replies : replies[0]));
  }

  return { handle, tools, mdToBlocks, blocksToMd };
};

module.exports.mdToBlocks = mdToBlocks;
module.exports.blocksToMd = blocksToMd;
module.exports.applyEdits = applyEdits;
