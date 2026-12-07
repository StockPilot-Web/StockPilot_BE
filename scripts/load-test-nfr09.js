/**
 * NFR01 / NFR09 Local Concurrency Benchmark (10 & 20 concurrent users).
 * Usage: node scripts/load-test-nfr09.js [concurrency=20]
 */
require('dotenv').config();
const http = require('http');
const jwt = require('jsonwebtoken');
const { PrismaClient } = require('@prisma/client');
const { createApp } = require('../dist/app');

function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

async function runBurst(base, headers, endpoints, concurrency) {
  const times = [];
  let errors = 0;
  await Promise.all(
    Array.from({ length: concurrency }, async (_, i) => {
      const ep = endpoints[i % endpoints.length];
      const t0 = performance.now();
      const res = await fetch(`${base}${ep}`, { headers });
      await res.text();
      const dt = performance.now() - t0;
      if (!res.ok) errors++;
      times.push(dt);
    })
  );
  return {
    concurrency,
    p50: Math.round(percentile(times, 50)),
    p95: Math.round(percentile(times, 95)),
    max: Math.round(Math.max(...times)),
    errors,
  };
}

async function main() {
  const concurrency = Number(process.argv[2] || 20);
  const prisma = new PrismaClient();
  const owner = await prisma.user.findFirst({
    where: { role: 'SHOP_OWNER', isActive: true },
    select: { id: true, email: true, role: true, storeId: true },
  });
  if (!owner) throw new Error('No active SHOP_OWNER found');

  const [products, orders] = await Promise.all([
    prisma.product.count({ where: { storeId: owner.storeId } }),
    prisma.order.count({ where: { storeId: owner.storeId } }),
  ]);

  const token = jwt.sign(
    { userId: owner.id, email: owner.email, role: owner.role, storeId: owner.storeId },
    process.env.JWT_SECRET,
    { expiresIn: '10m' }
  );

  const app = createApp();
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { Authorization: `Bearer ${token}` };

  // Warm-up
  await fetch(`${base}/api/v1/products?page=1&limit=20`, { headers });
  await fetch(`${base}/api/v1/analytics/dashboard?timeRange=30d`, { headers });

  console.log(`Dataset: storeId=${owner.storeId}, products=${products}, orders=${orders}, concurrency=${concurrency}`);

  // 1. Mixed retail workload (20 concurrent users: POS/catalog/orders/alerts/dashboard)
  const mixedEndpoints = [
    '/api/v1/products?page=1&limit=20',
    '/api/v1/products?page=1&limit=20',
    '/api/v1/orders?page=1&limit=20',
    '/api/v1/orders?page=1&limit=20',
    '/api/v1/alerts?page=1&limit=20',
    '/api/v1/inventory/balances?page=1&limit=20',
    '/api/v1/analytics/dashboard?timeRange=today',
    '/api/v1/analytics/dashboard?timeRange=7d',
    '/api/v1/analytics/dashboard?timeRange=30d',
    '/api/v1/analytics/dashboard?timeRange=last_month',
  ];
  const mixed = await runBurst(base, headers, mixedEndpoints, concurrency);
  console.log(`MIXED_RETAIL | c=${mixed.concurrency} | p50=${mixed.p50}ms | p95=${mixed.p95}ms | max=${mixed.max}ms | errors=${mixed.errors}`);

  // 2. Catalog endpoint burst
  const catalog = await runBurst(base, headers, ['/api/v1/products?page=1&limit=20'], concurrency);
  console.log(`CATALOG      | c=${catalog.concurrency} | p50=${catalog.p50}ms | p95=${catalog.p95}ms | max=${catalog.max}ms | errors=${catalog.errors}`);

  // 3. Orders list burst
  const ordersRes = await runBurst(base, headers, ['/api/v1/orders?page=1&limit=20'], concurrency);
  console.log(`ORDERS       | c=${ordersRes.concurrency} | p50=${ordersRes.p50}ms | p95=${ordersRes.p95}ms | max=${ordersRes.max}ms | errors=${ordersRes.errors}`);

  // 4. Alerts list burst
  const alerts = await runBurst(base, headers, ['/api/v1/alerts?page=1&limit=20'], concurrency);
  console.log(`ALERTS       | c=${alerts.concurrency} | p50=${alerts.p50}ms | p95=${alerts.p95}ms | max=${alerts.max}ms | errors=${alerts.errors}`);

  server.close();
  await prisma.$disconnect();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
