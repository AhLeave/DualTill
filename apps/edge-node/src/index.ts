import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import dotenv from 'dotenv';
import express from 'express';
import cors from 'cors';
import { WebSocketServer, WebSocket } from 'ws';
import amqplib from 'amqplib';
import { calculateOrderPricing, PricedOrder, renderEscPosReceiptText } from '@dualtill/core';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, '../../../.env') });

const EDGE_PORT = Number(process.env.EDGE_NODE_PORT ?? 4100);
const CLOUD_API_URL = process.env.CLOUD_API_URL ?? 'http://localhost:4000';
const RABBITMQ_URL = process.env.RABBITMQ_URL ?? 'amqp://dualtill:dualtill_dev_pw@localhost:5672';
const EDGE_NODE_ID = process.env.EDGE_NODE_ID ?? 'edge-node-01';
const PILOT_SYNC_SECRET = process.env.PILOT_SYNC_SECRET ?? '';

const sqlite = new DatabaseSync(path.resolve(__dirname, '../edge-local.sqlite'));
sqlite.exec(
  'CREATE TABLE IF NOT EXISTS venue_cache (venue_id TEXT PRIMARY KEY, bootstrap_json TEXT NOT NULL, updated_at TEXT NOT NULL);' +
  'CREATE TABLE IF NOT EXISTS local_orders (order_id TEXT PRIMARY KEY, venue_id TEXT NOT NULL, order_json TEXT NOT NULL, kds_status TEXT NOT NULL DEFAULT \'NEW\', sync_status TEXT NOT NULL DEFAULT \'PENDING\', ready_synced INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);'
);

let offlineSimulated = false;

const app = express();
app.use(cors());
app.use(express.json());

const uiDistPath = path.resolve(__dirname, '../../web-ui/dist');
if (fs.existsSync(uiDistPath)) {
  app.use(express.static(uiDistPath));
}

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws/kds' });

function broadcastKds(payload: unknown) {
  const msg = JSON.stringify(payload);
  for (const client of wss.clients) {
    if (client.readyState === WebSocket.OPEN) {
      client.send(msg);
    }
  }
}

function triggerCoasterPager(pagerNumber: string, displayNumber: string) {
  console.log('[EDGE PAGER ADAPTER -> RETEKESS/SOLT TX] Buzzing Coaster #' + pagerNumber + ' (VIBRATE+FLASH 15s) for Order #' + displayNumber);
}

async function getVenueBootstrapCached(venueId: string) {
  if (!offlineSimulated) {
    try {
      const resp = await fetch(CLOUD_API_URL + '/api/bootstrap/' + venueId);
      if (resp.ok) {
        const data = await resp.json();
        sqlite
          .prepare(
            'INSERT INTO venue_cache (venue_id, bootstrap_json, updated_at) VALUES (?, ?, ?) ' +
            'ON CONFLICT(venue_id) DO UPDATE SET bootstrap_json = excluded.bootstrap_json, updated_at = excluded.updated_at'
          )
          .run(venueId, JSON.stringify(data), new Date().toISOString());
        return data;
      }
    } catch {
      // Fallback to SQLite cache when Cloud API is unreachable
    }
  }
  const cached = sqlite.prepare('SELECT bootstrap_json FROM venue_cache WHERE venue_id = ?').get(venueId) as { bootstrap_json: string } | undefined;
  if (!cached) {
    throw new Error('No local venue cache yet. Connect online once to hydrate Edge SQLite.');
  }
  return JSON.parse(cached.bootstrap_json);
}

app.get('/edge/status', (_req, res) => {
  const row = sqlite
    .prepare('SELECT COUNT(*) AS cnt FROM local_orders WHERE sync_status = \'PENDING\' OR (kds_status = \'READY\' AND ready_synced = 0)')
    .get() as { cnt: number };
  res.json({ edgeNodeId: EDGE_NODE_ID, offlineSimulated, pendingSyncCount: row.cnt });
});

app.post('/edge/simulate-offline', (req, res) => {
  offlineSimulated = Boolean(req.body.offline);
  console.log('[DualTill Edge] Offline WAN Cut Mode: ' + (offlineSimulated ? 'ENABLED' : 'RESTORED'));
  if (!offlineSimulated) void flushOfflineQueueToCloud();
  res.json({ offlineSimulated });
});

app.post('/edge/pagers/test', (req, res) => {
  const pagerNumber = String(req.body.pagerNumber || '042');
  triggerCoasterPager(pagerNumber, 'TEST');
  res.json({ ok: true, pagerNumber });
});

app.get('/edge/bootstrap/:venueId', async (req, res) => {
  try {
    const data = await getVenueBootstrapCached(req.params.venueId);
    res.json(data);
  } catch (err: any) {
    res.status(503).json({ error: err.message });
  }
});

app.post('/edge/orders', async (req, res) => {
  try {
    const { venueId, channel, fulfilmentMode, pagerNumber, customerPhoneE164, basket } = req.body;
    const boot = await getVenueBootstrapCached(venueId);
    const priced = calculateOrderPricing({
      edgeNodeId: EDGE_NODE_ID,
      venue: boot.venue,
      catalog: boot.catalog,
      comboComponents: boot.comboComponents,
      taxRules: boot.taxRules,
      drsRules: boot.drsRules,
      channel: channel ?? 'POS',
      fulfilmentMode,
      pagerNumber,
      customerPhoneE164,
      basket,
    });

    sqlite
      .prepare('INSERT INTO local_orders (order_id, venue_id, order_json, kds_status, sync_status, created_at) VALUES (?, ?, ?, \'NEW\', \'PENDING\', ?)')
      .run(priced.order_id, priced.venue_id, JSON.stringify(priced), priced.placed_at);

    const receiptText = renderEscPosReceiptText(priced, boot.venue, offlineSimulated ? 'OFFLINE EDGE' : 'ONLINE EDGE');
    console.log('\n[EDGE ESC/POS SPOOLER]\n' + receiptText + '\n');

    broadcastKds({ type: 'KDS_NEW_ORDER', order: priced, kds_status: 'NEW' });
    void flushOfflineQueueToCloud();

    res.status(201).json({ order: priced, receiptText });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/edge/kds/:venueId', (req, res) => {
  const rows = sqlite
    .prepare('SELECT order_json, kds_status, sync_status FROM local_orders WHERE venue_id = ? AND kds_status = \'NEW\' ORDER BY created_at ASC')
    .all(req.params.venueId) as Array<{ order_json: string; kds_status: string; sync_status: string }>;

  res.json(
    rows.map((r) => ({
      order: JSON.parse(r.order_json) as PricedOrder,
      kds_status: r.kds_status,
      sync_status: r.sync_status,
    }))
  );
});

app.post('/edge/kds/orders/:orderId/ready', async (req, res) => {
  const { orderId } = req.params;
  const row = sqlite.prepare('SELECT order_json FROM local_orders WHERE order_id = ?').get(orderId) as { order_json: string } | undefined;
  if (!row) return res.status(404).json({ error: 'Order not found on Edge Node' });
  const order = JSON.parse(row.order_json) as PricedOrder;

  sqlite.prepare('UPDATE local_orders SET kds_status = \'READY\' WHERE order_id = ?').run(orderId);
  if (order.pager_number) {
    triggerCoasterPager(order.pager_number, order.display_number);
  }

  broadcastKds({ type: 'KDS_ORDER_READY', orderId });
  void flushOfflineQueueToCloud();
  res.json({ ok: true, pagedLocally: Boolean(order.pager_number) });
});

let syncing = false;
async function flushOfflineQueueToCloud() {
  if (offlineSimulated || syncing) return;
  syncing = true;
  try {
    const pendingRows = sqlite.prepare('SELECT order_json FROM local_orders WHERE sync_status = \'PENDING\' LIMIT 25').all() as Array<{ order_json: string }>;
    const readyRows = sqlite.prepare('SELECT order_id FROM local_orders WHERE kds_status = \'READY\' AND ready_synced = 0 LIMIT 25').all() as Array<{ order_id: string }>;
    if (pendingRows.length === 0 && readyRows.length === 0) return;

    const resp = await fetch(CLOUD_API_URL + '/api/sync/batch', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-dualtill-secret': PILOT_SYNC_SECRET,
      },
      body: JSON.stringify({
        orders: pendingRows.map((r) => JSON.parse(r.order_json)),
        readyOrderIds: readyRows.map((r) => r.order_id),
      }),
    });

    if (resp.ok) {
      const { syncedOrderIds } = (await resp.json()) as { syncedOrderIds: string[] };
      const markSynced = sqlite.prepare('UPDATE local_orders SET sync_status = \'SYNCED\' WHERE order_id = ?');
      for (const id of syncedOrderIds) markSynced.run(id);

      const markReadySynced = sqlite.prepare('UPDATE local_orders SET ready_synced = 1 WHERE order_id = ?');
      for (const r of readyRows) markReadySynced.run(r.order_id);

      broadcastKds({ type: 'EDGE_SYNC_COMPLETE', syncedCount: syncedOrderIds.length });
    }
  } catch {
    // Retain PENDING state in SQLite for next retry tick
  } finally {
    syncing = false;
  }
}

setInterval(() => void flushOfflineQueueToCloud(), 3000);

async function subscribeCloudWebOrders() {
  const conn = await amqplib.connect(RABBITMQ_URL);
  const ch = await conn.createChannel();
  await ch.assertExchange('pos.events.topic', 'topic', { durable: true });

  const qEdgeKds = 'q.edge.kds.' + EDGE_NODE_ID;
  await ch.assertQueue(qEdgeKds, { durable: true });
  await ch.bindQueue(qEdgeKds, 'pos.events.topic', 'order.created.*');

  ch.consume(qEdgeKds, (msg) => {
    if (!msg) return;
    if (offlineSimulated) {
      ch.nack(msg, false, true);
      return;
    }
    const event = JSON.parse(msg.content.toString());
    const order = event.data as PricedOrder;
    const result = sqlite
      .prepare('INSERT OR IGNORE INTO local_orders (order_id, venue_id, order_json, kds_status, sync_status, created_at) VALUES (?, ?, ?, \'NEW\', \'SYNCED\', ?)')
      .run(order.order_id, order.venue_id, JSON.stringify(order), order.placed_at);

    if (result.changes > 0) {
      console.log('[DualTill Edge] Routed Cloud Online Order #' + order.display_number + ' -> Local KDS');
      broadcastKds({ type: 'KDS_NEW_ORDER', order, kds_status: 'NEW' });
    }
    ch.ack(msg);
  });
}

server.listen(EDGE_PORT, '0.0.0.0', async () => {
  console.log('[DualTill Edge Node] HTTP + KDS WebSocket listening on http://0.0.0.0:' + EDGE_PORT);
  try {
    await subscribeCloudWebOrders();
  } catch (err) {
    console.error('[DualTill Edge Node] RabbitMQ bridge offline at startup:', err);
  }
});
