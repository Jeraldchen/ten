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

Join first, then set `ADMIN_USERNAME` to the username of the account you just made. While `ADMIN_USERNAME` is set, nobody can register that name and the admin account can't be deleted, so the admin role can't be claimed by someone else. As the admin, you can manage a member from three places:

- **Their profile:** a 🛡️ Admin bar with Rename, Edit bio, Reset password and Delete.
- **The Ten list on any profile:** tap **⋯** next to a member.
- **The 🛡️ Admin panel** on your own profile, which also holds the invite code.

The available actions are:

- **Change the invite code.** The new code is saved in the database and takes effect immediately, with no redeploy. `INVITE_CODE` is only the starting value.
- **Rename a member, edit their bio, or reset their password.** A reset creates a random password that's shown once and logs that member out everywhere.
- **Delete a member.** This removes their account, videos (including the video files), likes and comments, and frees their seat.
- **Remove any video or comment.** These appear in the feed as **🛡️ Remove** and **Remove (admin)**.

Every admin action is checked on the server. The admin can't rename or delete their own account (either would free the admin name). To retire the admin account, unset `ADMIN_USERNAME` first.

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
| `INVITE_CODE` | `ten-friends` locally; none on Vercel | Starting invite code. **Change it before you share the app.** On Vercel there's no default: joining stays closed until you set it. The admin can change it later in the app. |
| `ADMIN_USERNAME` | — | Username of the admin account (see **Admin** above) |
| `PORT` | `3000` | HTTP port |
| `TRUST_PROXY` | `1` on Vercel, otherwise `0` | Number of reverse-proxy hops to trust for the client IP (used for rate limiting). Set to `1` behind Render, Railway, Fly.io or nginx. |
| `DB_PATH` | `./ten.db` | SQLite file location (local mode) |
| `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN` | — | Use a Turso database instead of the local file |
| `BLOB_STORE_ID` (or `BLOB_READ_WRITE_TOKEN`) | — | Store videos in Vercel Blob instead of `uploads/`. Added automatically when you connect a Blob store. |
| `BLOB_ACCESS` | `private` | Set to `public` only if your Blob store is public. Public videos can be watched by anyone who has the URL, without logging in. |

## API

```
GET    /api/config              → storage mode and limits
POST   /api/register            {username, password, invite}      (rate limited)
POST   /api/login               {username, password}              (rate limited)
POST   /api/logout
GET    /api/me                  → current user + seat count
PATCH  /api/me                  {bio}
DELETE /api/me                  (not allowed for the admin)
GET    /api/users               → the members
GET    /api/videos[?user=name]  → feed
POST   /api/videos              local: multipart {video, caption}
                                Blob:  JSON {pathname, caption}, after uploading via /api/blob-upload
POST   /api/blob-upload         Blob mode only: issues a short-lived upload link for videos/<your id>/…
PATCH  /api/videos/:id          {caption}
DELETE /api/videos/:id
POST   /api/videos/:id/like     DELETE to unlike
GET    /api/videos/:id/comments
POST   /api/videos/:id/comments {body}
PATCH  /api/comments/:id        {body}
DELETE /api/comments/:id

Admin only:
GET    /api/admin               → invite code + members
PUT    /api/admin/invite        {code}  (6–64 characters)
PATCH  /api/admin/users/:id     {username?, bio?, resetPassword?}
DELETE /api/admin/users/:id
```

## Development

```bash
npm test          # node --test (API tests against a temporary database)
npm run lint      # ESLint
npm run format    # Prettier
npm run vendor    # rebuild public/vendor/blob-client.js after upgrading @vercel/blob
```

## Deploying to Vercel

1. In Vercel, choose **Add New → Project** and import this GitHub repo. Leave the build settings as they are, since `vercel.json` handles them.
2. Open the project's **Storage** tab:
   - **Create → Blob**, then connect it to the project. This adds `BLOB_STORE_ID`, and the app signs in to Blob with Vercel's built-in OIDC, so there's no token to copy.
   - **Create → Turso** (from the Marketplace), then connect it. This adds `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN`.
3. In **Settings → Environment Variables**, add `INVITE_CODE` with your own secret code. Once you've joined, also add `ADMIN_USERNAME` with your username.
4. Under **Deployments**, redeploy so the new variables take effect. The tables are created automatically on the first request.

**Privacy:** videos are stored in a private Blob store. Only logged-in members get playback links, and each link stops working within about 2 hours.

You can also host it anywhere with a persistent disk (Render, Railway, Fly.io, a VPS) using plain `npm start`, without setting any extra variables.
