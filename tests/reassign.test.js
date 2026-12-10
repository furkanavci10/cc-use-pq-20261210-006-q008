import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseReassignments, reviewReassignments, HOLD_STATUS } from '../station/reassignments.js';

const base = { schema: 1, station: 'unit', boot: 1, period: { from: 0, to: 100 },
  policy: { maxSilence: 24, idleConfirm: 10, publicLifetime: 30 },
  manifestSha256: 'a'.repeat(64),
  coverage: { cursor: 0, captureTick: 100, committed: 0, duplicates: 0, missing: 0,
    gaps: [], snapshots: [{ file: 'x.bin', cursor: 0, captureTick: 100, sha256: 'b'.repeat(64) }],
    unusableCopies: [] },
  gateway: { sha256: 'c'.repeat(64), requests: 0, received: 0, retries: 0, rejected: 0,
    ignored: 0, pending: 0 },
  connectorSummary: [], ports: [] };

function port(id, connector, rows) {
  return { index: id === 'spare' ? 1 : 2, id, connector, minimumAmps: 16, durations: {},
    episodes: [], timeline: rows };
}
function row(from, to, site, reason, status = 'unknown', receiptId = null) {
  return {
    from, to, classification: 'matched', effect: null,
    site: { state: site, reason, evidence: { sequence: 1, file: 'x.bin', offset: 40, tick: from } },
    platform: { status, receipt: receiptId ? { id: receiptId } : null },
  };
}
function hold(overrides = {}) {
  return { id: 'h1', visit: 'v1', port: 'spare', connector: 'dc',
    notifiedAt: 10, noticeExpiresAt: 40, confirmBy: 20, confirmedAt: 12, commitUntil: 50,
    ...overrides };
}
function visit(overrides = {}) {
  return { id: 'v1', connector: 'dc', selectedPort: 'main', seenReceipt: null,
    selectedAt: 10, arrivedAt: 30, ...overrides };
}
const ndjson = (rows) => Buffer.from(rows.map((entry) => JSON.stringify(entry)).join('\n') + '\n');

test('改派解析保留行号并区分完全重试与字段冲突', () => {
  const parsed = parseReassignments(ndjson([hold(), hold()]));
  assert.equal(parsed.holds.length, 1);
  assert.equal(parsed.holds[0].sourceLine, 1);
  assert.equal(parsed.retries, 1);
  assert.throws(() => parseReassignments(ndjson([hold(), hold({ commitUntil: 60 })])),
    /对应不同的承诺事实/);
  assert.throws(() => parseReassignments(ndjson([hold(), hold({ id: 'h2' })])),
    /存在多份改派记录/);
});

test('通知、确认和承诺时点的非法次序各自拒绝', () => {
  assert.throws(() => parseReassignments(ndjson([hold({ confirmBy: 45 })])), /改派确认截止时间/);
  assert.throws(() => parseReassignments(ndjson([hold({ noticeExpiresAt: 11, confirmBy: 15 })])),
    /改派确认截止时间/);
  assert.throws(() => parseReassignments(ndjson([hold({ confirmedAt: 8 })])), /改派实际确认时间/);
  assert.throws(() => parseReassignments(ndjson([hold({ commitUntil: 15 })])), /替代承诺到期时间/);
  assert.throws(() => parseReassignments(ndjson([hold({ connector: 'x' })])), /需求接口未知/);
});

test('同一备用枪只有最早确认的有效承诺成为所有者', () => {
  const report = {
    ...base,
    ports: [
      port('spare', 'dc', [row(0, 100, 'available', 'confirmed-idle')]),
      port('main', 'dc', [row(0, 100, 'blocked', 'hardware-disabled')]),
    ],
  };
  const holds = [
    hold({ id: 'late', visit: 'v2', confirmedAt: 15, commitUntil: 60 }),
    hold({ id: 'early', visit: 'v1', confirmedAt: 12 }),
  ];
  const visits = [visit(), visit({ id: 'v2', arrivedAt: 35 })];
  const result = reviewReassignments(report,
    { visits, retries: 0 }, { holds, retries: 0 });
  const byId = new Map(result.holds.map((entry) => [entry.id, entry]));
  assert.equal(byId.get('early').owner, true);
  assert.equal(byId.get('early').status, 'honored');
  assert.equal(byId.get('late').owner, false);
  assert.equal(byId.get('late').excludedBy, 'early');
  assert.equal(byId.get('late').status, 'superseded-by-commitment');
  assert.deepEqual(Object.keys(result.counts), HOLD_STATUS);
});

test('车主超时、通知未确认和到场前窗口失效分别给出独立结论', () => {
  const report = {
    ...base,
    ports: [
      port('spare', 'dc', [
        row(0, 40, 'available', 'confirmed-idle'),
        row(40, 100, 'blocked', 'hardware-disabled'),
      ]),
      port('main', 'dc', [row(0, 100, 'blocked', 'hardware-disabled')]),
    ],
  };
  const holds = [
    hold({ id: 'timeout', visit: 'v1', commitUntil: 35 }),
    hold({ id: 'unconfirmed', visit: 'v2', confirmedAt: null }),
    hold({ id: 'closed', visit: 'v3', notifiedAt: 42, noticeExpiresAt: 70,
      confirmBy: 46, confirmedAt: 43, commitUntil: 60 }),
  ];
  const visits = [
    visit({ id: 'v1', arrivedAt: 38 }),
    visit({ id: 'v2', arrivedAt: 30 }),
    visit({ id: 'v3', selectedAt: 42, arrivedAt: 50 }),
  ];
  const result = reviewReassignments(report,
    { visits, retries: 0 }, { holds, retries: 0 });
  const byId = new Map(result.holds.map((entry) => [entry.id, entry]));
  assert.equal(byId.get('timeout').status, 'owner-timeout');
  assert.equal(byId.get('unconfirmed').status, 'notification-unconfirmed');
  assert.equal(byId.get('closed').status, 'recovery-window-closed');
  assert.equal(byId.get('closed').spare.site.reason, 'hardware-disabled');
});

test('已确认但行程尚未到场时承诺保持占用并等待到场', () => {
  const report = {
    ...base,
    ports: [
      port('spare', 'dc', [row(0, 100, 'available', 'confirmed-idle')]),
      port('main', 'dc', [row(0, 100, 'blocked', 'hardware-disabled')]),
    ],
  };
  const result = reviewReassignments(report,
    { visits: [], retries: 0 }, { holds: [hold()], retries: 0 });
  assert.equal(result.holds[0].status, 'committed-awaiting-arrival');
  assert.equal(result.holds[0].backupUsable, false);
  assert.equal(result.holds[0].arrival, null);
  assert.equal(result.visits.length, 0);
});

test('未到场承诺的占用不超过复盘终点，迟到确认按通知未确认处理', () => {
  const report = {
    ...base,
    ports: [
      port('spare', 'dc', [row(0, 100, 'available', 'confirmed-idle')]),
      port('main', 'dc', [row(0, 100, 'blocked', 'hardware-disabled')]),
    ],
  };
  const pending = reviewReassignments(report,
    { visits: [], retries: 0 },
    { holds: [hold({ id: 'pending', visit: 'vp', commitUntil: 130 })], retries: 0 });
  assert.equal(pending.holds[0].status, 'committed-awaiting-arrival');
  const late = reviewReassignments(report,
    { visits: [visit({ id: 'vl', arrivedAt: 30 })], retries: 0 },
    { holds: [hold({ id: 'late', visit: 'vl', confirmedAt: 25 })], retries: 0 });
  assert.equal(late.holds[0].status, 'notification-unconfirmed');
  assert.equal(late.holds[0].reason, 'confirmation-after-deadline');
  assert.equal(late.holds[0].confirmation.inTime, false);
  assert.equal(late.visits[0].backupUsable, false);
});

test('接口与备用枪或行程不一致时拒绝整批复办', () => {
  const report = {
    ...base,
    ports: [
      port('spare', 'ac', [row(0, 100, 'available', 'confirmed-idle')]),
      port('main', 'dc', [row(0, 100, 'blocked', 'hardware-disabled')]),
    ],
  };
  assert.throws(() => reviewReassignments(report,
    { visits: [visit()], retries: 0 }, { holds: [hold()], retries: 0 }), /接口与备用枪口登记不一致/);
  const matching = { ...base,
    ports: [
      port('spare', 'dc', [row(0, 100, 'available', 'confirmed-idle')]),
      port('main', 'dc', [row(0, 100, 'blocked', 'hardware-disabled')]),
    ] };
  assert.throws(() => reviewReassignments(matching,
    { visits: [visit({ connector: 'ac' })], retries: 0 },
    { holds: [hold()], retries: 0 }), /接口与对应行程不一致/);
});
