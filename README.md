# DualTill — Unified Ireland & UK Hospitality POS, KDS, Online Ordering & DRS Platform

Repository: https://github.com/AhLeave/DualTill

DualTill is an offline-resilient, event-driven hospitality and QSR platform built for the Ireland and UK markets. It unifies Counter POS registers, Online Click & Collect, Dine-In Table QR ordering, Kitchen Display Systems (KDS), ESC/POS thermal receipts, SOLT/Retekess coaster pagers, ComReg/Ofcom SMS alerts, and Deposit Return Scheme (DRS) & mixed-VAT combo apportionment.

## Regional Compliance Matrix

- **Ireland (Re-turn — Live):** Size-tiered 0% VAT deposits (€0.15 for 150ml–500ml, €0.25 for 501ml–3L PET/Aluminium/Steel), 9% hospitality & hot takeaway VAT, 0% cold takeaway VAT, and 23% packaged soft drink VAT apportioned cleanly inside meal deals.
- **UK: England, Scotland & NI (Exchange For Change — Launches 1 Oct 2027):** Flat £0.20 deposit across 150ml–3L PET/Aluminium/Steel containers, 20% hot/dine-in VAT, and 0% cold takeaway VAT.
- **UK: Wales (Exchange For Change — Launches 1 Oct 2027):** Flat £0.20 on PET/cans plus £0.00 tracked single-use glass container reporting.

## DigitalOcean App Platform Deployment

- **Automatic Build & Start:** Root `package.json` includes `"build"` (compiles `apps/web-ui/dist`) and `"start"` (boots `@dualtill/cloud-api` on `0.0.0.0:$PORT`), paired with `Procfile` (`web: npm start`).
- **Zero-CLI Database Auto-Seed:** Attach a DigitalOcean Managed PostgreSQL 17 database (`DATABASE_URL`) in App Platform and `cloud-api` automatically applies `infra/db/init.sql` on first boot. If `DATABASE_URL` is not attached yet, `cloud-api` boots cleanly in Demo Memory Mode so your initial deploy always succeeds.

## Local Quickstart (Requires Node.js 22+ and Docker)

    npm run infra:up
    npm install
    npm run build:ui
    npm run dev
