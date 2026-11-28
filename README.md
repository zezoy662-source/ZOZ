# ZOZ

**Your digital world. One identity.**

ZOZ is an independent digital identity project: a home for websites, products and ideas, with a long-term vision to grow into a domain ecosystem and marketplace.

## Current website

This repository contains a lightweight, responsive static landing page.

- English and Arabic interface with RTL support
- Responsive desktop and mobile layout
- Custom SVG favicon
- Custom 404 page
- Basic security headers for Cloudflare Pages
- No framework, build command, paid dependency, or environment variables required

## Deploy on Cloudflare Pages

1. Open the Cloudflare dashboard.
2. Go to **Workers & Pages** → **Create** → **Pages** → **Connect to Git**.
3. Select the GitHub repository `zezoy662-source/ZOZ`.
4. Set the production branch to `main`.
5. Choose **Framework preset: None**.
6. Leave **Build command** empty.
7. Set **Build output directory** to `/` (the repository root).
8. Deploy.

Cloudflare will assign a `*.pages.dev` address if the project name is available. The exact address must be confirmed in the dashboard.

## Important scope note

The current site is a brand/landing page. It does **not** register public domain names, create custom TLDs, provision DNS zones, or create subdomains automatically. Those capabilities require a domain registrar or DNS provider integration and will be developed separately.

## Project direction

1. Establish the ZOZ brand and public website.
2. Add a private owner dashboard.
3. Add project and domain inventory management.
4. Integrate a registrar/DNS provider when the project is ready.
5. Expand into a domain marketplace with appropriate verification and payment safeguards.
