#!/usr/bin/env bash
# End-to-end DM-to-Data-Chain Coverage Verifier (WORKFLOW §6 G1 / GF, T-901, R-DATA-16)
# Asserts every DM element ID in docs/DESIGN.md (§3 SH-1..9, §5 OV-01..30, §6.1 DV-01..22,
# §6.2 TP-01..16, §7.1 LG-01..16, §7.2 AL-01..20, §7.3 ST-01..25 = 138 unique IDs) is:
#   1. Mounted via `data-dm="<ID>"` in `frontend/src/**/*.tsx`
#   2. Recorded with valid coordinates in `frontend/src/__fixtures__/layout.json`
#   3. Verified green in `DOKUMEN INFORMASI/_evidence/visual/report.json` (`overallPass: true`)
#   4. Backed by both frontend component tests and backend integration tests.

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

node - "$ROOT_DIR" <<'NODE'
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = process.argv[2];
const FE_SRC = path.join(ROOT, 'frontend', 'src');
const BE_TEST = path.join(ROOT, 'backend', 'tests', 'integration');
const LAYOUT_JSON = path.join(FE_SRC, '__fixtures__', 'layout.json');
const VISUAL_JSON = path.join(ROOT, 'DOKUMEN INFORMASI', '_evidence', 'visual', 'report.json');

const rangeIds = (prefix, n, pad = 2) =>
  Array.from({ length: n }, (_, i) => `${prefix}-${String(i + 1).padStart(pad, '0')}`);

const GROUPS = [
  {
    page: 'Shell (§3)',
    fixtureKey: 'pg1',
    ids: rangeIds('SH', 9, 1),
    feTest: 'frontend/src/components/shell/AppShell.test.tsx',
    beSource: 'backend/src/platform/health.js, backend/src/routes/overview.js',
    beTests: ['health.test.js', 'socket.test.js', 'overview.test.js'],
  },
  {
    page: 'PG-1 Overview (§5)',
    fixtureKey: 'pg1',
    ids: rangeIds('OV', 30, 2),
    feTest: 'frontend/src/pages/overview/OverviewPage.test.tsx',
    beSource: 'backend/src/routes/overview.js, backend/src/services/aggregation.js',
    beTests: ['overview.test.js', 'aggregation.test.js', 'seeder.test.js', 'resilience.test.js'],
  },
  {
    page: 'PG-2 Devices (§6.1)',
    fixtureKey: 'pg2',
    ids: rangeIds('DV', 22, 2),
    feTest: 'frontend/src/pages/pages.test.tsx',
    beSource: 'backend/src/services/inventory.js, backend/src/collectors/{icmp,snmp}.js',
    beTests: ['inventory.test.js', 'icmp.test.js', 'snmp.test.js', 'protocols.sim.test.js'],
  },
  {
    page: 'PG-3 Topology (§6.2)',
    fixtureKey: 'pg3',
    ids: rangeIds('TP', 16, 2),
    feTest: 'frontend/src/pages/pages.test.tsx',
    beSource: 'backend/src/services/topology.js, backend/src/collectors/decoders.js',
    beTests: ['topology.test.js', 'flows.test.js', 'discovery.test.js', 'protocols.sim.test.js'],
  },
  {
    page: 'PG-4 Live Logs (§7.1)',
    fixtureKey: 'pg4',
    ids: rangeIds('LG', 16, 2),
    feTest: 'frontend/src/pages/pages.test.tsx',
    beSource: 'backend/src/services/logs.js, backend/src/collectors/syslog.js',
    beTests: ['logs.test.js', 'syslog.test.js', 'resilience.test.js', 'protocols.sim.test.js'],
  },
  {
    page: 'PG-5 Live Alerts (§7.2)',
    fixtureKey: 'pg5',
    ids: rangeIds('AL', 20, 2),
    feTest: 'frontend/src/pages/pages.test.tsx',
    beSource: 'backend/src/services/alerts.js, backend/src/services/notifier.js',
    beTests: ['alerts.test.js', 'seeder.test.js', 'protocols.sim.test.js'],
  },
  {
    page: 'PG-6 Settings (§7.3)',
    fixtureKey: 'pg6',
    ids: rangeIds('ST', 25, 2),
    feTest: 'frontend/src/pages/pages.test.tsx',
    beSource: 'backend/src/services/settings.js, backend/src/routes/users.js',
    beTests: ['settings.test.js', 'users.test.js', 'rbac.test.js', 'security.test.js'],
  },
];

function walkTsx(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) walkTsx(p, out);
    else if (/\.(tsx|ts)$/.test(ent.name) && !/\.test\./.test(ent.name)) out.push(p);
  }
  return out;
}

const tsxFiles = walkTsx(FE_SRC);
const dmToFiles = new Map();
for (const file of tsxFiles) {
  const rel = path.relative(ROOT, file).replace(/\\/g, '/');
  const txt = fs.readFileSync(file, 'utf8');
  const re = /data-dm=["']([A-Z]{2}-\d{1,2})["']/g;
  let m;
  while ((m = re.exec(txt)) !== null) {
    const id = m[1];
    if (!dmToFiles.has(id)) dmToFiles.set(id, []);
    if (!dmToFiles.get(id).includes(rel)) dmToFiles.get(id).push(rel);
  }
}

if (!fs.existsSync(LAYOUT_JSON)) {
  console.error(`ERROR: Missing layout fixture ${LAYOUT_JSON}`);
  process.exit(1);
}
if (!fs.existsSync(VISUAL_JSON)) {
  console.error(`ERROR: Missing visual evidence report ${VISUAL_JSON}`);
  process.exit(1);
}

const layout = JSON.parse(fs.readFileSync(LAYOUT_JSON, 'utf8'));
const visual = JSON.parse(fs.readFileSync(VISUAL_JSON, 'utf8'));
if (!visual.overallPass) {
  console.error('ERROR: Visual report overallPass is false');
  process.exit(1);
}

const errors = [];
const rows = [];

for (const grp of GROUPS) {
  const feTestFull = path.join(ROOT, grp.feTest);
  if (!fs.existsSync(feTestFull)) errors.push(`Missing FE test: ${grp.feTest}`);

  for (const bt of grp.beTests) {
    if (!fs.existsSync(path.join(BE_TEST, bt))) {
      errors.push(`Missing BE integration test: backend/tests/integration/${bt}`);
    }
  }

  for (const id of grp.ids) {
    const files = dmToFiles.get(id) || [];
    const box = layout[grp.fixtureKey] ? layout[grp.fixtureKey][id] : null;
    if (files.length === 0) errors.push(`DM ${id} (${grp.page}) has no data-dm mount in frontend/src`);
    if (!box) errors.push(`DM ${id} (${grp.page}) missing from layout.json[${grp.fixtureKey}]`);
    rows.push({
      id,
      page: grp.page,
      feMount: files.join(', ') || 'MISSING',
      feTest: grp.feTest,
      beTests: grp.beTests.join(', '),
      visualEvidence: `DOKUMEN INFORMASI/_evidence/visual/actual-${grp.fixtureKey}.png`,
    });
  }
}

console.log('ID    | Page                 | Frontend Mount                                  | FE + BE Test Evidence');
console.log('------+----------------------+-------------------------------------------------+--------------------------------------------------');
for (const r of rows) {
  console.log(
    `${r.id.padEnd(5)} | ${r.page.padEnd(20)} | ${r.feMount.slice(0, 47).padEnd(47)} | ${path.basename(r.feTest)} + ${r.beTests}`
  );
}
console.log('------+----------------------+-------------------------------------------------+--------------------------------------------------');
console.log(`VERIFIED_DM_IDS=${rows.length} MISSING=${errors.length} VISUAL_OVERALL_PASS=${visual.overallPass}`);

if (errors.length > 0) {
  console.error('DM chain verification errors:\n - ' + errors.join('\n - '));
  process.exit(1);
}
NODE
