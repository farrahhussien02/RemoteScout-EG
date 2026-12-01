# Remote Scout EG API — Cloudflare Workers

This Worker is the Cloudflare deployment entry point. It preserves the existing REST API paths used by the website.

## Cloudflare setup (Free plan)

1. Create a Hyperdrive configuration in the Cloudflare dashboard and connect it to the Neon PostgreSQL direct (non-pooled) connection string. Never put the raw database URL in GitHub or frontend code.
2. Copy the Hyperdrive ID into `hyperdrive[0].id` in `wrangler.jsonc` (replace the placeholder).
3. In the Worker settings, add `FRONTEND_ORIGIN=https://farrahhussien02.github.io` if not using the checked-in vars.
4. Deploy from this `server` directory using `npm install` and `npm run deploy`.

The GitHub-connected Cloudflare build should use root directory `server`, build command `npm install`, and deploy command `npm run deploy`.

## Database

The Worker uses the Cloudflare Hyperdrive binding named `HYPERDRIVE`, which securely provides the Neon connection string at runtime. The existing Neon tables are reused; this Worker does not alter the schema.

## Important security / launch gates

- Passwords created by this Worker use PBKDF2-SHA-256 via Web Crypto. The previous Render-only Express entry point used Node scrypt; no accounts should be created on that old backend before switching, because the formats are not interchangeable.
- Configure Cloudflare rate limiting for `/api/auth/*` and write endpoints before public launch.
- Test registration, login, recovery, logout, preferences, tracker operations, and two-user isolation before switching the frontend API URL.
- Do not publish or merge this branch to `main` until tests pass and the owner approves.
