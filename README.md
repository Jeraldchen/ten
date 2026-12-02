# Ten.

**A TikTok-style video feed for ten people. No more than that.**

## Why it exists

Public short-video apps are built for strangers. You post to an algorithm, you get likes from people you don't know, and the clips your friends make get buried under everyone else's. Group chats are no better: videos scroll away between other messages and nobody comments on them.

Ten is a private feed for one small group: a friend group, a family, a team, a club. It has the same full-screen, swipe-to-the-next-video experience, but every clip comes from someone you know.

- **Audience:** one close group of up to 10 people.
- **Why only ten:** once a group is that small, there's nothing to optimise for. No algorithm, no follower counts, no going viral. The feed shows the newest videos first.
- **Invite-only:** joining takes an invite code. The 10th member closes the door, and if someone deletes their account, their seat opens again.
- **Private:** the video files can only be streamed by logged-in members.

## Features (CRUD)

| | Videos | Comments | Likes | Account |
|---|---|---|---|---|
| **Create** | Upload MP4/WebM/MOV with a caption | Comment on any video | Tap ❤️ or double-tap the video | Join with the invite code |
| **Read** | Vertical snap-scroll feed with autoplay | Comments sheet | Like counts | Profiles and "The Ten" member list |
| **Update** | Edit your caption | Edit your comment | Unlike | Edit your bio |
| **Delete** | Delete your video (the file is removed too) | Delete your comment | — | Delete your account (frees your seat) |

You can only edit or delete things you created. The server enforces this, not just the UI.

## Tech

- **Backend:** Node.js + Express
- **Database:** SQLite through Node's built-in `node:sqlite` (no native build step). Data is stored in `ten.db`.
- **Auth:** usernames and passwords hashed with scrypt; sessions are random tokens stored in the DB and sent as an HttpOnly cookie
- **Uploads:** multer, saved to `uploads/` (100 MB limit)
- **Frontend:** plain HTML/CSS/JS in `public/`, no build step

## Run it

Requires **Node 22.13+** (for built-in `node:sqlite`).

```bash
npm install
npm start
```

Open http://localhost:3000, choose **Join**, and enter the invite code.

| Env var | Default | Purpose |
|---|---|---|
| `INVITE_CODE` | `ten-friends` | Code needed to join. **Change it before you share the app.** |
| `PORT` | `3000` | HTTP port |
| `DB_PATH` | `./ten.db` | SQLite file location |

## API

```
POST   /api/register            {username, password, invite}
POST   /api/login               {username, password}
POST   /api/logout
GET    /api/me                  → current user + seat count
PATCH  /api/me                  {bio}
DELETE /api/me
GET    /api/users               → the members
GET    /api/videos[?user=name]  → feed
POST   /api/videos              multipart: video, caption
PATCH  /api/videos/:id          {caption}
DELETE /api/videos/:id
POST   /api/videos/:id/like     DELETE to unlike
GET    /api/videos/:id/comments
POST   /api/videos/:id/comments {body}
PATCH  /api/comments/:id        {body}
DELETE /api/comments/:id
```

## Deploying

The app writes to a local SQLite file and an `uploads/` folder, so it needs a host with a **persistent disk**, such as Render (with a disk), Railway, Fly.io (with a volume), or a small VPS. Serverless hosts like Vercel or Cloudflare would need the database and file storage swapped out (e.g. Turso/D1 + R2/S3).
