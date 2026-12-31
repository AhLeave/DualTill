export type FulfilmentMode = 'EAT_IN' | 'TAKEAWAY' | 'PICKUP' | 'DELIVERY' | 'DRIVE_THRU';
export type OrderChannel = 'POS' | 'KIOSK' | 'QR_TABLE' | 'WEB_PICKUP' | 'WEB_DELIVERY' | 'MARKETPLACE';
export type ContainerHandling = 'NONE' | 'TRAY_OR_DECANT_KEEP_EMPTY' | 'BAG_SEALED_TAKEAWAY';

export interface VenueConfig {
  venue_id: string;
  tenant_id?: string;
  name: string;
  jurisdiction_code: string;
  currency_code: 'EUR' | 'GBP';
  drs_takeback_exempt: boolean;
  charge_drs_on_dine_in: boolean;
  drs_return_map_qr_url: string | null;
  sms_sender_id: string | null;
}

export interface CatalogItem {
  item_id: string;
  sku: string;
  name: string;
  item_type: 'STANDARD' | 'COMBO_PARENT' | 'MODIFIER';
  supply_category: string;
  base_price_minor: number;
  kds_station_code: string | null;
  container_material: 'NONE' | 'PET' | 'ALUMINIUM' | 'STEEL' | 'GLASS';
  container_volume_ml: number | null;
  pack_unit_count: number;
  drs_gtin: string | null;
  is_drs_scheme_stock: boolean;
}

export interface ComboComponent {
  combo_item_id: string;
  child_item_id: string;
  quantity: number;
}

export interface DrsRule {
  jurisdiction_code: string;
  container_material: string;
  min_volume_ml: number;
  max_volume_ml: number;
  deposit_amount_minor: number;
}

export interface TaxRule {
  jurisdiction_code: string;
  supply_category: string;
  fulfilment_mode: FulfilmentMode;
  vat_rate: number;
}

export interface BasketRequestItem {
  item_id: string;
  quantity: number;
  kitchen_notes?: string;
}

export interface PricedOrderLine {
  order_line_id: string;
  parent_line_id: string | null;
  item_id: string;
  sku_snapshot: string;
  name_snapshot: string;
  item_type: 'STANDARD' | 'COMBO_PARENT' | 'MODIFIER';
  kds_station_code: string | null;
  quantity: number;
  allocated_gross_minor: number;
  vat_rate: number;
  vat_amount_minor: number;
  drs_unit_deposit_minor: number;
  drs_line_deposit_minor: number;
  scheme_wholesale_deposit_minor: number;
  container_material: string;
  pack_unit_count: number;
  container_handling: ContainerHandling;
  kitchen_notes: string | null;
}

export interface DrsLedgerDraft {
  ledger_entry_id: string;
  order_line_id: string;
  entry_type: 'CUSTOMER_DEPOSIT_COLLECTED' | 'DINE_IN_CONTAINER_RETAINED';
  container_material: string;
  container_count: number;
  unit_deposit_minor: number;
  net_clearing_minor: number;
}

export interface PricedOrder {
  order_id: string;
  venue_id: string;
  edge_node_id: string | null;
  idempotency_key: string;
  display_number: string;
  channel: OrderChannel;
  fulfilment_mode: FulfilmentMode;
  pager_number: string | null;
  customer_phone_e164: string | null;
  currency_code: 'EUR' | 'GBP';
  items_gross_minor: number;
  discount_total_minor: number;
  vat_total_minor: number;
  drs_deposit_total_minor: number;
  payable_total_minor: number;
  vat_breakdown: Array<{ vat_rate: number; gross_minor: number; vat_minor: number }>;
  lines: PricedOrderLine[];
  drs_ledger_drafts: DrsLedgerDraft[];
  placed_at: string;
}

export function uuidv7(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  const ts = BigInt(Date.now());
  bytes[0] = Number((ts >> 40n) & 0xffn);
  bytes[1] = Number((ts >> 32n) & 0xffn);
  bytes[2] = Number((ts >> 24n) & 0xffn);
  bytes[3] = Number((ts >> 16n) & 0xffn);
  bytes[4] = Number((ts >> 8n) & 0xffn);
  bytes[5] = Number(ts & 0xffn);
  bytes[6] = (bytes[6] & 0x0f) | 0x70;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-' + hex.slice(12, 16) + '-' + hex.slice(16, 20) + '-' + hex.slice(20);
}

function apportionBundleMinor(targetGrossMinor: number, weights: number[]): number[] {
  const totalWeight = weights.reduce((acc, w) => acc + w, 0);
  if (totalWeight === 0) return weights.map(() => 0);
  const raw = weights.map((w) => (targetGrossMinor * w) / totalWeight);
  const floored = raw.map((val) => Math.floor(val));
  let remainder = targetGrossMinor - floored.reduce((acc, val) => acc + val, 0);
  const indicesByFraction = raw
    .map((val, idx) => ({ idx, frac: val - Math.floor(val) }))
    .sort((a, b) => b.frac - a.frac);
  for (let i = 0; i < remainder; i++) {
    floored[indicesByFraction[i].idx] += 1;
  }
  return floored;
}

export function calculateOrderPricing(params: {
  orderId?: string;
  idempotencyKey?: string;
  displayNumber?: string;
  edgeNodeId?: string | null;
  venue: VenueConfig;
  catalog: CatalogItem[];
  comboComponents: ComboComponent[];
  taxRules: TaxRule[];
  drsRules: DrsRule[];
  channel: OrderChannel;
  fulfilmentMode: FulfilmentMode;
  pagerNumber?: string | null;
  customerPhoneE164?: string | null;
  basket: BasketRequestItem[];
}): PricedOrder {
  const { venue, catalog, comboComponents, taxRules, drsRules, channel, fulfilmentMode, basket } = params;
  const orderId = params.orderId ?? uuidv7();
  const catalogById = new Map(catalog.map((c) => [c.item_id, c]));

  const resolveVatRate = (supplyCategory: string): number => {
    const match =
      taxRules.find(
        (r) =>
          r.jurisdiction_code === venue.jurisdiction_code &&
          r.supply_category === supplyCategory &&
          r.fulfilment_mode === fulfilmentMode
      ) ??
      taxRules.find(
        (r) =>
          r.jurisdiction_code === venue.jurisdiction_code &&
          r.supply_category === supplyCategory &&
          r.fulfilment_mode === 'TAKEAWAY'
      );
    return match ? Number(match.vat_rate) : 0.2;
  };

  const resolveSchemeDeposit = (item: CatalogItem): { matchedRule: boolean; unitDepositMinor: number } => {
    if (!item.is_drs_scheme_stock || item.container_material === 'NONE' || !item.container_volume_ml) {
      return { matchedRule: false, unitDepositMinor: 0 };
    }
    const rule = drsRules.find(
      (r) =>
        r.jurisdiction_code === venue.jurisdiction_code &&
        r.container_material === item.container_material &&
        item.container_volume_ml! >= r.min_volume_ml &&
        item.container_volume_ml! <= r.max_volume_ml
    );
    if (!rule) return { matchedRule: false, unitDepositMinor: 0 };
    return { matchedRule: true, unitDepositMinor: rule.deposit_amount_minor * item.pack_unit_count };
  };

  const chargeCustomerDrs = fulfilmentMode !== 'EAT_IN' || venue.charge_drs_on_dine_in;
  const lines: PricedOrderLine[] = [];
  const drsLedgerDrafts: DrsLedgerDraft[] = [];
  let discountTotalMinor = 0;

  const buildChildOrStandardLine = (
    item: CatalogItem,
    qty: number,
    allocatedGrossMinor: number,
    parentLineId: string | null,
    notes: string | null
  ): PricedOrderLine => {
    const vatRate = resolveVatRate(item.supply_category);
    const vatAmountMinor = Math.round(allocatedGrossMinor - allocatedGrossMinor / (1 + vatRate));
    const scheme = resolveSchemeDeposit(item);
    const drsUnitDepositMinor = scheme.matchedRule && chargeCustomerDrs ? scheme.unitDepositMinor : 0;
    const drsLineDepositMinor = drsUnitDepositMinor * qty;

    let containerHandling: ContainerHandling = 'NONE';
    if (scheme.matchedRule) {
      containerHandling =
        fulfilmentMode === 'EAT_IN' && !venue.charge_drs_on_dine_in
          ? 'TRAY_OR_DECANT_KEEP_EMPTY'
          : 'BAG_SEALED_TAKEAWAY';
    }

    const lineId = uuidv7();
    const totalContainers = qty * item.pack_unit_count;

    if (scheme.matchedRule) {
      if (chargeCustomerDrs) {
        drsLedgerDrafts.push({
          ledger_entry_id: uuidv7(),
          order_line_id: lineId,
          entry_type: 'CUSTOMER_DEPOSIT_COLLECTED',
          container_material: item.container_material,
          container_count: totalContainers,
          unit_deposit_minor: drsUnitDepositMinor,
          net_clearing_minor: drsLineDepositMinor,
        });
      } else if (fulfilmentMode === 'EAT_IN') {
        drsLedgerDrafts.push({
          ledger_entry_id: uuidv7(),
          order_line_id: lineId,
          entry_type: 'DINE_IN_CONTAINER_RETAINED',
          container_material: item.container_material,
          container_count: totalContainers,
          unit_deposit_minor: scheme.unitDepositMinor,
          net_clearing_minor: 0,
        });
      }
    }

    return {
      order_line_id: lineId,
      parent_line_id: parentLineId,
      item_id: item.item_id,
      sku_snapshot: item.sku,
      name_snapshot: item.name,
      item_type: item.item_type,
      kds_station_code: item.kds_station_code,
      quantity: qty,
      allocated_gross_minor: allocatedGrossMinor,
      vat_rate: vatRate,
      vat_amount_minor: vatAmountMinor,
      drs_unit_deposit_minor: drsUnitDepositMinor,
      drs_line_deposit_minor: drsLineDepositMinor,
      scheme_wholesale_deposit_minor: scheme.unitDepositMinor * qty,
      container_material: item.container_material,
      pack_unit_count: item.pack_unit_count,
      container_handling: containerHandling,
      kitchen_notes: notes,
    };
  };

  for (const req of basket) {
    const item = catalogById.get(req.item_id);
    if (!item || req.quantity <= 0) continue;

    if (item.item_type === 'COMBO_PARENT') {
      const parentLineId = uuidv7();
      const targetComboGross = item.base_price_minor * req.quantity;
      const children = comboComponents
        .filter((cc) => cc.combo_item_id === item.item_id)
        .map((cc) => ({
          item: catalogById.get(cc.child_item_id)!,
          qty: cc.quantity * req.quantity,
        }))
        .filter((c) => Boolean(c.item));

      const standaloneWeights = children.map((c) => c.item.base_price_minor * c.qty);
      const standaloneSum = standaloneWeights.reduce((a, b) => a + b, 0);
      if (standaloneSum > targetComboGross) {
        discountTotalMinor += standaloneSum - targetComboGross;
      }

      const allocations = apportionBundleMinor(targetComboGross, standaloneWeights);

      lines.push({
        order_line_id: parentLineId,
        parent_line_id: null,
        item_id: item.item_id,
        sku_snapshot: item.sku,
        name_snapshot: item.name,
        item_type: 'COMBO_PARENT',
        kds_station_code: null,
        quantity: req.quantity,
        allocated_gross_minor: 0,
        vat_rate: 0,
        vat_amount_minor: 0,
        drs_unit_deposit_minor: 0,
        drs_line_deposit_minor: 0,
        scheme_wholesale_deposit_minor: 0,
        container_material: 'NONE',
        pack_unit_count: 1,
        container_handling: 'NONE',
        kitchen_notes: req.kitchen_notes ?? null,
      });

      children.forEach((child, idx) => {
        lines.push(
          buildChildOrStandardLine(child.item, child.qty, allocations[idx], parentLineId, req.kitchen_notes ?? null)
        );
      });
    } else {
      lines.push(
        buildChildOrStandardLine(item, req.quantity, item.base_price_minor * req.quantity, null, req.kitchen_notes ?? null)
      );
    }
  }

  const itemsGrossMinor = lines.reduce((sum, l) => sum + l.allocated_gross_minor, 0);
  const vatTotalMinor = lines.reduce((sum, l) => sum + l.vat_amount_minor, 0);
  const drsDepositTotalMinor = lines.reduce((sum, l) => sum + l.drs_line_deposit_minor, 0);

  const vatMap = new Map<number, { gross_minor: number; vat_minor: number }>();
  for (const l of lines) {
    if (l.allocated_gross_minor === 0 && l.item_type === 'COMBO_PARENT') continue;
    const prev = vatMap.get(l.vat_rate) ?? { gross_minor: 0, vat_minor: 0 };
    vatMap.set(l.vat_rate, {
      gross_minor: prev.gross_minor + l.allocated_gross_minor,
      vat_minor: prev.vat_minor + l.vat_amount_minor,
    });
  }

  return {
    order_id: orderId,
    venue_id: venue.venue_id,
    edge_node_id: params.edgeNodeId ?? null,
    idempotency_key: params.idempotencyKey ?? 'idem-' + orderId,
    display_number: params.displayNumber ?? String(Math.floor(100 + Math.random() * 900)),
    channel,
    fulfilment_mode: fulfilmentMode,
    pager_number: params.pagerNumber || null,
    customer_phone_e164: params.customerPhoneE164 || null,
    currency_code: venue.currency_code,
    items_gross_minor: itemsGrossMinor,
    discount_total_minor: discountTotalMinor,
    vat_total_minor: vatTotalMinor,
    drs_deposit_total_minor: drsDepositTotalMinor,
    payable_total_minor: itemsGrossMinor + drsDepositTotalMinor,
    vat_breakdown: Array.from(vatMap.entries()).map(([vat_rate, vals]) => ({ vat_rate, ...vals })),
    lines,
    drs_ledger_drafts: drsLedgerDrafts,
    placed_at: new Date().toISOString(),
  };
}

export function formatMinorCurrency(minor: number, currency: 'EUR' | 'GBP'): string {
  const symbol = currency === 'EUR' ? '€' : '£';
  const sign = minor < 0 ? '-' : '';
  return sign + symbol + (Math.abs(minor) / 100).toFixed(2);
}

export function renderEscPosReceiptText(order: PricedOrder, venue: VenueConfig, modeLabel = "CLOUD"): string {
  const cur = order.currency_code;
  const divider = '------------------------------------------';
  const itemLines = order.lines
    .filter((l) => l.item_type === 'COMBO_PARENT' || l.parent_line_id === null)
    .map((l) => {
      if (l.item_type === 'COMBO_PARENT') {
        const children = order.lines.filter((c) => c.parent_line_id === l.order_line_id);
        const comboSum = children.reduce((s, c) => s + c.allocated_gross_minor, 0);
        const childText = children.map((c) => '   + ' + c.quantity + 'x ' + c.name_snapshot).join('\n');
        return l.quantity + 'x ' + l.name_snapshot.padEnd(26) + ' ' + formatMinorCurrency(comboSum, cur) + '\n' + childText;
      }
      return l.quantity + 'x ' + l.name_snapshot.padEnd(26) + ' ' + formatMinorCurrency(l.allocated_gross_minor, cur);
    })
    .join('\n');

  const vatText = order.vat_breakdown
    .map((v) => 'VAT ' + (v.vat_rate * 100).toFixed(1) + '% (on ' + formatMinorCurrency(v.gross_minor, cur) + '): ' + formatMinorCurrency(v.vat_minor, cur))
    .join('\n');

  const drsText =
    order.drs_deposit_total_minor > 0
      ? 'DRS Container Deposit (0% VAT):  ' + formatMinorCurrency(order.drs_deposit_total_minor, cur)
      : 'DRS Container Deposit:           ' + formatMinorCurrency(0, cur) + ' (Eat-In)';

  const footerQr =
    venue.drs_takeback_exempt && venue.drs_return_map_qr_url
      ? '\n[Take-Back Exempt Venue - Return Empty Containers]\n[ESC/POS QR]: ' + venue.drs_return_map_qr_url
      : '';

  return [
    '=== ' + venue.name + ' ===',
    'Order #' + order.display_number + ' | Mode: ' + order.fulfilment_mode + ' | ' + modeLabel,
    divider,
    itemLines,
    divider,
    'Items Subtotal (incl. VAT):      ' + formatMinorCurrency(order.items_gross_minor, cur),
    order.discount_total_minor > 0 ? 'Combo Bundle Savings:           -' + formatMinorCurrency(order.discount_total_minor, cur) : null,
    drsText,
    'TOTAL PAID:                      ' + formatMinorCurrency(order.payable_total_minor, cur),
    divider,
    vatText,
    footerQr,
  ].filter(Boolean).join('\n');
}
