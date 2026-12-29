<p align="center">
  <img src="public/icons/icon-512.png" width="96" height="96" alt="Studio Notes icon">
</p>

<h1 align="center">Studio Notes</h1>

<p align="center">
  <b>Notes, scripts and a video pipeline for YouTubers and their teams.</b><br>
  A self-hosted, Notion-style workspace that runs as one small Docker container.
</p>

<p align="center">
  <a href="https://github.com/ionut0291/studio-notes/pkgs/container/studio-notes"><img src="https://img.shields.io/badge/docker-ghcr.io%2Fionut0291%2Fstudio--notes-2496ED?logo=docker&logoColor=white" alt="Docker image"></a>
  <a href="https://github.com/ionut0291/studio-notes/actions"><img src="https://img.shields.io/github/actions/workflow/status/ionut0291/studio-notes/docker.yml?label=build" alt="Build status"></a>
  <img src="https://img.shields.io/badge/platforms-amd64%20%7C%20arm64-555" alt="Platforms">
  <img src="https://img.shields.io/badge/license-MIT-green" alt="MIT license">
</p>

<p align="center">
  <img src="docs/screenshots/home.png" alt="Studio Notes home dashboard" width="900">
</p>

## Why Studio Notes?

Most note apps aren't built for making videos. Studio Notes keeps every idea, script, sponsor deal and upload checklist in one place, and moves each video from **idea to published** on a pipeline board and a content calendar. It runs on your own server, so your data stays with you, and your editor, manager or co-host can work in it with you in real time.

- 📝 **Notion-style editor**: `/` commands, checklists, callouts, images, and link previews with the page's image, title and description
- 🎬 **Video pipeline**: Idea → Research → Scripting → Filming → Editing → Scheduled → Published
- 🗓️ **Content calendar**: drag videos to schedule them
- 🔥 **Priorities**: Urgent ideas surface on the dashboard straight away
- 🎨 **Colour-coded** folders, categories and tags
- 🎙️ **Teleprompter** with word count and an estimate of speaking time
- 👥 **Teams** with invite links, roles, comments, assignees and live sync
- ✅ **Tasks with reminders**: type `@name` to give someone a job; their phone reminds them every 24 hours until they tick it
- 📴 **Works offline**: read, write and add ideas without a connection, and it syncs when you're back
- 🕘 **Version history** and **daily backups**, so nothing gets lost
- 📱 **Installable app** for desktop and mobile, with dark mode

## Screenshots

| Writing a script | Video pipeline |
|---|---|
| <img src="docs/screenshots/note.png" alt="Note editor with a link preview card"> | <img src="docs/screenshots/board.png" alt="Video pipeline board"> |
| **Content calendar** | **Dark mode** |
| <img src="docs/screenshots/calendar.png" alt="Content calendar"> | <img src="docs/screenshots/dark.png" alt="All notes in dark mode"> |

<p align="center">
  <img src="docs/screenshots/mobile.png" alt="Studio Notes on mobile" width="900">
</p>

<p align="center">
  <img src="docs/screenshots/prompter.png" alt="Built-in teleprompter" width="900"><br>
  <sub>The built-in teleprompter, with mirror mode for beam-splitter rigs</sub>
</p>

## Quick start

```yaml
services:
  studio-notes:
    image: ghcr.io/ionut0291/studio-notes:latest
    container_name: studio-notes
    restart: unless-stopped
    ports:
      - "3005:3000"
    volumes:
      - ./studio-notes-data:/data
```

Run `docker compose up -d` and open `http://your-server:3005`. The first account you create becomes the admin.

---

## Features in detail

**Writing (Notion-style editor)**
- Block editor with headings, bullet and numbered lists, to-do checklists, quotes, coloured callouts, code, dividers and images
- Type `/` for the block menu. Markdown shortcuts also work: `#`, `##`, `-`, `1.`, `[]`, `>`, ```` ``` ````, `---`
- **Link previews**: paste a link on an empty line and it becomes a card with the page's image, title, description and site icon. YouTube links turn into embedded videos you can play right in the note. Hovering an inline link shows a preview popup
- Formatting toolbar (bold, italic, underline, strike, code, highlight, link). You can drag blocks to reorder them, indent with Tab, and paste or drag in images to upload them

**Organising**
- **Folders** (nested), **categories** and **tags**, each with its own colour and emoji, so topics are easy to tell apart. Notes pick up the colour of their category or folder, and you can also give a single note its own colour
- **Priority**: Urgent 🔥 / High / Medium / Low. Urgent and High notes show up in **Needs attention** and on the Home dashboard
- Pin, archive, trash (with a 30-day restore window) and full-text search (Ctrl/⌘ K)
- To file a note, drag its card onto a folder, category or tag in the sidebar

**Made for YouTubers**
- **Video pipeline** board: Idea → Research → Scripting → Filming → Editing → Scheduled → Published
- **Content calendar**: plan publish dates and due dates, drag videos to reschedule them, and keep an "Unscheduled" tray
- **Quick idea capture** on the Home screen
- **Teleprompter**: full-screen auto-scroll with speed, text size and mirror mode (Space plays or pauses)
- Word count and an estimate of how long the script takes to read aloud
- Templates: Video idea, Full script, Short, Sponsorship deal, Upload checklist, Collab outreach, Performance review
- Format (Long-form, Short, Live, Podcast, …), assignee and publish/due dates on every note
- Export notes to Markdown

**Teams**
- Accounts, a personal workspace for everyone, and **team workspaces** you join with an invite link
- **Icons**: everyone can pick an emoji or their own picture (Settings → Profile), and owners can do the same for a workspace (Settings → Workspace)
- Roles: Owner, Editor and Viewer. Viewers can still comment
- **Live updates**: teammates' changes appear without refreshing
- **Nothing gets overwritten**: if two people change the same note at once, you can keep both, use theirs or use yours. The version you didn't pick is kept too
- Comments on notes, assignees, and moving notes between workspaces
- Server admin panel for listing users, resetting passwords and removing accounts

**Safety**
- **Version history**: open a note's ⋯ menu → **Version history** to read an older version or restore it. Up to 100 versions are kept per note
- **Daily backups** of the database and pictures, plus an extra copy before each upgrade that changes the database
- **Export and import** everything in one file, to move to another server

**Apps**
- **Offline mode** on every device (see below)
- Works on desktop and mobile, with a mobile layout that has a bottom tab bar, a formatting bar above the keyboard and bottom-sheet menus
- **Installable web app (PWA)** with light and dark themes

---

## Install (any NAS or server with Docker)

The image is built automatically by GitHub and published at `ghcr.io/ionut0291/studio-notes`. It runs on Intel/AMD (amd64) and ARM (arm64) machines.

### Docker Compose (Unraid Compose Manager, Synology Container Manager, Portainer, TrueNAS, OMV…)

Create a new stack/project and paste this in (or use `docker-compose.yml` from this repo):

```yaml
services:
  studio-notes:
    image: ghcr.io/ionut0291/studio-notes:latest
    container_name: studio-notes
    restart: unless-stopped
    ports:
      - "3005:3000"
    volumes:
      - ./studio-notes-data:/data
    environment:
      - PUID=99
      - PGID=100
      - ALLOW_REGISTRATION=true
```

Then open `http://NAS-IP:3005`. **The first account you create becomes the admin.**

### Unraid Docker tab (template)

```sh
mkdir -p /boot/config/plugins/dockerMan/templates-user
wget -O /boot/config/plugins/dockerMan/templates-user/my-studio-notes.xml \
  https://raw.githubusercontent.com/ionut0291/studio-notes/main/unraid/studio-notes.xml
```

Then go to **Docker → Add Container** and pick **studio-notes** from the Template dropdown.

### Plain Docker

```sh
docker run -d --name studio-notes -p 3005:3000 -v /path/to/data:/data --restart unless-stopped ghcr.io/ionut0291/studio-notes:latest
```

### Build it yourself instead

```sh
git clone https://github.com/ionut0291/studio-notes.git
cd studio-notes
docker compose -f docker-compose.build.yml up -d --build
```

### Updating

Pull the new image and recreate the container: `docker compose pull && docker compose up -d`. On Unraid's Docker tab, use **Check for Updates** → **Apply Update**. Your data in `/data` is kept.

---

## Install it as an app (phone and computer)

Browsers only let you install a web app over **HTTPS** (or on `localhost`). On your LAN at `http://192.168.x.x:3000` everything else works, but the Install button won't appear. To get HTTPS, use one of these:

- **Nginx Proxy Manager** or **SWAG** (both in Community Applications): point a domain or subdomain at `http://UNRAID-IP:3000` and turn on SSL
- **Cloudflare Tunnel**: you get a public HTTPS address without opening any ports
- **Tailscale** (Unraid has a plugin): `tailscale serve` gives you a private HTTPS address on all your devices

Once it's on HTTPS:
- **Desktop Chrome or Edge**: click the install icon in the address bar
- **iPhone/iPad**: open it in Safari, tap Share, then **Add to Home Screen**
- **Android**: in Chrome, tap ⋮ then **Install app**

> If you use a reverse proxy, leave response buffering **off** for live updates (Server-Sent Events). NPM and SWAG work as-is. With plain nginx, add `proxy_buffering off;`.

---

## Working offline

Once you've opened Studio Notes on a device while online, it keeps a copy of your notes there. Without a connection, or when your server is switched off, you can still:

- open, read and search all your notes, and use the teleprompter
- write and edit, add new notes and ideas, change stages, dates and priorities, comment, and move notes to the trash

A small **Offline** label at the top shows how many changes are waiting. They're saved on the device first, so closing the app doesn't lose them, and they're sent when the server answers again.

**Good to know**
- **It needs HTTPS** (see above), because browsers only allow offline apps on secure addresses.
- **On iPhone and iPad**, add it to the Home Screen and open it there once while online. Changes are sent when you open the app, because iOS doesn't let web apps sync in the background.
- **These need a connection:** uploading pictures, new link previews, version history, settings, and creating or renaming folders, categories and tags.
- **If someone else changed the same note** while you were offline and you have it open, you choose what to keep. Otherwise both versions are kept, yours as a separate note next to theirs.
- **Notes are stored on the device** until you sign out, so sign out on devices you share or give away. Signing out removes them.

---

## Tasks and notifications

1. Type `@` and a name on the Home screen, in a note's title or in its text, or press **New task**. Example: `Find 5 computers worth buying @Sam`.
2. Sam gets a notification straight away, and a reminder every 24 hours.
3. Sam opens the note, adds links and notes, and ticks **TASK COMPLETED** at the bottom. The reminders stop and you get a notification.

A task has one person. You can give it to someone else, reopen it, or turn it back into a normal note. Archiving a note or putting it in the bin stops its reminders.

**Turn on notifications** once on every phone and computer, in **Settings → Notifications**, then press **Send a test**.

- **HTTPS is required**, as with offline use.
- **iPhone and iPad** (iOS 16.4 or newer): add the app to the Home Screen first and turn notifications on from there. Safari tabs can't receive them.
- The server sends messages through the browser maker's push service (Apple, Google, Mozilla or Microsoft), so it needs outgoing internet access. The content is encrypted for your device and those services can't read it.
- Without notifications turned on, everything still appears under the bell in the app.

## Inviting your team

1. Click the workspace name (top left), choose **Create team workspace**, and give it a name.
2. Go to **Settings → Members** and **Copy** the invite link, then send it to your editor, manager or co-host.
3. They open the link, create an account, and join as an **Editor**. You can change their role there too.

Once everyone has joined, set `ALLOW_REGISTRATION=false`. Invite links keep working after that, but strangers can't sign up.

## Use it from Claude (MCP connector)

Studio Notes has a built-in [MCP](https://modelcontextprotocol.io) connector, so Claude can read your notes and write ideas and scripts straight into your workspace from any chat, including the Claude phone app. Your computer doesn't need to be on: Claude talks to your server directly.

**What Claude can do:** list and search notes, read a note, create notes, edit them (find-and-replace, append, or rewrite), set category, status, priority, dates and tags, comment, and move notes to the bin or restore them. **It cannot permanently delete anything.** When it rewrites a whole note, a backup copy of the old version goes to the bin for 30 days.

**Requirements:** Studio Notes must be reachable from the internet over **HTTPS**, for example through a Cloudflare Tunnel.

1. In Claude, open **Settings → Connectors → Add custom connector**.
2. Name it `Studio Notes` and enter `https://YOUR-DOMAIN/mcp` as the URL. You can copy the address from **Settings → Connected apps** in Studio Notes.
3. Click **Connect**. A Studio Notes page opens: sign in and click **Allow**.

You can see and disconnect Claude any time in **Settings → Connected apps**. Claude never sees your password: it gets its own key, which expires after an hour and renews itself. Disconnecting stops it straight away.

**Cloudflare tips:** don't put a Cloudflare Access login in front of `/mcp`, `/oauth/*` or `/.well-known/*`, because Claude's servers can't get through it. If you use *Bot Fight Mode* or strict WAF rules, add a rule that skips them for those three paths.

## Settings (environment variables)

| Variable | Default | What it does |
|---|---|---|
| `PORT` | `3000` | Port inside the container |
| `ALLOW_REGISTRATION` | `true` | Open sign-ups. The first account always works, and invite links always work |
| `ALLOW_PRIVATE_PREVIEWS` | `false` | Allow link previews of LAN/private addresses |
| `UPLOAD_LIMIT_MB` | `25` | Maximum upload size |
| `SESSION_DAYS` | `30` | How long people stay signed in |
| `APP_NAME` | `Studio Notes` | Name on the sign-in page |
| `PUBLIC_URL` | (auto) | Your public address, e.g. `https://notes.example.com`. Only needed if the Claude connector shows the wrong address; normally it is detected from your reverse proxy |
| `OAUTH_REDIRECT_HOSTS` | `claude.ai,claude.com` | Sites allowed to receive sign-in codes for connectors |
| `BACKUPS` | `true` | Save a daily backup |
| `BACKUP_KEEP` | `14` | How many daily backups to keep |
| `BACKUP_DIR` | `/data/backups` | Where to save them |
| `PUID` / `PGID` | `99` / `100` | Owner of the files in `/data` (Unraid nobody:users) |
| `TZ` | (none) | Timezone |

## Backups and updates

- **Everything lives in `/data`** (`/mnt/user/appdata/studio-notes`): the SQLite database `studio-notes.db` and the `uploads/` folder.
- **Daily backups** are saved in `/data/backups`: one checked copy of the database per day (the last 14 are kept) and a copy of every uploaded picture. Admins can see them, download them and press **Back up now** in **Settings → Server admin**.
- **Keep a copy on another disk too.** By default the backups sit next to the original, so they won't help if that disk fails. Map another disk to `/backups` and set `BACKUP_DIR=/backups`, or use the *Appdata Backup* plugin.
- **Before each upgrade that changes the database**, a copy of the old one is saved as `before-upgrade-….db`.

**Restoring a backup**

1. Stop the container.
2. In the data folder, rename `studio-notes.db` to `studio-notes-old.db`, and delete `studio-notes.db-wal` and `studio-notes.db-shm` if they are there.
3. Copy the backup you want from `backups/` into the data folder and name it `studio-notes.db`. If pictures are missing too, copy the contents of `backups/uploads/` into `uploads/`.
4. Start the container.

- **Updating:** see *Updating* above.

## Moving to another server

For example from Unraid to ZimaOS, or to a new NAS.

1. **Old server:** open **Settings → Server admin** and click **Export everything**. You get one file, `studio-notes-export-….tar.gz`, with all notes, pictures, accounts and workspaces.
2. **New server:** install Studio Notes (see *Install* above; on ZimaOS use a custom app with the same Docker Compose file) and open it by its local address, like `http://192.168.x.x:3005`.
3. On the first screen, click **Import your export file** and choose the file. If you already made an account there, use **Settings → Server admin → Import…** instead. That replaces what is on the new server, and a copy of it is saved in Backups first.
4. Sign in with the same email and password as before.
5. If you use a domain, point your tunnel or reverse proxy at the new server. People keep the same address, and need to sign in again. If you use the Claude connector, reconnect it too.
6. Check that everything is there, then stop the old server. Don't keep writing on both, because they don't sync with each other.

**Good to know**
- Let everyone's devices finish syncing before you export. Changes still waiting on a device are sent later only if the same web address leads to the new server.
- Import through the **local address**. Cloudflare Tunnels refuse uploads over 100 MB.
- The new server needs the same version of Studio Notes or a newer one.
- Sign-ins are left out of the file, but it does contain every note and account, so keep it private.

## Keyboard shortcuts

| Shortcut | Action |
|---|---|
| `Ctrl/⌘ K` | Search and jump |
| `Alt N` | New note |
| `/` | Block menu (in a note) |
| `Ctrl/⌘ B / I / U` | Bold / italic / underline |
| `Ctrl/⌘ E` | Inline code |
| `Ctrl/⌘ Shift H` | Highlight |
| `Ctrl/⌘ K` (with text selected) | Add a link |
| `Tab` / `Shift Tab` | Indent / outdent |
| `Ctrl/⌘ Enter` | Tick a to-do |
| `Space`, `↑` / `↓`, `Esc` | Teleprompter: play/pause, speed, close |

## Tech notes

- Node.js 22 built-ins only (`node:http`, `node:sqlite`, `fetch`). No `npm install` step
- Passwords are hashed with scrypt. Sessions use HttpOnly, SameSite cookies. Mutating requests require a custom header (CSRF protection)
- Uploads are served only to members of their workspace. Link previews block private-network addresses by default (SSRF protection)
- Offline: each change is written to IndexedDB, then sent. Ids are made on the device, so sending something twice never creates it twice
- Tests: `npm test` runs the server checks on a temporary data folder
- Run locally without Docker: `npm start` (data goes to `./data`)
