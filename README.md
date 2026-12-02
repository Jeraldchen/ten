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

### Admin

Set `ADMIN_USERNAME` to the username of an account you already own. As the admin, you can manage a member from three places:

- **Their profile:** a 🛡️ Admin bar with Rename, Edit bio, Reset password and Delete.
- **The Ten list on any profile:** tap **⋯** next to a member.
- **The 🛡️ Admin panel** on your own profile, which also holds the invite code.

The available actions are:

- **Change the invite code.** The new code is saved in the database and takes effect immediately, with no redeploy. `INVITE_CODE` is only the starting value.
- **Rename a member, edit their bio, or reset their password.** A reset creates a random password that's shown once and logs that member out everywhere.
- **Delete a member.** This removes their account, videos (including the video files), likes and comments, and frees their seat.
- **Remove any video or comment.** These appear in the feed as **🛡️ Remove** and **Remove (admin)**.

Every admin action is checked on the server. The admin can't rename or delete their own account, because admin rights come from the name. To hand over admin, set `ADMIN_USERNAME` to another member's username. Once anyone has joined, nobody can register the `ADMIN_USERNAME` name (in any letter case), so it can't be claimed by an invitee. The only exception is a brand-new install with no members yet, where the first person to sign up may use it.

## Tech

- **Backend:** Node.js + Express (`server.js`; `api/index.js` is the Vercel entry point)
- **Database:** SQLite via `@libsql/client`. Locally it's a file (`ten.db`); on Vercel it's [Turso](https://turso.tech) (hosted SQLite).
- **Videos:** saved to `uploads/` locally. On Vercel the browser uploads them straight to a private [Vercel Blob](https://vercel.com/docs/vercel-blob) store, and members play them through signed links that expire after a few hours (100 MB limit).
- **Auth:** usernames and passwords hashed with scrypt; sessions are random tokens stored in the DB and sent as an HttpOnly cookie
- **Frontend:** plain HTML/CSS/JS in `public/`, no build step

The same code runs in both places. It picks Turso when `TURSO_DATABASE_URL` is set and Vercel Blob when a Blob store is connected (`BLOB_STORE_ID` or `BLOB_READ_WRITE_TOKEN`), so you don't need any accounts to run it locally.

## Run it

Requires **Node 20+**.

```bash
npm install
npm start
```

Open http://localhost:3000, choose **Join**, and enter the invite code.

| Env var | Default | Purpose |
|---|---|---|
| `INVITE_CODE` | `ten-friends` (local only) | Starting invite code. **Change it before you share the app.** The admin can change it later in the app. The `ten-friends` default only applies locally: in production (on Vercel, or with `NODE_ENV=production`) there is no default, and joining is refused until `INVITE_CODE` is set or the admin saves a code in the app. |
| `ADMIN_USERNAME` | — | Username of the admin account (see **Admin** above) |
| `PORT` | `3000` | HTTP port |
| `DB_PATH` | `./ten.db` | SQLite file location (local mode) |
| `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN` | — | Use a Turso database instead of the local file |
| `BLOB_STORE_ID` (or `BLOB_READ_WRITE_TOKEN`) | — | Store videos in Vercel Blob instead of `uploads/`. Added automatically when you connect a Blob store. |
| `BLOB_ACCESS` | `private` | Set to `public` only if your Blob store is public |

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

**Rate limits:** login allows 30 attempts per IP and 10 per username every 15 minutes (a successful login clears the username's count). Joining allows 10 attempts per IP and per username every hour. Over the limit, the API answers `429` with a `Retry-After` header. Counts are kept in memory, so they reset on restart, and on Vercel each running instance counts separately: the limit is best effort, not exact. A side effect of the per-username limit is that someone who keeps guessing a member's password can lock that member out for up to 15 minutes. The client IP is read from Vercel's proxy header only on Vercel; behind another reverse proxy every visitor shares the proxy's IP for the per-IP limit.

## Deploying to Vercel

1. In Vercel, choose **Add New → Project** and import this GitHub repo. Leave the build settings as they are, since `vercel.json` handles them.
2. Open the project's **Storage** tab:
   - **Create → Blob**, then connect it to the project. This adds `BLOB_STORE_ID`, and the app signs in to Blob with Vercel's built-in OIDC, so there's no token to copy.
   - **Create → Turso** (from the Marketplace), then connect it. This adds `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN`.
3. In **Settings → Environment Variables**, add `INVITE_CODE` with your own secret code (nobody can join until you do; the public `ten-friends` default is not used on Vercel). Once you've joined, also add `ADMIN_USERNAME` with your username.
4. Under **Deployments**, redeploy so the new variables take effect. The tables are created automatically on the first request.

**Privacy:** videos are stored in a private Blob store. Only logged-in members get playback links, and each link stops working after about 6 hours.

You can also host it anywhere with a persistent disk (Render, Railway, Fly.io, a VPS) using plain `npm start`. Set `INVITE_CODE` there too; if you also set `NODE_ENV=production`, joining stays closed until you do.
