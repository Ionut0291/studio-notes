# Changelog

## 1.3.1 (29 December 2026)

- **Fixed:** behind Cloudflare, the old version could keep showing for hours after an update. New versions now appear the first time you open the app.

## 1.3.0 (29 December 2026)

- **Export and import.** Settings → Server admin → *Export everything* saves notes, pictures, accounts and workspaces in one file. Import it on another server, on its first screen or in the same place in Settings. Before replacing existing notes, a copy is saved in Backups.
- **Icons for people:** choose an emoji or your own picture in Settings → Profile. It shows in the sidebar, on comments, assigned notes and the members list.
- **Your own picture for workspaces**, personal and team, in Settings → Workspace. An emoji still works too.

## 1.2.0 (29 December 2026)

**New**
- **Offline mode.** Notes are kept on each device. You can read, search, write, add ideas, change stages, dates and priorities, and comment without a connection. Everything is sent when the server can be reached again.
- **Clashes keep both versions.** When two people change the same note, choose *Keep both*, *Use theirs* or *Use mine*. The other version is never thrown away.
- **Version history** for every note, with restore (note menu ⋯ → Version history).
- **Daily backups** of the database and pictures, with *Back up now* and downloads in Settings → Server admin. New settings: `BACKUPS`, `BACKUP_KEEP`, `BACKUP_DIR`.

**Fixed**
- Pictures in a note now open for everyone after you move the note to a team workspace. Notes moved with an older version need to be moved out and back in once.
- Changes other people made while your connection was down now appear when it returns.
- Text could be lost if you closed a note while the server was unreachable.

**Upgrading from 1.1**
- Nothing to do: the database is upgraded the first time 1.2 starts, and a copy of the old one is saved in `/data/backups` first.
- Older private versions of a note are not shown to a team when you move the note there.

## 1.1.0

- Claude connector (MCP) with its own sign-in, and Settings → Connected apps.

## 1.0.0

- First release.
