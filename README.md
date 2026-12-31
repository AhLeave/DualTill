# DualTill — Unified Ireland & UK Hospitality POS, KDS, Online Ordering & DRS Platform

Repository: https://github.com/AhLeave/DualTill

DualTill is an offline-resilient, event-driven hospitality and QSR platform built for the Ireland and UK markets. It unifies Counter POS registers, Online Click & Collect, Dine-In Table QR ordering, Kitchen Display Systems (KDS), ESC/POS thermal receipts, SOLT/Retekess coaster pagers, ComReg/Ofcom SMS alerts, and Deposit Return Scheme (DRS) & mixed-VAT combo apportionment.

## Monorepo Layout

- `shared/core`: Shared TypeScript pricing, largest-remainder combo VAT apportionment, and IE/UK/Wales DRS rules engine (`shared/` avoids DigitalOcean Functions `packages/` auto-detection).
- `apps/cloud-api`: Express + PostgreSQL 17 + RabbitMQ outbox relay, serving `apps/web-ui/dist` on DigitalOcean App Platform (`0.0.0.0:$PORT`).
- `apps/edge-node`: On-premise Node 22 SQLite store-and-forward daemon with local KDS WebSockets, ESC/POS spooling, and Retekess/SOLT coaster paging.
- `apps/web-ui`: Unified React POS, Live KDS, DRS Sub-Ledger, and Back Office Admin UI.
