-- ============================================================================
-- DualTill PostgreSQL 17 Schema & Multi-Jurisdiction Seed Data (IE & UK)
-- ============================================================================

CREATE TABLE IF NOT EXISTS venues (
    venue_id                UUID PRIMARY KEY,
    tenant_id               UUID NOT NULL,
    name                    TEXT NOT NULL,
    jurisdiction_code       VARCHAR(16) NOT NULL,
    currency_code           CHAR(3) NOT NULL CHECK (currency_code IN ('EUR', 'GBP')),
    drs_takeback_exempt     BOOLEAN NOT NULL DEFAULT TRUE,
    charge_drs_on_dine_in   BOOLEAN NOT NULL DEFAULT FALSE,
    drs_return_map_qr_url   TEXT,
    sms_sender_id           VARCHAR(11),
    created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS drs_jurisdiction_rules (
    drs_rule_id             UUID PRIMARY KEY,
    jurisdiction_code       VARCHAR(16) NOT NULL,
    container_material      VARCHAR(16) NOT NULL
                            CHECK (container_material IN ('PET', 'ALUMINIUM', 'STEEL', 'GLASS')),
    min_volume_ml           INTEGER NOT NULL,
    max_volume_ml           INTEGER NOT NULL,
    deposit_amount_minor    INTEGER NOT NULL CHECK (deposit_amount_minor >= 0),
    effective_from          TIMESTAMPTZ NOT NULL,
    effective_to            TIMESTAMPTZ,
    CHECK (max_volume_ml >= min_volume_ml)
);

CREATE INDEX IF NOT EXISTS idx_drs_rules_lookup
    ON drs_jurisdiction_rules (jurisdiction_code, container_material, effective_from);

CREATE TABLE IF NOT EXISTS tax_rules (
    tax_rule_id             UUID PRIMARY KEY,
    jurisdiction_code       VARCHAR(16) NOT NULL,
    supply_category         VARCHAR(32) NOT NULL,
    fulfilment_mode         VARCHAR(16) NOT NULL
                            CHECK (fulfilment_mode IN ('EAT_IN', 'TAKEAWAY', 'PICKUP', 'DELIVERY', 'DRIVE_THRU')),
    vat_rate                NUMERIC(6, 4) NOT NULL CHECK (vat_rate >= 0),
    effective_from          TIMESTAMPTZ NOT NULL,
    effective_to            TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_tax_rules_lookup
    ON tax_rules (jurisdiction_code, supply_category, fulfilment_mode, effective_from);

CREATE TABLE IF NOT EXISTS catalog_items (
    item_id                 UUID PRIMARY KEY,
    tenant_id               UUID NOT NULL,
    sku                     VARCHAR(64) NOT NULL,
    name                    TEXT NOT NULL,
    item_type               VARCHAR(16) NOT NULL
                            CHECK (item_type IN ('STANDARD', 'COMBO_PARENT', 'MODIFIER')),
    supply_category         VARCHAR(32) NOT NULL,
    base_price_minor        INTEGER NOT NULL CHECK (base_price_minor >= 0),
    kds_station_code        VARCHAR(32),
    container_material      VARCHAR(16) NOT NULL DEFAULT 'NONE'
                            CHECK (container_material IN ('NONE', 'PET', 'ALUMINIUM', 'STEEL', 'GLASS')),
    container_volume_ml     INTEGER,
    pack_unit_count         INTEGER NOT NULL DEFAULT 1 CHECK (pack_unit_count >= 1),
    drs_gtin                VARCHAR(14),
    is_drs_scheme_stock     BOOLEAN NOT NULL DEFAULT FALSE,
    UNIQUE (tenant_id, sku)
);

CREATE TABLE IF NOT EXISTS combo_components (
    combo_item_id           UUID NOT NULL REFERENCES catalog_items(item_id) ON DELETE CASCADE,
    child_item_id           UUID NOT NULL REFERENCES catalog_items(item_id) ON DELETE CASCADE,
    quantity                INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY (combo_item_id, child_item_id)
);

CREATE TABLE IF NOT EXISTS orders (
    order_id                UUID PRIMARY KEY,
    venue_id                UUID NOT NULL REFERENCES venues(venue_id),
    edge_node_id            VARCHAR(64),
    idempotency_key         VARCHAR(128) NOT NULL UNIQUE,
    display_number          VARCHAR(16) NOT NULL,
    channel                 VARCHAR(24) NOT NULL
                            CHECK (channel IN ('POS', 'KIOSK', 'QR_TABLE', 'WEB_PICKUP', 'WEB_DELIVERY', 'MARKETPLACE')),
    fulfilment_mode         VARCHAR(16) NOT NULL
                            CHECK (fulfilment_mode IN ('EAT_IN', 'TAKEAWAY', 'PICKUP', 'DELIVERY', 'DRIVE_THRU')),
    status                  VARCHAR(24) NOT NULL
                            CHECK (status IN ('PENDING_PAYMENT', 'PAID', 'IN_PREP', 'READY', 'COMPLETED', 'VOIDED')),
    table_number            VARCHAR(16),
    pager_number            VARCHAR(16),
    customer_phone_e164     VARCHAR(20),
    currency_code           CHAR(3) NOT NULL,
    items_gross_minor       INTEGER NOT NULL CHECK (items_gross_minor >= 0),
    discount_total_minor    INTEGER NOT NULL DEFAULT 0 CHECK (discount_total_minor >= 0),
    vat_total_minor         INTEGER NOT NULL CHECK (vat_total_minor >= 0),
    drs_deposit_total_minor INTEGER NOT NULL DEFAULT 0 CHECK (drs_deposit_total_minor >= 0),
    payable_total_minor     INTEGER NOT NULL CHECK (payable_total_minor >= 0),
    placed_at               TIMESTAMPTZ NOT NULL,
    paid_at                 TIMESTAMPTZ,
    synced_at               TIMESTAMPTZ,
    CHECK (payable_total_minor = items_gross_minor + drs_deposit_total_minor)
);

CREATE INDEX IF NOT EXISTS idx_orders_venue_placed ON orders (venue_id, placed_at DESC);

CREATE TABLE IF NOT EXISTS order_lines (
    order_line_id           UUID PRIMARY KEY,
    order_id                UUID NOT NULL REFERENCES orders(order_id) ON DELETE CASCADE,
    parent_line_id          UUID REFERENCES order_lines(order_line_id) ON DELETE CASCADE,
    item_id                 UUID NOT NULL REFERENCES catalog_items(item_id),
    sku_snapshot            VARCHAR(64) NOT NULL,
    name_snapshot           TEXT NOT NULL,
    quantity                INTEGER NOT NULL CHECK (quantity > 0),
    allocated_gross_minor   INTEGER NOT NULL CHECK (allocated_gross_minor >= 0),
    vat_rate                NUMERIC(6, 4) NOT NULL,
    vat_amount_minor        INTEGER NOT NULL CHECK (vat_amount_minor >= 0),
    drs_unit_deposit_minor  INTEGER NOT NULL DEFAULT 0 CHECK (drs_unit_deposit_minor >= 0),
    drs_line_deposit_minor  INTEGER NOT NULL DEFAULT 0 CHECK (drs_line_deposit_minor >= 0),
    kitchen_notes           TEXT
);

CREATE INDEX IF NOT EXISTS idx_order_lines_order ON order_lines (order_id);

CREATE TABLE IF NOT EXISTS kds_tickets (
    ticket_id               UUID PRIMARY KEY,
    order_id                UUID NOT NULL REFERENCES orders(order_id) ON DELETE CASCADE,
    venue_id                UUID NOT NULL REFERENCES venues(venue_id),
    station_code            VARCHAR(32) NOT NULL,
    status                  VARCHAR(16) NOT NULL
                            CHECK (status IN ('NEW', 'PREPARING', 'READY', 'BUMPED', 'RECALLED')),
    target_prep_seconds     INTEGER NOT NULL DEFAULT 300,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    ready_at                TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_kds_active_station
    ON kds_tickets (venue_id, station_code, status)
    WHERE status IN ('NEW', 'PREPARING', 'READY');

CREATE TABLE IF NOT EXISTS kds_ticket_items (
    ticket_item_id          UUID PRIMARY KEY,
    ticket_id               UUID NOT NULL REFERENCES kds_tickets(ticket_id) ON DELETE CASCADE,
    order_line_id           UUID NOT NULL REFERENCES order_lines(order_line_id),
    display_name            TEXT NOT NULL,
    quantity                INTEGER NOT NULL,
    container_handling      VARCHAR(32) NOT NULL DEFAULT 'NONE'
                            CHECK (container_handling IN ('NONE', 'TRAY_OR_DECANT_KEEP_EMPTY', 'BAG_SEALED_TAKEAWAY'))
);

CREATE TABLE IF NOT EXISTS drs_ledger_entries (
    ledger_entry_id         UUID PRIMARY KEY,
    venue_id                UUID NOT NULL REFERENCES venues(venue_id),
    order_id                UUID REFERENCES orders(order_id),
    order_line_id           UUID REFERENCES order_lines(order_line_id),
    entry_type              VARCHAR(40) NOT NULL,
    container_material      VARCHAR(16) NOT NULL,
    container_count         INTEGER NOT NULL,
    unit_deposit_minor      INTEGER NOT NULL,
    net_clearing_minor      INTEGER NOT NULL,
    currency_code           CHAR(3) NOT NULL,
    external_reference      VARCHAR(128),
    recorded_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    erp_synced_at           TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_drs_ledger_reconcile ON drs_ledger_entries (venue_id, entry_type, recorded_at);

CREATE TABLE IF NOT EXISTS outbox_events (
    event_id                UUID PRIMARY KEY,
    aggregate_type          VARCHAR(32) NOT NULL,
    aggregate_id            UUID NOT NULL,
    routing_key             VARCHAR(128) NOT NULL,
    payload                 JSONB NOT NULL,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    published_at            TIMESTAMPTZ,
    retry_count             INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_outbox_unpublished ON outbox_events (created_at) WHERE published_at IS NULL;

-- SEED VENUES: DUBLIN (IE), LONDON (GB-ENG), CARDIFF (GB-WLS)
INSERT INTO venues (venue_id, tenant_id, name, jurisdiction_code, currency_code, drs_takeback_exempt, charge_drs_on_dine_in, drs_return_map_qr_url, sms_sender_id) VALUES
('0191a000-1111-7000-8000-000000000001', '0191a000-0000-7000-8000-000000000000', 'DualTill Burger Co. — Dublin (IE)', 'IE', 'EUR', TRUE, FALSE, 'https://re-turn.ie/#WhereToReturn', 'DUALTILL'),
('0191a000-2222-7000-8000-000000000002', '0191a000-0000-7000-8000-000000000000', 'DualTill Burger Co. — London (UK)', 'GB-ENG', 'GBP', TRUE, FALSE, 'https://exchangeforchange.co.uk/return-points', 'DUALTILL'),
('0191a000-3333-7000-8000-000000000003', '0191a000-0000-7000-8000-000000000000', 'DualTill Burger Co. — Cardiff (Wales)', 'GB-WLS', 'GBP', TRUE, FALSE, 'https://exchangeforchange.co.uk/return-points', 'DUALTILL')
ON CONFLICT (venue_id) DO NOTHING;

INSERT INTO drs_jurisdiction_rules (drs_rule_id, jurisdiction_code, container_material, min_volume_ml, max_volume_ml, deposit_amount_minor, effective_from) VALUES
('0191b000-0001-7000-8000-000000000001', 'IE', 'PET',       150, 500,  15, '2024-02-01T00:00:00Z'),
('0191b000-0002-7000-8000-000000000002', 'IE', 'ALUMINIUM', 150, 500,  15, '2024-02-01T00:00:00Z'),
('0191b000-0003-7000-8000-000000000003', 'IE', 'STEEL',     150, 500,  15, '2024-02-01T00:00:00Z'),
('0191b000-0004-7000-8000-000000000004', 'IE', 'PET',       501, 3000, 25, '2024-02-01T00:00:00Z'),
('0191b000-0005-7000-8000-000000000005', 'IE', 'ALUMINIUM', 501, 3000, 25, '2024-02-01T00:00:00Z'),
('0191b000-0006-7000-8000-000000000006', 'GB-ENG', 'PET',       150, 3000, 20, '2026-01-01T00:00:00Z'),
('0191b000-0007-7000-8000-000000000007', 'GB-ENG', 'ALUMINIUM', 150, 3000, 20, '2026-01-01T00:00:00Z'),
('0191b000-0008-7000-8000-000000000008', 'GB-WLS', 'PET',       150, 3000, 20, '2026-01-01T00:00:00Z'),
('0191b000-0009-7000-8000-000000000009', 'GB-WLS', 'ALUMINIUM', 150, 3000, 20, '2026-01-01T00:00:00Z'),
('0191b000-0010-7000-8000-000000000010', 'GB-WLS', 'GLASS',     150, 3000,  0, '2026-01-01T00:00:00Z')
ON CONFLICT (drs_rule_id) DO NOTHING;

INSERT INTO tax_rules (tax_rule_id, jurisdiction_code, supply_category, fulfilment_mode, vat_rate, effective_from) VALUES
('0191c000-0001-7000-8000-000000000001', 'IE', 'HOT_FOOD',            'EAT_IN',     0.0900, '2026-07-01T00:00:00Z'),
('0191c000-0002-7000-8000-000000000002', 'IE', 'HOT_FOOD',            'TAKEAWAY',   0.0900, '2026-07-01T00:00:00Z'),
('0191c000-0003-7000-8000-000000000003', 'IE', 'HOT_FOOD',            'PICKUP',     0.0900, '2026-07-01T00:00:00Z'),
('0191c000-0004-7000-8000-000000000004', 'IE', 'COLD_FOOD',           'EAT_IN',     0.0900, '2026-07-01T00:00:00Z'),
('0191c000-0005-7000-8000-000000000005', 'IE', 'COLD_FOOD',           'TAKEAWAY',   0.0000, '2026-07-01T00:00:00Z'),
('0191c000-0006-7000-8000-000000000006', 'IE', 'COLD_FOOD',           'PICKUP',     0.0000, '2026-07-01T00:00:00Z'),
('0191c000-0007-7000-8000-000000000007', 'IE', 'PACKAGED_SOFT_DRINK', 'EAT_IN',     0.2300, '2026-07-01T00:00:00Z'),
('0191c000-0008-7000-8000-000000000008', 'IE', 'PACKAGED_SOFT_DRINK', 'TAKEAWAY',   0.2300, '2026-07-01T00:00:00Z'),
('0191c000-0009-7000-8000-000000000009', 'IE', 'PACKAGED_SOFT_DRINK', 'PICKUP',     0.2300, '2026-07-01T00:00:00Z'),
('0191c000-0010-7000-8000-000000000010', 'GB-ENG', 'HOT_FOOD',            'EAT_IN',   0.2000, '2024-01-01T00:00:00Z'),
('0191c000-0011-7000-8000-000000000011', 'GB-ENG', 'HOT_FOOD',            'TAKEAWAY', 0.2000, '2024-01-01T00:00:00Z'),
('0191c000-0012-7000-8000-000000000012', 'GB-ENG', 'HOT_FOOD',            'PICKUP',   0.2000, '2024-01-01T00:00:00Z'),
('0191c000-0013-7000-8000-000000000013', 'GB-ENG', 'COLD_FOOD',           'EAT_IN',   0.2000, '2024-01-01T00:00:00Z'),
('0191c000-0014-7000-8000-000000000014', 'GB-ENG', 'COLD_FOOD',           'TAKEAWAY', 0.0000, '2024-01-01T00:00:00Z'),
('0191c000-0015-7000-8000-000000000015', 'GB-ENG', 'COLD_FOOD',           'PICKUP',   0.0000, '2024-01-01T00:00:00Z'),
('0191c000-0016-7000-8000-000000000016', 'GB-ENG', 'PACKAGED_SOFT_DRINK', 'EAT_IN',   0.2000, '2024-01-01T00:00:00Z'),
('0191c000-0017-7000-8000-000000000017', 'GB-ENG', 'PACKAGED_SOFT_DRINK', 'TAKEAWAY', 0.2000, '2024-01-01T00:00:00Z'),
('0191c000-0018-7000-8000-000000000018', 'GB-ENG', 'PACKAGED_SOFT_DRINK', 'PICKUP',   0.2000, '2024-01-01T00:00:00Z'),
('0191c000-0019-7000-8000-000000000019', 'GB-WLS', 'HOT_FOOD',            'EAT_IN',   0.2000, '2024-01-01T00:00:00Z'),
('0191c000-0020-7000-8000-000000000020', 'GB-WLS', 'HOT_FOOD',            'TAKEAWAY', 0.2000, '2024-01-01T00:00:00Z'),
('0191c000-0021-7000-8000-000000000021', 'GB-WLS', 'COLD_FOOD',           'EAT_IN',   0.2000, '2024-01-01T00:00:00Z'),
('0191c000-0022-7000-8000-000000000022', 'GB-WLS', 'COLD_FOOD',           'TAKEAWAY', 0.0000, '2024-01-01T00:00:00Z'),
('0191c000-0023-7000-8000-000000000023', 'GB-WLS', 'PACKAGED_SOFT_DRINK', 'EAT_IN',   0.2000, '2024-01-01T00:00:00Z'),
('0191c000-0024-7000-8000-000000000024', 'GB-WLS', 'PACKAGED_SOFT_DRINK', 'TAKEAWAY', 0.2000, '2024-01-01T00:00:00Z')
ON CONFLICT (tax_rule_id) DO NOTHING;

INSERT INTO catalog_items (item_id, tenant_id, sku, name, item_type, supply_category, base_price_minor, kds_station_code, container_material, container_volume_ml, pack_unit_count, drs_gtin, is_drs_scheme_stock) VALUES
('0191d000-0001-7000-8000-000000000001', '0191a000-0000-7000-8000-000000000000', 'COMBO_SMASH_MEAL', 'Smash Burger Meal Deal',       'COMBO_PARENT', 'HOT_FOOD',            1000, NULL,              'NONE',      NULL, 1, NULL,             FALSE),
('0191d000-0002-7000-8000-000000000002', '0191a000-0000-7000-8000-000000000000', 'BURGER_SMASH_SGL', 'Single Smash Burger',          'STANDARD',     'HOT_FOOD',             700, 'GRILL',           'NONE',      NULL, 1, NULL,             FALSE),
('0191d000-0003-7000-8000-000000000003', '0191a000-0000-7000-8000-000000000000', 'FRIES_REG',        'Skin-On Fries',                'STANDARD',     'HOT_FOOD',             300, 'FRY',             'NONE',      NULL, 1, NULL,             FALSE),
('0191d000-0004-7000-8000-000000000004', '0191a000-0000-7000-8000-000000000000', 'WRAP_COLD_CAESAR', 'Cold Chicken Caesar Wrap',     'STANDARD',     'COLD_FOOD',            580, 'PREP',            'NONE',      NULL, 1, NULL,             FALSE),
('0191d000-0005-7000-8000-000000000005', '0191a000-0000-7000-8000-000000000000', 'COLA_PET_500',     'Cola 500ml PET Bottle',        'STANDARD',     'PACKAGED_SOFT_DRINK',  250, 'DRINKS_EXPEDITE', 'PET',        500, 1, '05449000000996', TRUE),
('0191d000-0006-7000-8000-000000000006', '0191a000-0000-7000-8000-000000000000', 'WATER_PET_750',    'Sparkling Water 750ml PET',    'STANDARD',     'PACKAGED_SOFT_DRINK',  280, 'DRINKS_EXPEDITE', 'PET',        750, 1, '05391512345678', TRUE),
('0191d000-0007-7000-8000-000000000007', '0191a000-0000-7000-8000-000000000000', 'GINGER_GLASS_330', 'Craft Ginger Beer 330ml Glass','STANDARD',     'PACKAGED_SOFT_DRINK',  320, 'DRINKS_EXPEDITE', 'GLASS',      330, 1, '05060123456789', TRUE),
('0191d000-0008-7000-8000-000000000008', '0191a000-0000-7000-8000-000000000000', 'FOUNTAIN_COLA',    'Post-Mix Fountain Cola (Cup)', 'STANDARD',     'PACKAGED_SOFT_DRINK',  220, 'DRINKS_EXPEDITE', 'NONE',      NULL, 1, NULL,             FALSE)
ON CONFLICT (item_id) DO NOTHING;

INSERT INTO combo_components (combo_item_id, child_item_id, quantity) VALUES
('0191d000-0001-7000-8000-000000000001', '0191d000-0002-7000-8000-000000000002', 1),
('0191d000-0001-7000-8000-000000000001', '0191d000-0003-7000-8000-000000000003', 1),
('0191d000-0001-7000-8000-000000000001', '0191d000-0005-7000-8000-000000000005', 1)
ON CONFLICT (combo_item_id, child_item_id) DO NOTHING;
