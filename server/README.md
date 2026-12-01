# Remote Scout EG API

This API is designed to be deployed as a private-account backend alongside the existing static job site.

## Required Railway variables

- `DATABASE_URL`: Railway PostgreSQL connection string.
- `FRONTEND_ORIGIN`: exact browser origin of the live frontend (currently `https://farrahhussien02.github.io`).

Railway supplies `PORT`. The API creates its tables on startup. Do not commit database URLs, passwords, API keys, or other secrets.

## Routes

- `POST /api/auth/register` — username/password registration; returns a one-time recovery code.
- `POST /api/auth/login` — sign in.
- `POST /api/auth/recover` — reset password with the one-time recovery code; rotates the code and invalidates old sessions.
- `POST /api/auth/logout`, `GET /api/me`
- `GET/PUT /api/preferences` — categories, employment types, and experience level. Work arrangement is fixed to fully remote.
- `GET /api/tracker` — returns the signed-in user's saved and manually applied jobs.
- `POST/DELETE /api/tracker/saved`
- `POST/DELETE /api/tracker/applied`

## Security design

- Passwords and recovery codes are salted and hashed with Node.js scrypt. Raw credentials are never stored.
- Session tokens are random, returned to the browser at sign-in, and only SHA-256 hashes are stored in PostgreSQL. The frontend should keep tokens in session storage, not local storage.
- All user data queries are scoped by the authenticated user ID. Foreign keys cascade when an account is deleted.
- Prepared SQL statements, exact-origin CORS, request-size limits, Helmet headers, and authentication/write rate limits are enabled.
- No email field or email-based recovery is used. A recovery code is displayed once. If it is lost, the account cannot be recovered.
- The applied list is a personal manual tracker. It does not receive employer or job-board status updates.

## Deployment

Deploy this folder as a Railway Node service with the repository root set to `server`, attach a Railway PostgreSQL service, and set the two variables above. Test the service health endpoint before connecting the public frontend.

For production, keep the frontend API base URL in a separate configuration file; never place database credentials in frontend code.
