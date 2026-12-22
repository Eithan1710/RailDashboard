# rail-proxy (Cloudflare Worker)

Server-side proxy for rail-api.rail.co.il used by the dashboard. See the main README, section
"Live rail data via Cloudflare Worker".

Cloudflare "Import a repository" (Workers Builds) settings:
- Root directory: `worker`
- Build command: (empty)
- Deploy command: `npx wrangler deploy`
- After the first deploy: Worker → Settings → Variables and Secrets → add secret `RAIL_API_KEY`.
