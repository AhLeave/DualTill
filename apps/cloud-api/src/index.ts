import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import express from 'express';
import cors from 'cors';
import pg from 'pg';
import amqplib from 'amqplib';
import {
  calculateOrderPricing,
  CatalogItem,
  ComboComponent,
  DrsRule,
  PricedOrder,
  renderEscPosReceiptText,
  TaxRule,
  uuidv7,
  VenueConfig,
} from '@dualtill/core';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, '../../../.env') });

// DigitalOcean App Platform injects process.env.PORT (typically 8080)
const PORT = Number(process.env.PORT || process.env.CLOUD_API_PORT || 4000);
const DATABASE_URL = process.env.DATABASE_URL ?? '';
const RABBITMQ_URL = process.env.RABBITMQ_URL ?? '';
const EXCHANGE = 'pos.events.topic';

// ============================================================================
// IN-MEMORY FALLBACK STORE (Keeps DigitalOcean Green Before Attaching PG DB)
// ============================================================================
const TENANT_ID = '0191a000-0000-7000-8000-000000000000';
const memoryStore = {
  venues: [
    { venue_id: '0191a000-1111-7000-8000-000000000001', tenant_id: TENANT_ID, name: 'DualTill Burger Co. — Dublin (IE)', jurisdiction_code: 'IE', currency_code: 'EUR', drs_takeback_exempt: true, charge_drs_on_dine_in: false, drs_return_map_qr_url: 'https://re-turn.ie/#WhereToReturn', sms_sender_id: 'DUALTILL' },
    { venue_id: '0191a000-2222-7000-8000-000000000002', tenant_id: TENANT_ID, name: 'DualTill Burger Co. — London (UK)', jurisdiction_code: 'GB-ENG', currency_code: 'GBP', drs_takeback_exempt: true, charge_drs_on_dine_in: false, drs_return_map_qr_url: 'https://exchangeforchange.co.uk/return-points', sms_sender_id: 'DUALTILL' },
    { venue_id: '0191a000-3333-7000-8000-000000000003', tenant_id: TENANT_ID, name: 'DualTill Burger Co. — Cardiff (Wales)', jurisdiction_code: 'GB-WLS', currency_code: 'GBP', drs_takeback_exempt: true, charge_drs_on_dine_in: false, drs_return_map_qr_url: 'https://exchangeforchange.co.uk/return-points', sms_sender_id: 'DUALTILL' },
  ] as VenueConfig[],
  drsRules: [
    { jurisdiction_code: 'IE', container_material: 'PET', min_volume_ml: 150, max_volume_ml: 500, deposit_amount_minor: 15 },
    { jurisdiction_code: 'IE', container_material: 'ALUMINIUM', min_volume_ml: 150, max_volume_ml: 500, deposit_amount_minor: 15 },
    { jurisdiction_code: 'IE', container_material: 'STEEL', min_volume_ml: 150, max_volume_ml: 500, deposit_amount_minor: 15 },
    { jurisdiction_code: 'IE', container_material: 'PET', min_volume_ml: 501, max_volume_ml: 3000, deposit_amount_minor: 25 },
    { jurisdiction_code: 'IE', container_material: 'ALUMINIUM', min_volume_ml: 501, max_volume_ml: 3000, deposit_amount_minor: 25 },
    { jurisdiction_code: 'GB-ENG', container_material: 'PET', min_volume_ml: 150, max_volume_ml: 3000, deposit_amount_minor: 20 },
    { jurisdiction_code: 'GB-ENG', container_material: 'ALUMINIUM', min_volume_ml: 150, max_volume_ml: 3000, deposit_amount_minor: 20 },
    { jurisdiction_code: 'GB-WLS', container_material: 'PET', min_volume_ml: 150, max_volume_ml: 3000, deposit_amount_minor: 20 },
    { jurisdiction_code: 'GB-WLS', container_material: 'ALUMINIUM', min_volume_ml: 150, max_volume_ml: 3000, deposit_amount_minor: 20 },
    { jurisdiction_code: 'GB-WLS', container_material: 'GLASS', min_volume_ml: 150, max_volume_ml: 3000, deposit_amount_minor: 0 },
  ] as DrsRule[],
  taxRules: [
    { jurisdiction_code: 'IE', supply_category: 'HOT_FOOD', fulfilment_mode: 'EAT_IN', vat_rate: 0.09 },
    { jurisdiction_code: 'IE', supply_category: 'HOT_FOOD', fulfilment_mode: 'TAKEAWAY', vat_rate: 0.09 },
    { jurisdiction_code: 'IE', supply_category: 'HOT_FOOD', fulfilment_mode: 'PICKUP', vat_rate: 0.09 },
    { jurisdiction_code: 'IE', supply_category: 'COLD_FOOD', fulfilment_mode: 'EAT_IN', vat_rate: 0.09 },
    { jurisdiction_code: 'IE', supply_category: 'COLD_FOOD', fulfilment_mode: 'TAKEAWAY', vat_rate: 0.0 },
    { jurisdiction_code: 'IE', supply_category: 'COLD_FOOD', fulfilment_mode: 'PICKUP', vat_rate: 0.0 },
    { jurisdiction_code: 'IE', supply_category: 'PACKAGED_SOFT_DRINK', fulfilment_mode: 'EAT_IN', vat_rate: 0.23 },
    { jurisdiction_code: 'IE', supply_category: 'PACKAGED_SOFT_DRINK', fulfilment_mode: 'TAKEAWAY', vat_rate: 0.23 },
    { jurisdiction_code: 'IE', supply_category: 'PACKAGED_SOFT_DRINK', fulfilment_mode: 'PICKUP', vat_rate: 0.23 },
    { jurisdiction_code: 'GB-ENG', supply_category: 'HOT_FOOD', fulfilment_mode: 'EAT_IN', vat_rate: 0.2 },
    { jurisdiction_code: 'GB-ENG', supply_category: 'HOT_FOOD', fulfilment_mode: 'TAKEAWAY', vat_rate: 0.2 },
    { jurisdiction_code: 'GB-ENG', supply_category: 'HOT_FOOD', fulfilment_mode: 'PICKUP', vat_rate: 0.2 },
    { jurisdiction_code: 'GB-ENG', supply_category: 'COLD_FOOD', fulfilment_mode: 'EAT_IN', vat_rate: 0.2 },
    { jurisdiction_code: 'GB-ENG', supply_category: 'COLD_FOOD', fulfilment_mode: 'TAKEAWAY', vat_rate: 0.0 },
    { jurisdiction_code: 'GB-ENG', supply_category: 'COLD_FOOD', fulfilment_mode: 'PICKUP', vat_rate: 0.0 },
    { jurisdiction_code: 'GB-ENG', supply_category: 'PACKAGED_SOFT_DRINK', fulfilment_mode: 'EAT_IN', vat_rate: 0.2 },
    { jurisdiction_code: 'GB-ENG', supply_category: 'PACKAGED_SOFT_DRINK', fulfilment_mode: 'TAKEAWAY', vat_rate: 0.2 },
    { jurisdiction_code: 'GB-ENG', supply_category: 'PACKAGED_SOFT_DRINK', fulfilment_mode: 'PICKUP', vat_rate: 0.2 },
    { jurisdiction_code: 'GB-WLS', supply_category: 'HOT_FOOD', fulfilment_mode: 'EAT_IN', vat_rate: 0.2 },
    { jurisdiction_code: 'GB-WLS', supply_category: 'HOT_FOOD', fulfilment_mode: 'TAKEAWAY', vat_rate: 0.2 },
    { jurisdiction_code: 'GB-WLS', supply_category: 'COLD_FOOD', fulfilment_mode: 'EAT_IN', vat_rate: 0.2 },
    { jurisdiction_code: 'GB-WLS', supply_category: 'COLD_FOOD', fulfilment_mode: 'TAKEAWAY', vat_rate: 0.0 },
    { jurisdiction_code: 'GB-WLS', supply_category: 'PACKAGED_SOFT_DRINK', fulfilment_mode: 'EAT_IN', vat_rate: 0.2 },
    { jurisdiction_code: 'GB-WLS', supply_category: 'PACKAGED_SOFT_DRINK', fulfilment_mode: 'TAKEAWAY', vat_rate: 0.2 },
  ] as TaxRule[],
  catalog: [
    { item_id: '0191d000-0001-7000-8000-000000000001', sku: 'COMBO_SMASH_MEAL', name: 'Smash Burger Meal Deal', item_type: 'COMBO_PARENT', supply_category: 'HOT_FOOD', base_price_minor: 1000, kds_station_code: null, container_material: 'NONE', container_volume_ml: null, pack_unit_count: 1, drs_gtin: null, is_drs_scheme_stock: false },
    { item_id: '0191d000-0002-7000-8000-000000000002', sku: 'BURGER_SMASH_SGL', name: 'Single Smash Burger', item_type: 'STANDARD', supply_category: 'HOT_FOOD', base_price_minor: 700, kds_station_code: 'GRILL', container_material: 'NONE', container_volume_ml: null, pack_unit_count: 1, drs_gtin: null, is_drs_scheme_stock: false },
    { item_id: '0191d000-0003-7000-8000-000000000003', sku: 'FRIES_REG', name: 'Skin-On Fries', item_type: 'STANDARD', supply_category: 'HOT_FOOD', base_price_minor: 300, kds_station_code: 'FRY', container_material: 'NONE', container_volume_ml: null, pack_unit_count: 1, drs_gtin: null, is_drs_scheme_stock: false },
    { item_id: '0191d000-0004-7000-8000-000000000004', sku: 'WRAP_COLD_CAESAR', name: 'Cold Chicken Caesar Wrap', item_type: 'STANDARD', supply_category: 'COLD_FOOD', base_price_minor: 580, kds_station_code: 'PREP', container_material: 'NONE', container_volume_ml: null, pack_unit_count: 1, drs_gtin: null, is_drs_scheme_stock: false },
    { item_id: '0191d000-0005-7000-8000-000000000005', sku: 'COLA_PET_500', name: 'Cola 500ml PET Bottle', item_type: 'STANDARD', supply_category: 'PACKAGED_SOFT_DRINK', base_price_minor: 250, kds_station_code: 'DRINKS_EXPEDITE', container_material: 'PET', container_volume_ml: 500, pack_unit_count: 1, drs_gtin: '05449000000996', is_drs_scheme_stock: true },
    { item_id: '0191d000-0006-7000-8000-000000000006', sku: 'WATER_PET_750', name: 'Sparkling Water 750ml PET', item_type: 'STANDARD', supply_category: 'PACKAGED_SOFT_DRINK', base_price_minor: 280, kds_station_code: 'DRINKS_EXPEDITE', container_material: 'PET', container_volume_ml: 750, pack_unit_count: 1, drs_gtin: '05391512345678', is_drs_scheme_stock: true },
    { item_id: '0191d000-0007-7000-8000-000000000007', sku: 'GINGER_GLASS_330', name: 'Craft Ginger Beer 330ml Glass', item_type: 'STANDARD', supply_category: 'PACKAGED_SOFT_DRINK', base_price_minor: 320, kds_station_code: 'DRINKS_EXPEDITE', container_material: 'GLASS', container_volume_ml: 330, pack_unit_count: 1, drs_gtin: '05060123456789', is_drs_scheme_stock: true },
    { item_id: '0191d000-0008-7000-8000-000000000008', sku: 'FOUNTAIN_COLA', name: 'Post-Mix Fountain Cola (Cup)', item_type: 'STANDARD', supply_category: 'PACKAGED_SOFT_DRINK', base_price_minor: 220, kds_station_code: 'DRINKS_EXPEDITE', container_material: 'NONE', container_volume_ml: null, pack_unit_count: 1, drs_gtin: null, is_drs_scheme_stock: false },
  ] as CatalogItem[],
  comboComponents: [
    { combo_item_id: '0191d000-0001-7000-8000-000000000001', child_item_id: '0191d000-0002-7000-8000-000000000002', quantity: 1 },
    { combo_item_id: '0191d000-0001-7000-8000-000000000001', child_item_id: '0191d000-0003-7000-8000-000000000003', quantity: 1 },
    { combo_item_id: '0191d000-0001-7000-8000-000000000001', child_item_id: '0191d000-0005-7000-8000-000000000005', quantity: 1 },
  ] as ComboComponent[],
  orders: [] as Array<{ order: PricedOrder; status: 'NEW' | 'READY' }>,
  drsLedger: [] as Array<any>,
};

let usePostgres = false;
let mqConnected = false;
const pool = DATABASE_URL
  ? new pg.Pool({
      connectionString: DATABASE_URL.replace('?sslmode=require', ''),
      ssl: DATABASE_URL.includes('ondigitalocean.com') || process.env.PGSSLMODE === 'require' ? { rejectUnauthorized: false } : false,
      keepAlive: true,
      keepAliveInitialDelayMillis: 30000,
    })
  : null;

async function initDatabaseIfConfigured() {
  if (!pool) {
    console.log('[DualTill Cloud API] No DATABASE_URL set — running in Demo Memory Mode until PostgreSQL is attached.');
    return;
  }
  try {
    const check = await pool.query("SELECT to_regclass('public.venues') AS tbl");
    if (!check.rows[0]?.tbl) {
      const sqlPath = path.resolve(__dirname, '../../../infra/db/init.sql');
      if (fs.existsSync(sqlPath)) {
        console.log('[DualTill Cloud API] Fresh PostgreSQL database detected — applying infra/db/init.sql automatically...');
        const ddl = fs.readFileSync(sqlPath, 'utf-8');
        await pool.query(ddl);
        console.log('[DualTill Cloud API] PostgreSQL schema & IE/UK/Wales seed data initialized!');
      }
    }
    usePostgres = true;
    console.log('[DualTill Cloud API] Connected to PostgreSQL database.');
  } catch (err: any) {
    usePostgres = false;
    console.warn('[DualTill Cloud API] PostgreSQL unavailable (' + err.message + ') — falling back to Demo Memory Mode.');
  }
}

const app = express();
app.use(cors());
app.use(express.json({ limit: '5mb' }));

// Serve compiled React UI directly from Cloud API for single-service DigitalOcean deployments
const uiDistPath = path.resolve(__dirname, '../../web-ui/dist');
if (fs.existsSync(uiDistPath)) {
  app.use(express.static(uiDistPath));
}

app.use('/api/sync', (req, res, next) => {
  const expected = process.env.PILOT_SYNC_SECRET;
  if (expected && req.headers['x-dualtill-secret'] !== expected) {
    return res.status(401).json({ error: 'Invalid Edge sync secret' });
  }
  next();
});

async function loadVenueBootstrap(venueId: string) {
  if (!usePostgres || !pool) {
    const venue = memoryStore.venues.find((v) => v.venue_id === venueId) ?? memoryStore.venues[0];
    return {
      venue,
      catalog: memoryStore.catalog,
      comboComponents: memoryStore.comboComponents,
      taxRules: memoryStore.taxRules.filter((r) => r.jurisdiction_code === venue.jurisdiction_code),
      drsRules: memoryStore.drsRules.filter((r) => r.jurisdiction_code === venue.jurisdiction_code),
    };
  }

  const venueRes = await pool.query('SELECT * FROM venues WHERE venue_id = $1', [venueId]);
  if (venueRes.rowCount === 0) throw new Error('Venue ' + venueId + ' not found');
  const venue = venueRes.rows[0];

  const [catalogRes, comboRes, taxRes, drsRes] = await Promise.all([
    pool.query('SELECT * FROM catalog_items WHERE tenant_id = $1 ORDER BY item_type, name', [venue.tenant_id]),
    pool.query('SELECT * FROM combo_components'),
    pool.query('SELECT * FROM tax_rules WHERE jurisdiction_code = $1', [venue.jurisdiction_code]),
    pool.query('SELECT * FROM drs_jurisdiction_rules WHERE jurisdiction_code = $1', [venue.jurisdiction_code]),
  ]);

  return {
    venue,
    catalog: catalogRes.rows,
    comboComponents: comboRes.rows,
    taxRules: taxRes.rows.map((r) => ({ ...r, vat_rate: Number(r.vat_rate) })),
    drsRules: drsRes.rows,
  };
}

async function persistPricedOrderTx(order: PricedOrder): Promise<boolean> {
  if (!usePostgres || !pool) {
    if (memoryStore.orders.some((o) => o.order.idempotency_key === order.idempotency_key)) return false;
    memoryStore.orders.unshift({ order, status: 'NEW' });
    for (const draft of order.drs_ledger_drafts) {
      memoryStore.drsLedger.unshift({
        ...draft,
        venue_id: order.venue_id,
        order_id: order.order_id,
        currency_code: order.currency_code,
        recorded_at: new Date().toISOString(),
        erp_synced_at: new Date().toISOString(),
      });
    }
    return true;
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const insertOrder = await client.query(
      'INSERT INTO orders (' +
        'order_id, venue_id, edge_node_id, idempotency_key, display_number, ' +
        'channel, fulfilment_mode, status, pager_number, customer_phone_e164, ' +
        'currency_code, items_gross_minor, discount_total_minor, vat_total_minor, ' +
        'drs_deposit_total_minor, payable_total_minor, placed_at, paid_at, synced_at' +
      ') VALUES ($1,$2,$3,$4,$5,$6,$7,\'IN_PREP\',$8,$9,$10,$11,$12,$13,$14,$15,$16,$16,NOW()) ' +
      'ON CONFLICT (idempotency_key) DO NOTHING RETURNING order_id',
      [
        order.order_id,
        order.venue_id,
        order.edge_node_id,
        order.idempotency_key,
        order.display_number,
        order.channel,
        order.fulfilment_mode,
        order.pager_number,
        order.customer_phone_e164,
        order.currency_code,
        order.items_gross_minor,
        order.discount_total_minor,
        order.vat_total_minor,
        order.drs_deposit_total_minor,
        order.payable_total_minor,
        order.placed_at,
      ]
    );

    if (insertOrder.rowCount === 0) {
      await client.query('ROLLBACK');
      return false;
    }

    for (const line of order.lines) {
      await client.query(
        'INSERT INTO order_lines (' +
          'order_line_id, order_id, parent_line_id, item_id, sku_snapshot, name_snapshot, ' +
          'quantity, allocated_gross_minor, vat_rate, vat_amount_minor, ' +
          'drs_unit_deposit_minor, drs_line_deposit_minor, kitchen_notes' +
        ') VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)',
        [
          line.order_line_id,
          order.order_id,
          line.parent_line_id,
          line.item_id,
          line.sku_snapshot,
          line.name_snapshot,
          line.quantity,
          line.allocated_gross_minor,
          line.vat_rate,
          line.vat_amount_minor,
          line.drs_unit_deposit_minor,
          line.drs_line_deposit_minor,
          line.kitchen_notes,
        ]
      );
    }

    const stationLines = order.lines.filter((l) => l.kds_station_code !== null);
    if (stationLines.length > 0) {
      const ticketId = uuidv7();
      await client.query(
        'INSERT INTO kds_tickets (ticket_id, order_id, venue_id, station_code, status) VALUES ($1, $2, $3, \'EXPEDITE_PASS\', \'NEW\')',
        [ticketId, order.order_id, order.venue_id]
      );
      for (const sl of stationLines) {
        await client.query(
          'INSERT INTO kds_ticket_items (ticket_item_id, ticket_id, order_line_id, display_name, quantity, container_handling) VALUES ($1, $2, $3, $4, $5, $6)',
          [uuidv7(), ticketId, sl.order_line_id, sl.name_snapshot, sl.quantity, sl.container_handling]
        );
      }
    }

    for (const draft of order.drs_ledger_drafts) {
      await client.query(
        'INSERT INTO drs_ledger_entries (' +
          'ledger_entry_id, venue_id, order_id, order_line_id, entry_type, ' +
          'container_material, container_count, unit_deposit_minor, net_clearing_minor, currency_code, erp_synced_at' +
        ') VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,' + (mqConnected ? 'NULL' : 'NOW()') + ')',
        [
          draft.ledger_entry_id,
          order.venue_id,
          order.order_id,
          draft.order_line_id,
          draft.entry_type,
          draft.container_material,
          draft.container_count,
          draft.unit_deposit_minor,
          draft.net_clearing_minor,
          order.currency_code,
        ]
      );

      await client.query(
        'INSERT INTO outbox_events (event_id, aggregate_type, aggregate_id, routing_key, payload) VALUES ($1, \'DRS_LEDGER\', $2, $3, $4)',
        [
          uuidv7(),
          draft.ledger_entry_id,
          'drs.ledger.recorded.' + order.venue_id,
          JSON.stringify({ event_type: 'drs.ledger.recorded', venue_id: order.venue_id, data: draft }),
        ]
      );
    }

    await client.query(
      'INSERT INTO outbox_events (event_id, aggregate_type, aggregate_id, routing_key, payload) VALUES ($1, \'ORDER\', $2, $3, $4)',
      [
        uuidv7(),
        order.order_id,
        'order.created.' + order.venue_id,
        JSON.stringify({ event_type: 'order.created', venue_id: order.venue_id, data: order }),
      ]
    );

    await client.query('COMMIT');
    return true;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

app.get('/api/health', (_req, res) => {
  res.json({
    status: 'ok',
    service: 'dualtill-cloud-api',
    storageMode: usePostgres ? 'POSTGRES' : 'DEMO_MEMORY',
    rabbitMqConnected: mqConnected,
  });
});

app.get('/api/venues', async (_req, res) => {
  try {
    if (!usePostgres || !pool) return res.json(memoryStore.venues);
    const result = await pool.query('SELECT * FROM venues ORDER BY name');
    res.json(result.rows);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/venues/:venueId', async (req, res) => {
  try {
    const { charge_drs_on_dine_in, drs_takeback_exempt, drs_return_map_qr_url, sms_sender_id } = req.body;
    if (!usePostgres || !pool) {
      const v = memoryStore.venues.find((x) => x.venue_id === req.params.venueId);
      if (!v) return res.status(404).json({ error: 'Venue not found' });
      if (typeof charge_drs_on_dine_in === "boolean") v.charge_drs_on_dine_in = charge_drs_on_dine_in;
      if (typeof drs_takeback_exempt === "boolean") v.drs_takeback_exempt = drs_takeback_exempt;
      if (drs_return_map_qr_url !== undefined) v.drs_return_map_qr_url = drs_return_map_qr_url;
      if (sms_sender_id !== undefined) v.sms_sender_id = sms_sender_id;
      return res.json(v);
    }
    const result = await pool.query(
      'UPDATE venues SET ' +
        'charge_drs_on_dine_in = COALESCE($1, charge_drs_on_dine_in), ' +
        'drs_takeback_exempt = COALESCE($2, drs_takeback_exempt), ' +
        'drs_return_map_qr_url = COALESCE($3, drs_return_map_qr_url), ' +
        'sms_sender_id = COALESCE($4, sms_sender_id) ' +
      'WHERE venue_id = $5 RETURNING *',
      [charge_drs_on_dine_in, drs_takeback_exempt, drs_return_map_qr_url, sms_sender_id, req.params.venueId]
    );
    res.json(result.rows[0]);
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/bootstrap/:venueId', async (req, res) => {
  try {
    const data = await loadVenueBootstrap(req.params.venueId);
    res.json(data);
  } catch (err: any) {
    res.status(404).json({ error: err.message });
  }
});

app.post('/api/catalog', async (req, res) => {
  try {
    const {
      tenant_id,
      sku,
      name,
      supply_category,
      base_price_minor,
      kds_station_code,
      container_material,
      container_volume_ml,
      pack_unit_count,
      drs_gtin,
      is_drs_scheme_stock,
    } = req.body;

    if (!usePostgres || !pool) {
      const item: CatalogItem = {
        item_id: uuidv7(),
        sku,
        name,
        item_type: 'STANDARD',
        supply_category: supply_category ?? 'PACKAGED_SOFT_DRINK',
        base_price_minor: Number(base_price_minor),
        kds_station_code: kds_station_code ?? 'DRINKS_EXPEDITE',
        container_material: container_material ?? 'NONE',
        container_volume_ml: container_material === 'NONE' ? null : Number(container_volume_ml),
        pack_unit_count: Number(pack_unit_count ?? 1),
        drs_gtin: drs_gtin || null,
        is_drs_scheme_stock: Boolean(is_drs_scheme_stock),
      };
      const idx = memoryStore.catalog.findIndex((c) => c.sku === sku);
      if (idx >= 0) memoryStore.catalog[idx] = { ...item, item_id: memoryStore.catalog[idx].item_id };
      else memoryStore.catalog.push(item);
      return res.status(201).json(item);
    }

    const tenant = tenant_id ?? TENANT_ID;
    const result = await pool.query(
      'INSERT INTO catalog_items (' +
        'item_id, tenant_id, sku, name, item_type, supply_category, base_price_minor, ' +
        'kds_station_code, container_material, container_volume_ml, pack_unit_count, drs_gtin, is_drs_scheme_stock' +
      ') VALUES ($1,$2,$3,$4,\'STANDARD\',$5,$6,$7,$8,$9,$10,$11,$12) ' +
      'ON CONFLICT (tenant_id, sku) DO UPDATE SET ' +
        'name = EXCLUDED.name, base_price_minor = EXCLUDED.base_price_minor, ' +
        'container_material = EXCLUDED.container_material, container_volume_ml = EXCLUDED.container_volume_ml, ' +
        'pack_unit_count = EXCLUDED.pack_unit_count, drs_gtin = EXCLUDED.drs_gtin, ' +
        'is_drs_scheme_stock = EXCLUDED.is_drs_scheme_stock RETURNING *',
      [
        uuidv7(),
        tenant,
        sku,
        name,
        supply_category ?? 'PACKAGED_SOFT_DRINK',
        Number(base_price_minor),
        kds_station_code ?? 'DRINKS_EXPEDITE',
        container_material ?? 'NONE',
        container_material === 'NONE' ? null : Number(container_volume_ml),
        Number(pack_unit_count ?? 1),
        drs_gtin || null,
        Boolean(is_drs_scheme_stock),
      ]
    );
    res.status(201).json(result.rows[0]);
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/orders', async (req, res) => {
  try {
    const { venueId, channel, fulfilmentMode, pagerNumber, customerPhoneE164, basket } = req.body;
    const boot = await loadVenueBootstrap(venueId);
    const priced = calculateOrderPricing({
      venue: boot.venue,
      catalog: boot.catalog,
      comboComponents: boot.comboComponents,
      taxRules: boot.taxRules,
      drsRules: boot.drsRules,
      channel: channel ?? 'WEB_PICKUP',
      fulfilmentMode,
      pagerNumber,
      customerPhoneE164,
      basket,
    });
    await persistPricedOrderTx(priced);
    const receiptText = renderEscPosReceiptText(priced, boot.venue, usePostgres ? 'CLOUD PG' : 'CLOUD DEMO');
    res.status(201).json({ ...priced, order: priced, receiptText });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/kds/:venueId', async (req, res) => {
  try {
    const { venueId } = req.params;
    if (!usePostgres || !pool) {
      const active = memoryStore.orders
        .filter((o) => o.order.venue_id === venueId && o.status === 'NEW')
        .map((o) => ({ order: o.order, kds_status: 'NEW', sync_status: 'SYNCED' }));
      return res.json(active);
    }
    const ordRes = await pool.query(
      "SELECT * FROM orders WHERE venue_id = $1 AND status = 'IN_PREP' ORDER BY placed_at ASC LIMIT 30",
      [venueId]
    );
    const results = [];
    for (const ord of ordRes.rows) {
      const linesRes = await pool.query(
        "SELECT ol.*, ci.item_type, ci.kds_station_code, COALESCE(kti.container_handling, 'NONE') AS container_handling " +
        "FROM order_lines ol " +
        "JOIN catalog_items ci ON ci.item_id = ol.item_id " +
        "LEFT JOIN kds_ticket_items kti ON kti.order_line_id = ol.order_line_id " +
        "WHERE ol.order_id = $1",
        [ord.order_id]
      );
      results.push({
        order: { ...ord, lines: linesRes.rows },
        kds_status: 'NEW',
        sync_status: 'SYNCED',
      });
    }
    res.json(results);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

async function markOrderReadyInCloud(orderId: string) {
  if (!usePostgres || !pool) {
    const found = memoryStore.orders.find((o) => o.order.order_id === orderId);
    if (found) found.status = 'READY';
    return found?.order ?? null;
  }
  const ordRes = await pool.query(
    'UPDATE orders SET status = \'READY\' WHERE order_id = $1 AND status <> \'READY\' RETURNING *',
    [orderId]
  );
  if (ordRes.rowCount === 0) return null;
  const ord = ordRes.rows[0];
  const venueRes = await pool.query('SELECT sms_sender_id FROM venues WHERE venue_id = $1', [ord.venue_id]);
  const senderId = venueRes.rows[0]?.sms_sender_id ?? 'DUALTILL';

  await pool.query('UPDATE kds_tickets SET status = \'READY\', ready_at = NOW() WHERE order_id = $1', [orderId]);
  await pool.query(
    'INSERT INTO outbox_events (event_id, aggregate_type, aggregate_id, routing_key, payload) VALUES ($1, \'KDS_TICKET\', $2, $3, $4)',
    [
      uuidv7(),
      orderId,
      'kds.order.ready.' + ord.venue_id,
      JSON.stringify({
        event_type: 'kds.order.ready',
        venue_id: ord.venue_id,
        data: {
          order_id: ord.order_id,
          display_number: ord.display_number,
          pager_number: ord.pager_number,
          customer_phone_e164: ord.customer_phone_e164,
          sms_sender_id: senderId,
        },
      }),
    ]
  );
  return ord;
}

app.post('/api/sync/batch', async (req, res) => {
  try {
    const { orders, readyOrderIds } = req.body as { orders: PricedOrder[]; readyOrderIds?: string[] };
    const syncedOrderIds: string[] = [];
    for (const order of orders ?? []) {
      await persistPricedOrderTx(order);
      syncedOrderIds.push(order.order_id);
    }
    for (const readyId of readyOrderIds ?? []) {
      await markOrderReadyInCloud(readyId);
    }
    res.json({ syncedOrderIds, syncedAt: new Date().toISOString() });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/kds/orders/:orderId/ready', async (req, res) => {
  try {
    const updated = await markOrderReadyInCloud(req.params.orderId);
    res.json({ ok: true, order: updated });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/drs-ledger/:venueId', async (req, res) => {
  try {
    const { venueId } = req.params;
    if (!usePostgres || !pool) {
      const entries = memoryStore.drsLedger.filter((e) => e.venue_id === venueId);
      const summary = {
        collected_clearing_minor: entries.filter((e) => e.entry_type === 'CUSTOMER_DEPOSIT_COLLECTED').reduce((s, e) => s + e.net_clearing_minor, 0),
        takeaway_containers_sold: entries.filter((e) => e.entry_type === 'CUSTOMER_DEPOSIT_COLLECTED').reduce((s, e) => s + e.container_count, 0),
        dine_in_containers_retained: entries.filter((e) => e.entry_type === 'DINE_IN_CONTAINER_RETAINED').reduce((s, e) => s + e.container_count, 0),
        expected_boh_reclaim_minor: entries.filter((e) => e.entry_type === 'DINE_IN_CONTAINER_RETAINED').reduce((s, e) => s + e.container_count * e.unit_deposit_minor, 0),
        bag_reclaimed_containers: entries.filter((e) => e.entry_type === 'SCHEME_COLLECTION_RECLAIMED').reduce((s, e) => s + e.container_count, 0),
        bag_reclaimed_minor: entries.filter((e) => e.entry_type === 'SCHEME_COLLECTION_RECLAIMED').reduce((s, e) => s + e.net_clearing_minor, 0),
      };
      return res.json({ summary, entries });
    }

    const [summaryRes, entriesRes] = await Promise.all([
      pool.query(
        'SELECT ' +
          'COALESCE(SUM(CASE WHEN entry_type = \'WHOLESALE_DEPOSIT_PAID\' THEN net_clearing_minor ELSE 0 END), 0)::int AS wholesale_paid_minor, ' +
          'COALESCE(SUM(CASE WHEN entry_type = \'CUSTOMER_DEPOSIT_COLLECTED\' THEN net_clearing_minor ELSE 0 END), 0)::int AS collected_clearing_minor, ' +
          'COALESCE(SUM(CASE WHEN entry_type = \'CUSTOMER_DEPOSIT_COLLECTED\' THEN container_count ELSE 0 END), 0)::int AS takeaway_containers_sold, ' +
          'COALESCE(SUM(CASE WHEN entry_type = \'DINE_IN_CONTAINER_RETAINED\' THEN container_count ELSE 0 END), 0)::int AS dine_in_containers_retained, ' +
          'COALESCE(SUM(CASE WHEN entry_type = \'DINE_IN_CONTAINER_RETAINED\' THEN container_count * unit_deposit_minor ELSE 0 END), 0)::int AS expected_boh_reclaim_minor, ' +
          'COALESCE(SUM(CASE WHEN entry_type = \'SCHEME_COLLECTION_RECLAIMED\' THEN container_count ELSE 0 END), 0)::int AS bag_reclaimed_containers, ' +
          'COALESCE(SUM(CASE WHEN entry_type = \'SCHEME_COLLECTION_RECLAIMED\' THEN net_clearing_minor ELSE 0 END), 0)::int AS bag_reclaimed_minor ' +
        'FROM drs_ledger_entries WHERE venue_id = $1',
        [venueId]
      ),
      pool.query('SELECT * FROM drs_ledger_entries WHERE venue_id = $1 ORDER BY recorded_at DESC LIMIT 30', [venueId]),
    ]);
    res.json({ summary: summaryRes.rows[0], entries: entriesRes.rows });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/drs-ledger/:venueId/manual', async (req, res) => {
  try {
    const { venueId } = req.params;
    const { entry_type, container_material, container_count, unit_deposit_minor, currency_code, external_reference } = req.body;
    const id = uuidv7();
    const totalMinor = Number(container_count) * Number(unit_deposit_minor);

    if (!usePostgres || !pool) {
      const entry = {
        ledger_entry_id: id,
        venue_id: venueId,
        entry_type,
        container_material,
        container_count: Number(container_count),
        unit_deposit_minor: Number(unit_deposit_minor),
        net_clearing_minor: totalMinor,
        currency_code,
        external_reference: external_reference || null,
        recorded_at: new Date().toISOString(),
        erp_synced_at: new Date().toISOString(),
      };
      memoryStore.drsLedger.unshift(entry);
      return res.status(201).json(entry);
    }

    const entryRes = await pool.query(
      'INSERT INTO drs_ledger_entries (' +
        'ledger_entry_id, venue_id, entry_type, container_material, container_count, ' +
        'unit_deposit_minor, net_clearing_minor, currency_code, external_reference, erp_synced_at' +
      ') VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,' + (mqConnected ? 'NULL' : 'NOW()') + ') RETURNING *',
      [id, venueId, entry_type, container_material, Number(container_count), Number(unit_deposit_minor), totalMinor, currency_code, external_reference || null]
    );
    await pool.query(
      'INSERT INTO outbox_events (event_id, aggregate_type, aggregate_id, routing_key, payload) VALUES ($1, \'DRS_LEDGER\', $2, $3, $4)',
      [uuidv7(), id, 'drs.ledger.recorded.' + venueId, JSON.stringify({ event_type: 'drs.ledger.recorded', venue_id: venueId, data: entryRes.rows[0] })]
    );
    res.status(201).json(entryRes.rows[0]);
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

// SPA catch-all so refreshing any route on DigitalOcean serves index.html
app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api')) return next();
  const indexHtml = path.join(uiDistPath, 'index.html');
  if (fs.existsSync(indexHtml)) {
    return res.sendFile(indexHtml);
  }
  res.json({ status: 'ok', service: 'dualtill-cloud-api' });
});

async function startMessagingWorkers() {
  if (!RABBITMQ_URL || !usePostgres || !pool) return;
  const conn = await amqplib.connect(RABBITMQ_URL);
  const ch = await conn.createChannel();
  await ch.assertExchange(EXCHANGE, 'topic', { durable: true });
  mqConnected = true;

  const qDrs = 'q.cloud.drs.accounting';
  await ch.assertQueue(qDrs, { durable: true });
  await ch.bindQueue(qDrs, EXCHANGE, 'drs.ledger.recorded.*');
  ch.consume(qDrs, async (msg) => {
    if (!msg) return;
    const event = JSON.parse(msg.content.toString());
    await pool.query('UPDATE drs_ledger_entries SET erp_synced_at = NOW() WHERE ledger_entry_id = $1', [event.data.ledger_entry_id]);
    ch.ack(msg);
  });

  const qSms = 'q.cloud.notifications.sms';
  await ch.assertQueue(qSms, { durable: true });
  await ch.bindQueue(qSms, EXCHANGE, 'kds.order.ready.*');
  ch.consume(qSms, async (msg) => {
    if (!msg) return;
    const event = JSON.parse(msg.content.toString());
    if (event.data.customer_phone_e164) {
      console.log('[SMS-Gateway] SenderID [' + event.data.sms_sender_id + '] -> ' + event.data.customer_phone_e164 + ': Order #' + event.data.display_number + ' is ready!');
    }
    ch.ack(msg);
  });

  setInterval(async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const res = await client.query(
        'SELECT * FROM outbox_events WHERE published_at IS NULL ORDER BY created_at ASC LIMIT 50 FOR UPDATE SKIP LOCKED'
      );
      for (const row of res.rows) {
        ch.publish(EXCHANGE, row.routing_key, Buffer.from(JSON.stringify(row.payload)), {
          persistent: true,
          messageId: row.event_id,
        });
        await client.query('UPDATE outbox_events SET published_at = NOW() WHERE event_id = $1', [row.event_id]);
      }
      await client.query('COMMIT');
    } catch {
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
  }, 1000);
}

app.listen(PORT, '0.0.0.0', async () => {
  console.log('[DualTill Cloud API] Listening on http://0.0.0.0:' + PORT);
  await initDatabaseIfConfigured();
  try {
    await startMessagingWorkers();
    if (mqConnected) console.log('[DualTill Cloud API] Connected to RabbitMQ exchange ' + EXCHANGE);
  } catch (err: any) {
    console.warn('[DualTill Cloud API] RabbitMQ not attached yet (' + err.message + ') — running inline sync.');
  }
});
