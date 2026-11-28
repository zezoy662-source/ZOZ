# ZOZ

**Your digital world. One identity.**

ZOZ is an independent digital identity project: a home for websites, products and ideas, with a long-term vision to grow into a domain ecosystem and marketplace.

## Current site

- Arabic and English landing page with RTL support.
- Responsive layout.
- Private owner dashboard at `/admin/`.
- Google sign-in restricted to `waelmo1012@gmail.com`.
- Project management API backed by Neon Postgres.
- Audit log for project create/update/delete actions.

## Deployment

This repository is configured for a Cloudflare Worker with Static Assets (not Cloudflare Pages).

1. Install dependencies with `npm install`.
2. In the Cloudflare dashboard, open the `zoz` Worker and add a secret named `DATABASE_URL`.
3. Use the pooled Neon connection string for the ZOZ project's `zoz` database. Do not commit it to GitHub or put it in frontend code.
4. Deploy with `npm run deploy` (or `npx wrangler deploy`).

The Worker also has a non-secret `NEON_AUTH_URL` configured in `wrangler.jsonc`.

## Owner authentication

The dashboard uses Neon Auth / Better Auth with Google sign-in. Only the verified email `waelmo1012@gmail.com` is authorized by the Worker API. The browser-side check is only for display; every API request is independently checked on the server.

## Database

The ZOZ Neon project contains:

- `public.projects` — managed website/product/domain records.
- `public.admin_audit_log` — owner action history.

## Important scope note

ZOZ currently does not register public domain names, create custom TLDs, provision DNS zones, or provide a live domain marketplace. Those capabilities require registrar/DNS integrations and will be developed separately.
