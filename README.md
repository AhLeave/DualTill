# DualTill — Unified Ireland & UK Hospitality POS, KDS, Online Ordering & DRS Platform

Repository: https://github.com/AhLeave/DualTill

DualTill is an offline-resilient, event-driven hospitality and QSR platform built for the Ireland and UK markets. It handles in-store counter registers, online Click & Collect, Dine-In Table QR ordering, Kitchen Display Systems (KDS), ESC/POS thermal receipts, SOLT/Retekess coaster pagers, ComReg/Ofcom SMS alerts, and automated Deposit Return Scheme (DRS) & mixed-VAT combo apportionment.

## Regional Compliance Matrix

- **Ireland (Re-turn — Live):** Size-tiered 0% VAT deposits (€0.15 for 150ml–500ml, €0.25 for 501ml–3L PET/Aluminium/Steel), 9% hospitality & hot takeaway VAT, 0% cold takeaway VAT, and 23% packaged soft drink VAT apportioned cleanly inside meal deals.
- **UK: England, Scotland & NI (Exchange For Change — Launches 1 Oct 2027):** Flat £0.20 deposit across 150ml–3L PET/Aluminium/Steel containers, 20% hot/dine-in VAT, and 0% cold takeaway VAT.
- **UK: Wales (Exchange For Change — Launches 1 Oct 2027):** Flat £0.20 on PET/cans plus £0.00 tracked single-use glass container reporting.

## Monorepo Architecture

- `packages/core` — Shared RFC 9562 UUIDv7 generator, largest-remainder combo VAT apportionment, and DRS rules engine.
- `apps/cloud-api` — Express REST API, PostgreSQL 17 transactional outbox publisher, Xero/Sage DRS GL 2150 RabbitMQ worker, and SMS notification worker.
- `apps/edge-node` — On-premise restaurant daemon using Node 22+ built-in `node:sqlite` for offline store-and-forward resilience, local `/ws/kds` WebSockets, ESC/POS spooling, and Retekess/SOLT coaster paging.
- `apps/web-ui` — Unified React interface for Counter POS, Online Ordering, Live KDS Pass, DRS Sub-Ledger, and Back Office Administration.
- `infra/` — PostgreSQL 17 DDL + Ireland/UK seed data (`infra/db/init.sql`) and DigitalOcean LON1 App Platform spec (`infra/digitalocean/app.yaml`).

## Local Quickstart (Requires Node.js 22.13+ and Docker)

    npm run infra:up
    npm install
    npm run build:ui
    npm run dev

Then open http://localhost:5173 (Vite dev) or http://localhost:4100 (Edge Node LAN tablet server).

## DigitalOcean LON1 Pilot Deployment

1. Provision Managed PostgreSQL 17 (`dualtill-db`) and a TLS-secured RabbitMQ 4 Droplet in `LON1`.
2. Seed PostgreSQL: `psql "$DATABASE_URL" -f infra/db/init.sql`
3. Update `VPC_ID`, `RABBITMQ_URL`, and `PILOT_SYNC_SECRET` in `infra/digitalocean/app.yaml`.
4. Deploy via DigitalOcean CLI: `doctl apps create --spec infra/digitalocean/app.yaml`
