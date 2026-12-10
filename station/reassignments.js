import { MAX_TICK, id, json, record, uint, utf8 } from '../recorder/contract.js';
import { seek } from '../audit/reconcile.js';

const LIMIT = 4096;
const CONNECTORS = new Set(['ac', 'dc']);
const HOLD_KEYS = ['id', 'visit', 'port', 'connector', 'notifiedAt', 'noticeExpiresAt',
  'confirmBy', 'confirmedAt', 'commitUntil'];

export const HOLD_STATUS = Object.freeze([
  'committed-awaiting-arrival',
  'honored',
  'owner-timeout',
  'notification-unconfirmed',
  'recovery-window-closed',
  'superseded-by-commitment',
]);

function fromLine(line, number) {
  const value = json(line, `改派记录第 ${number} 行`);
  record(value, HOLD_KEYS, '备用改派记录');
  id(value.id, '改派');
  id(value.visit, '改派行程');
  id(value.port, '备用枪口');
  if (!CONNECTORS.has(value.connector)) {
    throw new Error('改派记录的需求接口未知');
  }
  uint(value.notifiedAt, 0, MAX_TICK, '改派通知时间');
  uint(value.noticeExpiresAt, value.notifiedAt, MAX_TICK, '保留通知到期时间');
  uint(value.confirmBy, value.notifiedAt, value.noticeExpiresAt, '改派确认截止时间');
  uint(value.commitUntil, value.confirmBy + 1, MAX_TICK, '替代承诺到期时间');
  if (value.confirmedAt !== null) {
    uint(value.confirmedAt, value.notifiedAt, MAX_TICK, '改派实际确认时间');
  }
  return { ...value, sourceLine: number };
}

export function parseReassignments(bytes) {
  const rows = utf8(bytes, '备用改派记录').split('\n');
  if (rows.at(-1) === '') rows.pop();
  if (rows.length > LIMIT) {
    throw new Error('改派记录数量超过单次复盘上限');
  }
  const records = new Map();
  const visits = new Set();
  let retries = 0;
  for (const [index, line] of rows.entries()) {
    const value = fromLine(line, index + 1);
    const previous = records.get(value.id);
    if (previous) {
      if (HOLD_KEYS.some((key) => value[key] !== previous[key])) {
        throw new Error(`改派标识 ${value.id} 对应不同的承诺事实`);
      }
      retries++;
      continue;
    }
    if (visits.has(value.visit)) {
      throw new Error(`行程 ${value.visit} 存在多份改派记录，无法确定唯一承诺`);
    }
    records.set(value.id, value);
    visits.add(value.visit);
  }
  return { holds: [...records.values()], retries };
}

function compact(row) {
  return row && {
    from: row.from,
    to: row.to,
    classification: row.classification,
    site: { state: row.site.state, reason: row.site.reason, evidence: row.site.evidence },
    platform: { status: row.platform.status, receipt: row.platform.receipt?.id ?? null },
  };
}

function confirmedInTime(hold) {
  return hold.confirmedAt !== null && hold.confirmedAt <= hold.confirmBy;
}

function arbitrate(holds, arrivalById, periodEnd) {
  const ownerEnd = new Map();
  const ownerOf = new Map();
  const result = new Map();
  const valid = holds
    .filter(confirmedInTime)
    .sort((left, right) => left.confirmedAt - right.confirmedAt
      || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  for (const hold of valid) {
    const arrival = arrivalById.get(hold.visit) ?? null;
    const priorEnd = ownerEnd.get(hold.port) ?? -1;
    if (hold.confirmedAt < priorEnd) {
      result.set(hold.id, { owner: false, excludedBy: ownerOf.get(hold.port) });
      continue;
    }
    const end = arrival === null
      ? Math.min(hold.commitUntil, periodEnd)
      : Math.min(hold.commitUntil, arrival);
    ownerEnd.set(hold.port, end);
    ownerOf.set(hold.port, hold.id);
    result.set(hold.id, { owner: true, excludedBy: null });
  }
  for (const hold of holds) {
    if (!result.has(hold.id)) {
      result.set(hold.id, { owner: false, excludedBy: null });
    }
  }
  return result;
}

function physicalWindow(report, port, tick) {
  if (tick < report.period.from || tick >= report.period.to) {
    return { withinPeriod: false, row: null };
  }
  return { withinPeriod: true, row: seek(port.timeline, tick) };
}

function classifyHold(hold, visit, ownership, report, port) {
  const arrival = visit ? visit.arrivedAt : null;
  if (visit === null) {
    return {
      status: ownership.owner ? 'committed-awaiting-arrival' : 'superseded-by-commitment',
      reason: ownership.owner ? 'promised-visit-not-yet-arrived' : 'commitment-already-held',
      usable: false,
    };
  }
  if (!confirmedInTime(hold)) {
    return {
      status: 'notification-unconfirmed',
      reason: hold.confirmedAt === null ? 'confirmation-never-received' : 'confirmation-after-deadline',
      usable: false,
    };
  }
  if (!ownership.owner) {
    return { status: 'superseded-by-commitment', reason: 'commitment-already-held', usable: false };
  }
  if (arrival > hold.commitUntil) {
    return { status: 'owner-timeout', reason: 'arrival-after-commitment-expired', usable: false };
  }
  const window = physicalWindow(report, port, arrival);
  if (!window.withinPeriod || !window.row) {
    return { status: 'recovery-window-closed', reason: 'outside-audit-period', usable: false };
  }
  const state = window.row.site.state;
  if (state === 'available') {
    return { status: 'honored', reason: 'backup-usable-within-commitment', usable: true };
  }
  return {
    status: 'recovery-window-closed',
    reason: window.row.site.reason,
    usable: false,
  };
}

function recoveryWithoutNotice(port, afterTick) {
  const interval = port.timeline.find((row) => row.from >= afterTick
    && row.site.state === 'available' && row.platform.status !== 'free');
  if (!interval) {
    return { available: false };
  }
  return {
    available: true,
    notified: interval.platform.status === 'free',
    tick: interval.from,
    site: { state: interval.site.state, reason: interval.site.reason, evidence: interval.site.evidence },
    platform: { status: interval.platform.status, receipt: interval.platform.receipt?.id ?? null },
  };
}

export function reviewReassignments(report, visitInput, holdInput) {
  const ports = new Map(report.ports.map((port) => [port.id, port]));
  const visitsById = new Map(visitInput.visits.map((visit) => [visit.id, visit]));
  const arrivalById = new Map(visitInput.visits.map((visit) => [visit.id, visit.arrivedAt]));
  for (const hold of holdInput.holds) {
    const port = ports.get(hold.port);
    if (!port) {
      throw new Error(`改派 ${hold.id} 引用的备用枪口不属于这份报告`);
    }
    if (port.connector !== hold.connector) {
      throw new Error(`改派 ${hold.id} 的接口与备用枪口登记不一致`);
    }
    const visit = visitsById.get(hold.visit);
    if (visit && visit.connector !== hold.connector) {
      throw new Error(`改派 ${hold.id} 的接口与对应行程不一致`);
    }
  }
  const ownership = arbitrate(holdInput.holds, arrivalById, report.period.to);
  const counts = Object.fromEntries(HOLD_STATUS.map((status) => [status, 0]));
  const holds = holdInput.holds.map((hold) => {
    const port = ports.get(hold.port);
    const visit = visitsById.get(hold.visit) ?? null;
    const owner = ownership.get(hold.id);
    const decision = classifyHold(hold, visit, owner, report, port);
    counts[decision.status]++;
    const arrival = visit ? visit.arrivedAt : null;
    const window = arrival === null ? null : physicalWindow(report, port, arrival);
    return {
      id: hold.id,
      visit: hold.visit,
      port: hold.port,
      connector: hold.connector,
      sourceLine: hold.sourceLine,
      notifiedAt: hold.notifiedAt,
      noticeExpiresAt: hold.noticeExpiresAt,
      confirmBy: hold.confirmBy,
      confirmedAt: hold.confirmedAt,
      commitUntil: hold.commitUntil,
      confirmation: {
        inTime: confirmedInTime(hold),
        noticeActiveAtArrival: arrival === null ? null : arrival <= hold.noticeExpiresAt,
      },
      owner: owner.owner,
      excludedBy: owner.excludedBy,
      arrival: arrival === null ? null : { tick: arrival, withinPeriod: window?.withinPeriod ?? false },
      spare: window?.row ? compact(window.row) : null,
      status: decision.status,
      reason: decision.reason,
      backupUsable: decision.usable,
    };
  });
  const holdByVisit = new Map(holds.map((hold) => [hold.visit, hold]));
  const visitResults = visitInput.visits.map((visit) => {
    const original = ports.get(visit.selectedPort) ?? null;
    const atSelection = original ? seek(original.timeline, visit.selectedAt) : null;
    const atArrival = original ? seek(original.timeline, visit.arrivedAt) : null;
    const hold = holdByVisit.get(visit.id) ?? null;
    return {
      id: visit.id,
      connector: visit.connector,
      selectedPort: visit.selectedPort,
      seenReceipt: visit.seenReceipt,
      selectedAt: visit.selectedAt,
      arrivedAt: visit.arrivedAt,
      hold: hold?.id ?? null,
      originalAtSelection: compact(atSelection),
      originalAtArrival: compact(atArrival),
      recoveredWithoutNotice: original ? recoveryWithoutNotice(original, visit.arrivedAt) : { available: false },
      backupUsable: hold?.backupUsable ?? false,
      reason: hold ? hold.reason : 'no-reassignment-record',
    };
  });
  return {
    station: report.station,
    period: report.period,
    counts,
    retries: holdInput.retries + visitInput.retries,
    holds,
    visits: visitResults,
  };
}
