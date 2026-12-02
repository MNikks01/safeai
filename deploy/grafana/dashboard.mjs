// Generates deploy/grafana/dashboards/wallet-api.json. Run: npm run dashboard
import fs from 'node:fs';

const ds = { type: 'prometheus', uid: 'prometheus' };
let id = 0;
let y = 0;
const panels = [];

function row(title) {
  panels.push({
    id: ++id,
    type: 'row',
    title,
    collapsed: false,
    gridPos: { x: 0, y, w: 24, h: 1 },
    panels: [],
  });
  y += 1;
}

/** Lays panels out left to right in a row of the given height. */
function line(h, specs) {
  let x = 0;
  for (const { title, type = 'timeseries', unit, targets, w, thresholds } of specs) {
    const defaults = { ...(unit && { unit }) };
    if (thresholds) defaults.thresholds = { mode: 'absolute', steps: thresholds };
    panels.push({
      id: ++id,
      title,
      type,
      datasource: ds,
      gridPos: { x, y, w, h },
      fieldConfig: { defaults, overrides: [] },
      options:
        type === 'stat'
          ? {
              colorMode: thresholds ? 'background' : 'value',
              reduceOptions: { calcs: ['lastNotNull'] },
            }
          : {},
      targets: targets.map(([expr, legendFormat], i) => ({
        refId: String.fromCharCode(65 + i),
        datasource: ds,
        expr,
        legendFormat,
      })),
    });
    x += w;
  }
  y += h;
}

const API = 'job="wallet-api"';
const red = [
  { color: 'green', value: null },
  { color: 'red', value: 1 },
];

row('Overview');
line(4, [
  {
    title: 'Ledger drift (must be 0)',
    type: 'stat',
    w: 4,
    targets: [['max(wallet_ledger_drift_paise)', '']],
    thresholds: red,
  },
  { title: 'Replicas up', type: 'stat', w: 4, targets: [[`sum(up{${API}})`, '']] },
  {
    title: 'Requests / s',
    type: 'stat',
    w: 4,
    unit: 'reqps',
    targets: [['sum(rate(http_request_duration_seconds_count[1m]))', '']],
  },
  {
    title: '5xx error rate',
    type: 'stat',
    w: 4,
    unit: 'percentunit',
    targets: [
      [
        'sum(rate(http_request_duration_seconds_count{status=~"5.."}[5m])) / clamp_min(sum(rate(http_request_duration_seconds_count[5m])), 1e-9)',
        '',
      ],
    ],
  },
  { title: 'Active requests', type: 'stat', w: 4, targets: [['sum(http_requests_in_flight)', '']] },
  { title: 'Accounts', type: 'stat', w: 4, targets: [['max(wallet_accounts)', '']] },
]);

row('API');
line(8, [
  {
    title: 'Request count by endpoint (req/s)',
    w: 12,
    unit: 'reqps',
    targets: [
      [
        'sum by (method, route) (rate(http_request_duration_seconds_count[1m]))',
        '{{method}} {{route}}',
      ],
    ],
  },
  {
    title: 'Error rate by status class',
    w: 12,
    unit: 'percentunit',
    targets: [
      [
        'sum(rate(http_request_duration_seconds_count{status=~"5.."}[1m])) / clamp_min(sum(rate(http_request_duration_seconds_count[1m])), 1e-9)',
        '5xx',
      ],
      [
        'sum(rate(http_request_duration_seconds_count{status=~"4.."}[1m])) / clamp_min(sum(rate(http_request_duration_seconds_count[1m])), 1e-9)',
        '4xx',
      ],
    ],
  },
]);
line(8, [
  {
    title: 'Latency P50 / P95 / P99 (all routes)',
    w: 8,
    unit: 's',
    targets: [0.5, 0.95, 0.99].map((q) => [
      `histogram_quantile(${q}, sum by (le) (rate(http_request_duration_seconds_bucket[1m])))`,
      `p${q * 100}`,
    ]),
  },
  {
    title: 'P99 latency by endpoint',
    w: 8,
    unit: 's',
    targets: [
      [
        'histogram_quantile(0.99, sum by (le, route) (rate(http_request_duration_seconds_bucket{route!="unmatched"}[1m])))',
        '{{route}}',
      ],
    ],
  },
  {
    title: 'Active requests by replica',
    w: 8,
    targets: [['http_requests_in_flight', '{{instance}}']],
  },
]);

row('Node.js');
line(8, [
  {
    title: 'Event loop utilization (1 = saturated)',
    w: 8,
    unit: 'percentunit',
    targets: [[`nodejs_eventloop_utilization{${API}}`, '{{instance}}']],
  },
  {
    title: 'Event loop lag p99',
    w: 8,
    unit: 's',
    targets: [[`nodejs_eventloop_lag_p99_seconds{${API}}`, '{{instance}}']],
  },
  {
    title: 'CPU (% of 0.5 core limit)',
    w: 8,
    unit: 'percentunit',
    targets: [[`rate(process_cpu_seconds_total{${API}}[1m]) / 0.5`, '{{instance}}']],
  },
]);
line(8, [
  {
    title: 'Heap used and RSS',
    w: 12,
    unit: 'bytes',
    targets: [
      [`process_resident_memory_bytes{${API}}`, 'rss {{instance}}'],
      [`nodejs_heap_size_used_bytes{${API}}`, 'heap {{instance}}'],
    ],
  },
  {
    title: 'GC duration (s per s) by kind',
    w: 12,
    unit: 's',
    targets: [[`sum by (kind) (rate(nodejs_gc_duration_seconds_sum{${API}}[1m]))`, '{{kind}}']],
  },
]);

row('Database (PostgreSQL: one connection pool per replica)');
line(8, [
  {
    title: 'Pool acquire wait P50 / P95 / P99',
    w: 8,
    unit: 's',
    targets: [0.5, 0.95, 0.99].map((q) => [
      `histogram_quantile(${q}, sum by (le) (rate(wallet_db_pool_acquire_seconds_bucket[1m])))`,
      `p${q * 100}`,
    ]),
  },
  {
    title: 'Transaction duration P95 by operation',
    w: 8,
    unit: 's',
    targets: [
      [
        'histogram_quantile(0.95, sum by (le, operation) (rate(wallet_db_transaction_duration_seconds_bucket[1m])))',
        '{{operation}}',
      ],
    ],
  },
  {
    title: 'Commits / rollbacks per s',
    w: 8,
    unit: 'ops',
    targets: [['sum by (outcome) (rate(wallet_db_transactions_total[1m]))', '{{outcome}}']],
  },
]);
line(8, [
  {
    title: 'BUSY per s (pool exhausted / lock or statement timeout)',
    w: 8,
    unit: 'ops',
    targets: [['sum by (operation) (rate(wallet_db_busy_total[1m]))', '{{operation}}']],
  },
  {
    title: 'Pool connections (all replicas)',
    w: 8,
    unit: 'short',
    targets: [['sum by (state) (wallet_db_pool_connections)', '{{state}}']],
  },
  {
    title: 'Database size',
    w: 8,
    unit: 'bytes',
    targets: [['max(wallet_db_size_bytes)', 'wallet']],
  },
]);

row('Wallet');
line(8, [
  {
    title: 'Transfers by outcome per s',
    w: 8,
    unit: 'ops',
    targets: [['sum by (outcome) (rate(wallet_transfers_total[1m]))', '{{outcome}}']],
  },
  {
    title: 'Insufficient funds rejections per s',
    w: 8,
    unit: 'ops',
    targets: [
      ['sum(rate(wallet_transfers_total{outcome="insufficient_funds"}[1m]))', 'insufficient funds'],
    ],
  },
  {
    title: 'Idempotency replays per s',
    w: 8,
    unit: 'ops',
    targets: [['sum by (operation) (rate(wallet_idempotent_replays_total[1m]))', '{{operation}}']],
  },
]);
line(8, [
  {
    title: 'Reconciliation: total balance vs deposits − withdrawals (₹)',
    w: 12,
    targets: [
      ['max(wallet_total_balance_paise) / 100', 'SUM(balances)'],
      [
        '(max(wallet_total_deposits_paise) - max(wallet_total_withdrawals_paise)) / 100',
        'SUM(deposits) − SUM(withdrawals)',
      ],
    ],
  },
  {
    title: 'Money moved (₹ / min)',
    w: 12,
    targets: [
      ['sum(rate(wallet_transferred_paise_total[1m])) * 60 / 100', 'transferred'],
      ['sum(rate(wallet_deposited_paise_total[1m])) * 60 / 100', 'deposited'],
      ['sum(rate(wallet_withdrawn_paise_total[1m])) * 60 / 100', 'withdrawn'],
    ],
  },
]);

row('Load balancer and scaling');
line(8, [
  {
    title: 'nginx connections',
    w: 8,
    targets: [
      ['nginx_connections_active', 'active'],
      ['nginx_connections_waiting', 'idle keep-alive'],
    ],
  },
  {
    title: 'nginx requests per s',
    w: 8,
    unit: 'reqps',
    targets: [['rate(nginx_http_requests_total[1m])', 'requests']],
  },
  {
    title: 'Requests per s by replica (balance)',
    w: 8,
    unit: 'reqps',
    targets: [
      ['sum by (instance) (rate(http_request_duration_seconds_count[1m]))', '{{instance}}'],
    ],
  },
]);

const dashboard = {
  uid: 'wallet-api',
  title: 'Wallet API',
  schemaVersion: 39,
  version: 2,
  refresh: '5s',
  time: { from: 'now-15m', to: 'now' },
  panels,
};
fs.writeFileSync(
  new URL('./dashboards/wallet-api.json', import.meta.url),
  JSON.stringify(dashboard, null, 2) + '\n',
);
console.log(`wrote ${panels.length} panels`);
