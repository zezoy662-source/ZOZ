# ZOZ

**عالمك الرقمي يبدأ من هنا.**

ZOZ is an Arabic-first domain discovery and domain marketplace project, built on Cloudflare Workers and Neon Postgres.

## Live application

- Public Arabic landing page and domain marketplace.
- Preliminary RDAP domain registration lookup (not a reservation or guaranteed availability check).
- Public catalogue of approved domain listings.
- Neon Auth sign-in for sellers and buyers.
- Authenticated domain listing submissions, held for owner approval.
- Authenticated buyer enquiries to sellers.
- Private owner dashboard at `/admin/`.
- Owner moderation of listings and enquiry inbox.
- Existing projects management and admin audit log.

## Deployment

This repository is configured for a Cloudflare Worker with Static Assets (not Cloudflare Pages).

1. Install dependencies with `npm install`.
2. In the Cloudflare dashboard, open the `zoz` Worker and add a secret named `DATABASE_URL`.
3. Use the pooled Neon connection string for the ZOZ project's `zoz` database. Never commit it or put it in frontend code.
4. `NEON_AUTH_URL` is configured in `wrangler.jsonc`.
5. Deploy with `npm run deploy` (or `npx wrangler deploy`).

## Owner authentication

The dashboard and moderation API are restricted server-side to `waelmo1012@gmail.com`. Public sellers and buyers must sign in through Neon Auth. Every write request is checked by the Worker.

## Database

The ZOZ Neon project contains:

- `public.projects` — owner-managed project records.
- `public.admin_audit_log` — owner action history.
- `public.domain_listings` — seller submissions and approved marketplace listings.
- `public.domain_inquiries` — buyer enquiries for active listings.
- `neon_auth.*` — Neon Auth-managed identity and session tables.

## Important launch limitations

- RDAP is a preliminary registry lookup. A missing RDAP record does not guarantee that a domain can be registered; registry restrictions, reserved names, premium pricing, and registrar rules may apply.
- ZOZ does not yet register, renew, transfer, or manage DNS for domains.
- Domain marketplace transactions are currently enquiry-only. ZOZ does not collect payments, hold funds, verify legal ownership automatically, or provide escrow.
- Sellers' listings remain private until the owner approves them.
- Automated registration, DNS management, payment processing, and transfer workflows require selected registrar/DNS/payment providers and credentials. No paid provider has been enabled.
