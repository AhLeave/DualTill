import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import express from 'express';
import cors from 'cors';
import pg from 'pg';
import amqplib from 'amqplib';
import { calculateOrderPricing, PricedOrder, uuidv7 } from '@dualtill/core';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, '../../../.env') });

const PORT = Number(process.env.CLOUD_API_PORT ?? 4000);
const DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://dualtill:dualtill_dev_pw@localhost:5432/dualtill';
const RABBITMQ_URL = process.env.RABBITMQ_URL ?? 'amqp://dualtill:dualtill_dev_pw@localhost:5672';
const EXCHANGE = 'pos.events.topic';

// DigitalOcean Managed PostgreSQL SSL + VPC NAT TCP Keepalive configuration
const pool = new pg.Pool({
  connectionString: DATABASE_URL.replace('?sslmode=require', ''),
  ssl: DATABASE_URL.includes('ondigitalocean.com') ? { rejectUnauthorized: false } : false,
  keepAlive: true,
  keepAliveInitialDelayMillis: 30000,
});

const app = express();
app.use(cors());
app.use(express.json({ limit: '5mb' }));

// Shared-secret authentication guard for Edge-to-Cloud batch sync
app.use('/api/sync', (req, res, next) => {
  const expected = process.env.PILOT_SYNC_SECRET;
  if (expected && req.headers['x-dualtill-secret'] !== expected) {
    return res.status(401).json({ error: 'Invalid Edge sync secret' });
  }
  next();
});

async function loadVenueBootstrap(venueId: string) {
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

/** Persists PricedOrder + KDS Tickets + DRS Sub-Ledger + Outbox Events in 1 ACID tx */
async function persistPricedOrderTx(order: PricedOrder): Promise<boolean> {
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
          'container_material, container_count, unit_deposit_minor, net_clearing_minor, currency_code' +
        ') VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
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

// REST Endpoints
app.get('/api/health', (_req, res) => res.json({ status: 'ok', service: 'dualtill-cloud-api' }));

app.get('/api/venues', async (_req, res) => {
  try {
    const result = await pool.query('SELECT * FROM venues ORDER BY name');
    res.json(result.rows);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Back Office: Update venue DRS / SMS compliance configuration
app.patch('/api/venues/:venueId', async (req, res) => {
  try {
    const { charge_drs_on_dine_in, drs_takeback_exempt, drs_return_map_qr_url, sms_sender_id } = req.body;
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

// Back Office: Create or update a catalog SKU (including DRS container metadata)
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
    const tenant = tenant_id ?? '0191a000-0000-7000-8000-000000000000';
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

// Cloud Online / Dine-In QR Order Placement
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
    res.status(201).json(priced);
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/orders/:venueId', async (req, res) => {
  try {
    const result = await pool.query(
      'SELECT * FROM orders WHERE venue_id = $1 ORDER BY placed_at DESC LIMIT 30',
      [req.params.venueId]
    );
    res.json(result.rows);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

async function markOrderReadyInCloud(orderId: string) {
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

// Batch Sync Endpoint for Offline-to-Cloud Edge Nodes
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

// DRS Sub-Ledger Summary & Back OfficeWholesale / BOH Bag Entry Endpoints
app.get('/api/drs-ledger/:venueId', async (req, res) => {
  try {
    const { venueId } = req.params;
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
    const entryRes = await pool.query(
      'INSERT INTO drs_ledger_entries (' +
        'ledger_entry_id, venue_id, entry_type, container_material, container_count, ' +
        'unit_deposit_minor, net_clearing_minor, currency_code, external_reference' +
      ') VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *',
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

// Transactional Outbox Relay & RabbitMQ Cloud Workers
async function startMessagingWorkers() {
  const conn = await amqplib.connect(RABBITMQ_URL);
  const ch = await conn.createChannel();
  await ch.assertExchange(EXCHANGE, 'topic', { durable: true });

  const qDrs = 'q.cloud.drs.accounting';
  await ch.assertQueue(qDrs, { durable: true });
  await ch.bindQueue(qDrs, EXCHANGE, 'drs.ledger.recorded.*');
  ch.consume(qDrs, async (msg) => {
    if (!msg) return;
    const event = JSON.parse(msg.content.toString());
    await pool.query('UPDATE drs_ledger_entries SET erp_synced_at = NOW() WHERE ledger_entry_id = $1', [event.data.ledger_entry_id]);
    console.log('[DRS-ERP-Worker] Synced ' + event.data.entry_type + ' -> Xero/Sage GL 2150-DRS-CLEARING');
    ch.ack(msg);
  });

  const qSms = 'q.cloud.notifications.sms';
  await ch.assertQueue(qSms, { durable: true });
  await ch.bindQueue(qSms, EXCHANGE, 'kds.order.ready.*');
  ch.consume(qSms, async (msg) => {
    if (!msg) return;
    const event = JSON.parse(msg.content.toString());
    if (event.data.customer_phone_e164) {
      console.log('[SMS-Gateway] SenderID [' + event.data.sms_sender_id + '] -> ' + event.data.customer_phone_e164 + ': Order #' + event.data.display_number + ' is hot & ready!');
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

app.listen(PORT, async () => {
  console.log('[DualTill Cloud API] Listening on http://localhost:' + PORT);
  try {
    await startMessagingWorkers();
    console.log('[DualTill Cloud API] Connected to RabbitMQ exchange ' + EXCHANGE);
  } catch (err) {
    console.error('[DualTill Cloud API] RabbitMQ connection warning:', err);
  }
});
