import React, { useEffect, useMemo, useState } from 'react';
import {
  BasketRequestItem,
  calculateOrderPricing,
  CatalogItem,
  ComboComponent,
  DrsRule,
  formatMinorCurrency,
  FulfilmentMode,
  PricedOrder,
  TaxRule,
  VenueConfig,
} from '@dualtill/core';

const isLocalhost =
  typeof window !== 'undefined' &&
  (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1');

// Automatically uses same-origin when hosted on DigitalOcean App Platform (*.ondigitalocean.app)
const CLOUD_URL =
  import.meta.env.VITE_CLOUD_API_URL ||
  (isLocalhost ? 'http://localhost:4000' : window.location.origin);

const HAS_LOCAL_EDGE = Boolean(import.meta.env.VITE_EDGE_NODE_URL) || isLocalhost;
const EDGE_URL =
  import.meta.env.VITE_EDGE_NODE_URL ||
  (isLocalhost ? 'http://localhost:4100' : CLOUD_URL);
const EDGE_WS_URL = EDGE_URL.replace(/^http/, 'ws') + '/ws/kds';

export default function App() {
  const [venues, setVenues] = useState<VenueConfig[]>([]);
  const [selectedVenueId, setSelectedVenueId] = useState<string>('0191a000-1111-7000-8000-000000000001');
  const [activeTab, setActiveTab] = useState<'POS' | 'KDS' | 'DRS' | 'ADMIN'>('POS');
  const [storageMode, setStorageMode] = useState<string>('POSTGRES');

  const [boot, setBoot] = useState<{
    venue: VenueConfig;
    catalog: CatalogItem[];
    comboComponents: ComboComponent[];
    taxRules: TaxRule[];
    drsRules: DrsRule[];
  } | null>(null);

  const [fulfilmentMode, setFulfilmentMode] = useState<FulfilmentMode>('TAKEAWAY');
  const [orderRoute, setOrderRoute] = useState<'EDGE_POS' | 'CLOUD_WEB'>(HAS_LOCAL_EDGE ? 'EDGE_POS' : 'CLOUD_WEB');
  const [basket, setBasket] = useState<BasketRequestItem[]>([]);
  const [pagerNumber, setPagerNumber] = useState('042');
  const [customerPhone, setCustomerPhone] = useState('+353871234567');
  const [lastReceipt, setLastReceipt] = useState<string>('');
  const [statusNotice, setStatusNotice] = useState<string>('');

  const [edgeStatus, setEdgeStatus] = useState<{ offlineSimulated: boolean; pendingSyncCount: number }>({
    offlineSimulated: false,
    pendingSyncCount: 0,
  });

  const [kdsTickets, setKdsTickets] = useState<Array<{ order: PricedOrder; sync_status?: string }>>([]);
  const [drsReport, setDrsReport] = useState<any>(null);

  const [newSku, setNewSku] = useState({
    sku: 'CAN_ZERO_330',
    name: 'Zero Cola 330ml Can',
    base_price_minor: 240,
    container_material: 'ALUMINIUM',
    container_volume_ml: 330,
    pack_unit_count: 1,
    drs_gtin: '05449000131805',
    is_drs_scheme_stock: true,
  });
  const [bagCount, setBagCount] = useState(40);
  const [bagTag, setBagTag] = useState('RE-TURN-BAG-IE-77410');

  function loadVenues() {
    fetch(CLOUD_URL + '/api/health')
      .then((r) => r.json())
      .then((h) => setStorageMode(h.storageMode ?? 'POSTGRES'))
      .catch(() => {});
    fetch(CLOUD_URL + '/api/venues').then((r) => r.json()).then(setVenues).catch(() => {});
  }

  function loadBootstrap() {
    const url = HAS_LOCAL_EDGE
      ? EDGE_URL + '/edge/bootstrap/' + selectedVenueId
      : CLOUD_URL + '/api/bootstrap/' + selectedVenueId;
    fetch(url).then((r) => r.json()).then(setBoot).catch(() => {});
  }

  useEffect(() => { loadVenues(); }, []);

  useEffect(() => {
    loadBootstrap();
    setBasket([]);
    setLastReceipt('');
    refreshKds();
    refreshDrsLedger();
  }, [selectedVenueId]);

  useEffect(() => {
    if (!HAS_LOCAL_EDGE) {
      const cloudPoll = setInterval(() => { refreshKds(); }, 3000);
      return () => clearInterval(cloudPoll);
    }
    const poll = setInterval(() => {
      fetch(EDGE_URL + '/edge/status').then((r) => r.json()).then(setEdgeStatus).catch(() => {});
    }, 1500);
    const ws = new WebSocket(EDGE_WS_URL);
    ws.onmessage = () => { refreshKds(); refreshDrsLedger(); };
    return () => { clearInterval(poll); ws.close(); };
  }, [selectedVenueId]);

  function refreshKds() {
    const url = HAS_LOCAL_EDGE
      ? EDGE_URL + '/edge/kds/' + selectedVenueId
      : CLOUD_URL + '/api/kds/' + selectedVenueId;
    fetch(url).then((r) => r.json()).then(setKdsTickets).catch(() => {});
  }

  function refreshDrsLedger() {
    fetch(CLOUD_URL + '/api/drs-ledger/' + selectedVenueId).then((r) => r.json()).then(setDrsReport).catch(() => {});
  }

  const livePreview = useMemo(() => {
    if (!boot || basket.length === 0) return null;
    return calculateOrderPricing({
      venue: boot.venue,
      catalog: boot.catalog,
      comboComponents: boot.comboComponents,
      taxRules: boot.taxRules,
      drsRules: boot.drsRules,
      channel: orderRoute === 'EDGE_POS' ? 'POS' : 'WEB_PICKUP',
      fulfilmentMode,
      pagerNumber: orderRoute === 'EDGE_POS' ? pagerNumber : null,
      customerPhoneE164: orderRoute === 'CLOUD_WEB' ? customerPhone : null,
      basket,
    });
  }, [boot, basket, fulfilmentMode, orderRoute, pagerNumber, customerPhone]);

  function addItem(itemId: string) {
    setBasket((prev) => {
      const existing = prev.find((i) => i.item_id === itemId);
      if (existing) return prev.map((i) => (i.item_id === itemId ? { ...i, quantity: i.quantity + 1 } : i));
      return [...prev, { item_id: itemId, quantity: 1 }];
    });
  }

  async function toggleOfflineSimulation() {
    if (!HAS_LOCAL_EDGE) {
      setStatusNotice('Viewing Cloud Deployment directly — install @dualtill/edge-node on a venue mini-PC to test local LAN WAN-cut simulation.');
      return;
    }
    const resp = await fetch(EDGE_URL + '/edge/simulate-offline', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ offline: !edgeStatus.offlineSimulated }),
    });
    const data = await resp.json();
    setEdgeStatus((s) => ({ ...s, offlineSimulated: data.offlineSimulated }));
  }

  async function submitOrder() {
    if (!boot || basket.length === 0) return;
    if (HAS_LOCAL_EDGE && orderRoute === 'EDGE_POS') {
      const resp = await fetch(EDGE_URL + '/edge/orders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ venueId: selectedVenueId, channel: 'POS', fulfilmentMode, pagerNumber, basket }),
      });
      const data = await resp.json();
      setLastReceipt(data.receiptText ?? '');
    } else {
      const resp = await fetch(CLOUD_URL + '/api/orders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ venueId: selectedVenueId, channel: orderRoute === 'EDGE_POS' ? 'POS' : 'WEB_PICKUP', fulfilmentMode, pagerNumber, customerPhoneE164: customerPhone, basket }),
      });
      const data = await resp.json();
      setLastReceipt(data.receiptText ?? ('Cloud Order #' + data.display_number + ' accepted!'));
    }
    setBasket([]);
    refreshKds();
    setTimeout(refreshDrsLedger, 800);
  }

  async function bumpKdsOrder(orderId: string) {
    const url = HAS_LOCAL_EDGE
      ? EDGE_URL + '/edge/kds/orders/' + orderId + '/ready'
      : CLOUD_URL + '/api/kds/orders/' + orderId + '/ready';
    await fetch(url, { method: 'POST' });
    refreshKds();
  }

  async function toggleWalkOutProtection() {
    if (!boot) return;
    await fetch(CLOUD_URL + '/api/venues/' + selectedVenueId, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ charge_drs_on_dine_in: !boot.venue.charge_drs_on_dine_in }),
    });
    loadVenues();
    loadBootstrap();
    setStatusNotice('Updated venue QSR Walk-Out Protection setting.');
  }

  async function handleAddCatalogSku(e: React.FormEvent) {
    e.preventDefault();
    await fetch(CLOUD_URL + '/api/catalog', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(newSku),
    });
    loadBootstrap();
    setStatusNotice('Saved SKU ' + newSku.sku + ' & refreshed catalog.');
  }

  async function handleLogSchemeBag(e: React.FormEvent) {
    e.preventDefault();
    if (!boot) return;
    const unitMinor = boot.venue.jurisdiction_code === 'IE' ? 15 : 20;
    await fetch(CLOUD_URL + '/api/drs-ledger/' + selectedVenueId + '/manual', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        entry_type: 'SCHEME_COLLECTION_RECLAIMED',
        container_material: 'PET',
        container_count: bagCount,
        unit_deposit_minor: unitMinor,
        currency_code: boot.venue.currency_code,
        external_reference: bagTag,
      }),
    });
    setTimeout(refreshDrsLedger, 500);
    setStatusNotice('Logged BOH scheme bag ' + bagTag + ' to GL 2150.');
  }

  async function handleTestPager() {
    if (HAS_LOCAL_EDGE) {
      await fetch(EDGE_URL + '/edge/pagers/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pagerNumber }),
      });
    }
    setStatusNotice('Triggered VIBRATE+FLASH test signal for Coaster Pager #' + pagerNumber + '.');
  }

  const cur = boot?.venue.currency_code ?? 'EUR';

  return (
    <div style={{ maxWidth: 1320, margin: '0 auto', padding: 20 }}>
      <header
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          gap: 12,
          justifyContent: 'space-between',
          alignItems: 'center',
          background: '#1e293b',
          padding: '14px 20px',
          borderRadius: 12,
          marginBottom: 20,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap' }}>
          <strong style={{ fontSize: 22, color: '#38bdf8' }}>DualTill</strong>
          <select
            value={selectedVenueId}
            onChange={(e) => setSelectedVenueId(e.target.value)}
            style={{ padding: '8px 12px', borderRadius: 8, background: '#0f172a', color: '#fff', border: '1px solid #334155' }}
          >
            {venues.map((v) => (
              <option key={v.venue_id} value={v.venue_id}>
                {v.name} ({v.currency_code})
              </option>
            ))}
          </select>
        </div>

        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
          {(['POS', 'KDS', 'DRS', 'ADMIN'] as const).map((tab) => (
            <button
              key={tab}
              onClick={() => {
                setActiveTab(tab);
                if (tab === 'DRS') refreshDrsLedger();
              }}
              style={{
                padding: '8px 16px',
                borderRadius: 8,
                border: 'none',
                cursor: 'pointer',
                fontWeight: 600,
                background: activeTab === tab ? '#0284c7' : '#334155',
                color: '#fff',
              }}
            >
              {tab === 'POS' && '1. POS & Online'}
              {tab === 'KDS' && '2. Live KDS (' + kdsTickets.length + ')'}
              {tab === 'DRS' && '3. DRS Sub-Ledger'}
              {tab === 'ADMIN' && '4. Back Office Admin'}
            </button>
          ))}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <span style={{ fontSize: 12, padding: '6px 10px', borderRadius: 6, background: storageMode === 'POSTGRES' ? '#064e3b' : '#78350f', color: '#fff', fontWeight: 600 }}>
            {storageMode === 'POSTGRES' ? 'PostgreSQL Live' : 'Demo Memory Mode'}
          </span>
          {HAS_LOCAL_EDGE && (
            <button
              onClick={toggleOfflineSimulation}
              style={{
                padding: '8px 12px',
                borderRadius: 8,
                border: 'none',
                cursor: 'pointer',
                fontWeight: 600,
                background: edgeStatus.offlineSimulated ? '#dc2626' : '#16a34a',
                color: '#fff',
              }}
            >
              {edgeStatus.offlineSimulated ? 'WAN OFFLINE (Restore)' : 'Edge Online (Queue: ' + edgeStatus.pendingSyncCount + ')'}
            </button>
          )}
        </div>
      </header>

      {statusNotice && (
        <div style={{ background: '#065f46', color: '#ecfdf5', padding: '10px 16px', borderRadius: 8, marginBottom: 16, display: 'flex', justifyContent: 'space-between' }}>
          <span>{statusNotice}</span>
          <button onClick={() => setStatusNotice('')} style={{ background: 'transparent', border: 'none', color: '#a7f3d0', cursor: 'pointer', fontWeight: 700 }}>Dismiss</button>
        </div>
      )}

      {activeTab === 'POS' && boot && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(360px, 1fr))', gap: 20 }}>
          <div style={{ background: '#1e293b', padding: 20, borderRadius: 12 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 16, gap: 10, flexWrap: 'wrap' }}>
              <div style={{ display: 'flex', gap: 8 }}>
                {(['EAT_IN', 'TAKEAWAY'] as FulfilmentMode[]).map((mode) => (
                  <button
                    key={mode}
                    onClick={() => setFulfilmentMode(mode)}
                    style={{
                      padding: '10px 18px',
                      borderRadius: 8,
                      border: 'none',
                      fontWeight: 700,
                      cursor: 'pointer',
                      background: fulfilmentMode === mode ? '#f59e0b' : '#334155',
                      color: fulfilmentMode === mode ? '#0f172a' : '#fff',
                    }}
                  >
                    {mode === 'EAT_IN' ? 'Eat-In (Table / Tray)' : 'Takeaway / Bagged'}
                  </button>
                ))}
              </div>

              <select
                value={orderRoute}
                onChange={(e) => setOrderRoute(e.target.value as 'EDGE_POS' | 'CLOUD_WEB')}
                style={{ padding: '8px 12px', borderRadius: 8, background: '#0f172a', color: '#38bdf8', border: '1px solid #334155' }}
              >
                <option value="EDGE_POS">Channel: Counter POS Register (Coaster Pager)</option>
                <option value="CLOUD_WEB">Channel: Online Click & Collect (SMS Alert)</option>
              </select>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(200px, 1fr))', gap: 12 }}>
              {boot.catalog.map((item) => (
                <button
                  key={item.item_id}
                  onClick={() => addItem(item.item_id)}
                  style={{
                    textAlign: 'left',
                    padding: 14,
                    borderRadius: 10,
                    border: item.item_type === 'COMBO_PARENT' ? '2px solid #38bdf8' : '1px solid #334155',
                    background: '#0f172a',
                    color: '#f8fafc',
                    cursor: 'pointer',
                  }}
                >
                  <div style={{ fontWeight: 700, marginBottom: 6 }}>{item.name}</div>
                  <div style={{ color: '#38bdf8', fontWeight: 700 }}>
                    {formatMinorCurrency(item.base_price_minor, cur)}
                  </div>
                  <div style={{ fontSize: 12, color: '#94a3b8', marginTop: 6 }}>
                    {item.item_type === 'COMBO_PARENT'
                      ? 'Meal Deal (Burger + Fries + 500ml PET)'
                      : item.is_drs_scheme_stock
                      ? 'DRS: ' + item.container_material + ' ' + item.container_volume_ml + 'ml'
                      : item.supply_category}
                  </div>
                </button>
              ))}
            </div>
          </div>

          <div style={{ background: '#1e293b', padding: 20, borderRadius: 12 }}>
            <h3 style={{ marginTop: 0 }}>Live Till Calculation ({boot.venue.jurisdiction_code})</h3>
            {orderRoute === 'EDGE_POS' ? (
              <div style={{ marginBottom: 12 }}>
                <label style={{ fontSize: 13, color: '#94a3b8' }}>SOLT / Retekess Coaster Pager # </label>
                <input
                  value={pagerNumber}
                  onChange={(e) => setPagerNumber(e.target.value)}
                  style={{ width: 80, padding: 6, borderRadius: 6, background: '#0f172a', color: '#fff', border: '1px solid #334155' }}
                />
              </div>
            ) : (
              <div style={{ marginBottom: 12 }}>
                <label style={{ fontSize: 13, color: '#94a3b8' }}>Customer SMS Mobile (E.164): </label>
                <input
                  value={customerPhone}
                  onChange={(e) => setCustomerPhone(e.target.value)}
                  style={{ width: 160, padding: 6, borderRadius: 6, background: '#0f172a', color: '#fff', border: '1px solid #334155' }}
                />
              </div>
            )}

            {!livePreview ? (
              <p style={{ color: '#94a3b8' }}>Tap items on the left to test combo VAT apportionment & DRS deposits.</p>
            ) : (
              <>
                <div style={{ borderTop: '1px solid #334155', paddingTop: 10 }}>
                  {livePreview.lines
                    .filter((l) => l.item_type !== 'COMBO_PARENT')
                    .map((line) => (
                      <div key={line.order_line_id} style={{ display: 'flex', justifyContent: 'space-between', fontSize: 14, marginBottom: 6 }}>
                        <span>
                          {line.quantity}x {line.name_snapshot}{' '}
                          <small style={{ color: '#94a3b8' }}>({(line.vat_rate * 100).toFixed(0)}% VAT)</small>
                        </span>
                        <span>{formatMinorCurrency(line.allocated_gross_minor, cur)}</span>
                      </div>
                    ))}
                </div>

                <div style={{ borderTop: '1px solid #334155', marginTop: 12, paddingTop: 12, fontSize: 14 }}>
                  {livePreview.discount_total_minor > 0 && (
                    <div style={{ display: 'flex', justifyContent: 'space-between', color: '#4ade80' }}>
                      <span>Apportioned Combo Savings:</span>
                      <span>-{formatMinorCurrency(livePreview.discount_total_minor, cur)}</span>
                    </div>
                  )}
                  {livePreview.vat_breakdown.map((vb) => (
                    <div key={vb.vat_rate} style={{ display: 'flex', justifyContent: 'space-between', color: '#94a3b8' }}>
                      <span>Included VAT @ {(vb.vat_rate * 100).toFixed(1)}%:</span>
                      <span>{formatMinorCurrency(vb.vat_minor, cur)}</span>
                    </div>
                  ))}
                  <div style={{ display: 'flex', justifyContent: 'space-between', color: '#fbbf24', fontWeight: 600, marginTop: 6 }}>
                    <span>DRS Container Deposit (0% VAT):</span>
                    <span>{formatMinorCurrency(livePreview.drs_deposit_total_minor, cur)}</span>
                  </div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 20, fontWeight: 800, marginTop: 10 }}>
                    <span>Total Payable:</span>
                    <span>{formatMinorCurrency(livePreview.payable_total_minor, cur)}</span>
                  </div>
                </div>

                <div style={{ display: 'flex', gap: 10, marginTop: 16 }}>
                  <button
                    onClick={submitOrder}
                    style={{ flex: 1, padding: 12, borderRadius: 8, border: 'none', background: '#0284c7', color: '#fff', fontWeight: 700, cursor: 'pointer' }}
                  >
                    Pay & Fire to Kitchen
                  </button>
                  <button
                    onClick={() => setBasket([])}
                    style={{ padding: 12, borderRadius: 8, border: 'none', background: '#475569', color: '#fff', cursor: 'pointer' }}
                  >
                    Clear
                  </button>
                </div>
              </>
            )}

            {lastReceipt && (
              <pre style={{ marginTop: 16, padding: 12, background: '#020617', color: '#a7f3d0', fontSize: 12, borderRadius: 8, overflowX: 'auto' }}>
                {lastReceipt}
              </pre>
            )}
          </div>
        </div>
      )}

      {activeTab === 'KDS' && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(300px, 1fr))', gap: 16 }}>
          {kdsTickets.length === 0 && (
            <div style={{ background: '#1e293b', padding: 24, borderRadius: 12 }}>
              No active kitchen tickets. Ring up an order on Tab 1!
            </div>
          )}
          {kdsTickets.map(({ order, sync_status }) => (
            <div key={order.order_id} style={{ background: '#1e293b', borderRadius: 12, padding: 16, borderTop: '5px solid #f59e0b' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 10 }}>
                <strong style={{ fontSize: 20 }}>#{order.display_number}</strong>
                <span style={{ background: '#334155', padding: '4px 8px', borderRadius: 6, fontSize: 12 }}>
                  {order.fulfilment_mode} | {sync_status === 'PENDING' ? 'LOCAL OFFLINE' : 'CLOUD SYNCED'}
                </span>
              </div>
              {(order.lines ?? [])
                .filter((l: any) => l.kds_station_code !== null)
                .map((line: any) => (
                  <div key={line.order_line_id} style={{ padding: '8px 0', borderBottom: '1px solid #334155' }}>
                    <div style={{ fontWeight: 700 }}>
                      {line.quantity}x {line.name_snapshot} <small style={{ color: '#38bdf8' }}>[{line.kds_station_code}]</small>
                    </div>
                    {line.container_handling && line.container_handling !== 'NONE' && (
                      <div
                        style={{
                          marginTop: 4,
                          display: 'inline-block',
                          padding: '2px 8px',
                          borderRadius: 4,
                          fontSize: 11,
                          fontWeight: 700,
                          background: line.container_handling === 'BAG_SEALED_TAKEAWAY' ? '#065f46' : '#7c2d12',
                        }}
                      >
                        {line.container_handling === 'BAG_SEALED_TAKEAWAY'
                          ? 'SEALED — BAG FOR TAKEAWAY (DRS PAID)'
                          : 'TRAY / GLASS — RETAIN EMPTY BOH (NO DRS)'}
                      </div>
                    )}
                  </div>
                ))}
              <button
                onClick={() => bumpKdsOrder(order.order_id)}
                style={{ marginTop: 14, width: '100%', padding: 10, borderRadius: 8, border: 'none', background: '#16a34a', color: '#fff', fontWeight: 700, cursor: 'pointer' }}
              >
                Bump Ready {order.pager_number ? '(Buzz Pager #' + order.pager_number + ')' : '(Send SMS)'}
              </button>
            </div>
          ))}
        </div>
      )}

      {activeTab === 'DRS' && drsReport && (
        <div style={{ background: '#1e293b', padding: 20, borderRadius: 12 }}>
          <h3 style={{ marginTop: 0 }}>DRS Balance-Sheet Clearing & Back-of-House Reclaim Monitor</h3>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 14, marginBottom: 20 }}>
            <div style={{ background: '#0f172a', padding: 16, borderRadius: 10 }}>
              <div style={{ fontSize: 13, color: '#94a3b8' }}>Customer Deposits Collected (GL 2150)</div>
              <div style={{ fontSize: 24, fontWeight: 800, color: '#38bdf8' }}>
                {formatMinorCurrency(drsReport.summary.collected_clearing_minor, cur)}
              </div>
              <small style={{ color: '#94a3b8' }}>{drsReport.summary.takeaway_containers_sold} takeaway containers</small>
            </div>
            <div style={{ background: '#0f172a', padding: 16, borderRadius: 10 }}>
              <div style={{ fontSize: 13, color: '#94a3b8' }}>Eat-In Containers Retained BOH</div>
              <div style={{ fontSize: 24, fontWeight: 800, color: '#fbbf24' }}>
                {drsReport.summary.dine_in_containers_retained} units
              </div>
              <small style={{ color: '#94a3b8' }}>
                Expected BOH reclaim: {formatMinorCurrency(drsReport.summary.expected_boh_reclaim_minor, cur)}
              </small>
            </div>
            <div style={{ background: '#0f172a', padding: 16, borderRadius: 10 }}>
              <div style={{ fontSize: 13, color: '#94a3b8' }}>BOH Scheme Bags Reclaimed</div>
              <div style={{ fontSize: 24, fontWeight: 800, color: '#4ade80' }}>
                {formatMinorCurrency(drsReport.summary.bag_reclaimed_minor ?? 0, cur)}
              </div>
              <small style={{ color: '#94a3b8' }}>{drsReport.summary.bag_reclaimed_containers ?? 0} containers credited</small>
            </div>
          </div>

          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 14 }}>
            <thead>
              <tr style={{ textAlign: 'left', borderBottom: '1px solid #334155', color: '#94a3b8' }}>
                <th style={{ padding: 8 }}>Timestamp</th>
                <th style={{ padding: 8 }}>Ledger Type</th>
                <th style={{ padding: 8 }}>Material</th>
                <th style={{ padding: 8 }}>Qty</th>
                <th style={{ padding: 8 }}>Clearing Amount</th>
                <th style={{ padding: 8 }}>Xero / Sage Sync</th>
              </tr>
            </thead>
            <tbody>
              {drsReport.entries.map((row: any) => (
                <tr key={row.ledger_entry_id} style={{ borderBottom: '1px solid #0f172a' }}>
                  <td style={{ padding: 8 }}>{new Date(row.recorded_at).toLocaleTimeString()}</td>
                  <td style={{ padding: 8 }}>{row.entry_type}</td>
                  <td style={{ padding: 8 }}>{row.container_material}</td>
                  <td style={{ padding: 8 }}>{row.container_count}</td>
                  <td style={{ padding: 8 }}>{formatMinorCurrency(row.net_clearing_minor, row.currency_code)}</td>
                  <td style={{ padding: 8, color: row.erp_synced_at ? '#4ade80' : '#fbbf24' }}>
                    {row.erp_synced_at ? 'Synced' : 'Pending'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {activeTab === 'ADMIN' && boot && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(340px, 1fr))', gap: 20 }}>
          <div style={{ background: '#1e293b', padding: 20, borderRadius: 12 }}>
            <h3 style={{ marginTop: 0 }}>Venue DRS & Hardware Controls</h3>
            <p style={{ fontSize: 13, color: '#94a3b8' }}>
              Eat-In Walk-Out Protection: <strong>{boot.venue.charge_drs_on_dine_in ? 'ENABLED (Charges DRS on Eat-In)' : 'OFF (Eat-In Exempt)'}</strong>
            </p>
            <button
              onClick={toggleWalkOutProtection}
              style={{ padding: '10px 16px', borderRadius: 8, border: 'none', background: '#f59e0b', color: '#0f172a', fontWeight: 700, cursor: 'pointer', marginRight: 10 }}
            >
              Toggle Eat-In Walk-Out Guard
            </button>
            <button
              onClick={handleTestPager}
              style={{ padding: '10px 16px', borderRadius: 8, border: 'none', background: '#0284c7', color: '#fff', fontWeight: 700, cursor: 'pointer', marginTop: 8 }}
            >
              Test Buzz Pager #{pagerNumber}
            </button>

            <form onSubmit={handleLogSchemeBag} style={{ marginTop: 24, borderTop: '1px solid #334155', paddingTop: 16 }}>
              <h4>Log BOH Re-turn / EfC Bag Collection</h4>
              <div style={{ display: 'flex', gap: 8, marginBottom: 10 }}>
                <input
                  value={bagTag}
                  onChange={(e) => setBagTag(e.target.value)}
                  placeholder="Bag Tag ID"
                  style={{ flex: 1, padding: 8, borderRadius: 6, background: '#0f172a', color: '#fff', border: '1px solid #334155' }}
                />
                <input
                  type="number"
                  value={bagCount}
                  onChange={(e) => setBagCount(Number(e.target.value))}
                  style={{ width: 90, padding: 8, borderRadius: 6, background: '#0f172a', color: '#fff', border: '1px solid #334155' }}
                />
              </div>
              <button type="submit" style={{ padding: '10px 16px', borderRadius: 8, border: 'none', background: '#16a34a', color: '#fff', fontWeight: 700, cursor: 'pointer' }}>
                Record Bag Credit to GL 2150
              </button>
            </form>
          </div>

          <form onSubmit={handleAddCatalogSku} style={{ background: '#1e293b', padding: 20, borderRadius: 12 }}>
            <h3 style={{ marginTop: 0 }}>Add / Update DRS Container SKU</h3>
            <div style={{ display: 'grid', gap: 10 }}>
              <input
                required
                value={newSku.sku}
                onChange={(e) => setNewSku({ ...newSku, sku: e.target.value })}
                placeholder="SKU Code"
                style={{ padding: 8, borderRadius: 6, background: '#0f172a', color: '#fff', border: '1px solid #334155' }}
              />
              <input
                required
                value={newSku.name}
                onChange={(e) => setNewSku({ ...newSku, name: e.target.value })}
                placeholder="Display Name"
                style={{ padding: 8, borderRadius: 6, background: '#0f172a', color: '#fff', border: '1px solid #334155' }}
              />
              <div style={{ display: 'flex', gap: 8 }}>
                <input
                  type="number"
                  required
                  value={newSku.base_price_minor}
                  onChange={(e) => setNewSku({ ...newSku, base_price_minor: Number(e.target.value) })}
                  placeholder="Price (cents/pence)"
                  style={{ flex: 1, padding: 8, borderRadius: 6, background: '#0f172a', color: '#fff', border: '1px solid #334155' }}
                />
                <select
                  value={newSku.container_material}
                  onChange={(e) => setNewSku({ ...newSku, container_material: e.target.value })}
                  style={{ flex: 1, padding: 8, borderRadius: 6, background: '#0f172a', color: '#fff', border: '1px solid #334155' }}
                >
                  <option value="PET">PET Plastic</option>
                  <option value="ALUMINIUM">ALUMINIUM Can</option>
                  <option value="STEEL">STEEL Can</option>
                  <option value="GLASS">GLASS Bottle</option>
                  <option value="NONE">NONE (Exempt)</option>
                </select>
              </div>
              <div style={{ display: 'flex', gap: 8 }}>
                <input
                  type="number"
                  value={newSku.container_volume_ml}
                  onChange={(e) => setNewSku({ ...newSku, container_volume_ml: Number(e.target.value) })}
                  placeholder="Volume (ml)"
                  style={{ flex: 1, padding: 8, borderRadius: 6, background: '#0f172a', color: '#fff', border: '1px solid #334155' }}
                />
                <input
                  value={newSku.drs_gtin}
                  onChange={(e) => setNewSku({ ...newSku, drs_gtin: e.target.value })}
                  placeholder="14-digit GTIN"
                  style={{ flex: 1, padding: 8, borderRadius: 6, background: '#0f172a', color: '#fff', border: '1px solid #334155' }}
                />
              </div>
              <button type="submit" style={{ padding: '10px 16px', borderRadius: 8, border: 'none', background: '#0284c7', color: '#fff', fontWeight: 700, cursor: 'pointer' }}>
                Save SKU & Refresh Catalog
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
