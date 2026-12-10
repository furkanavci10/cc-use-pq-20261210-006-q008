import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256 } from '../recorder/contract.js';

const source = fileURLToPath(new URL('./controller.c', import.meta.url));

export function compileController(output) {
  execFileSync('/usr/bin/gcc-12', ['-std=c11', '-Wall', '-Wextra', '-Werror', '-O2', source, '-o', output],
    { timeout: 10000 });
  return output;
}

export function offer(id, port, version, tick, status, sourceSequence) {
  return { kind: 'offer', id, port, version, tick, status, sourceSequence };
}

export function ack(id, tick, outcome = 'applied') {
  return { kind: 'ack', id, tick, outcome };
}

export function gatewayRows() {
  return [
    offer('a-free', 1, 1, 21, 'free', 3),
    offer('b-free', 2, 1, 23, 'free', 4),
    ack('a-free', 24),
    ack('b-free', 25),
    offer('a-delayed', 1, 2, 33, 'free', 3),
    offer('a-offline', 1, 3, 34, 'offline', 5),
    offer('b-busy', 2, 2, 36, 'busy', 6),
    ack('b-busy', 38),
    ack('a-offline', 39),
    ack('a-delayed', 40),
    offer('a-next', 1, 4, 62, 'free', 8),
    ack('a-next', 64),
    offer('b-next', 2, 3, 72, 'free', 10),
    ack('b-next', 74),
  ];
}

export async function fileIdentity(path) {
  const bytes = await readFile(path);
  return { file: basename(path), sha256: sha256(bytes) };
}

export async function writeGateway(directory, rows) {
  const path = join(directory, 'gateway.ndjson');
  const text = rows.map((row) => JSON.stringify(row)).join('\n');
  await writeFile(path, text ? text + '\n' : '');
  return fileIdentity(path);
}

export async function writeManifest(directory, manifest) {
  await writeFile(join(directory, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
}

export async function makeStation(executable, directory, mode = 'fault', rows = gatewayRows()) {
  await mkdir(directory, { recursive: true });
  const names = ['segment-early.bin', 'segment-retry.bin', 'segment-late.bin']
    .map((name) => join(directory, name));
  execFileSync(executable, [mode, ...names], { timeout: 5000 });
  const snapshots = await Promise.all(
    (mode === 'repaired' ? names : [names[0], names[2]]).map(fileIdentity));
  const manifest = {
    schema: 1,
    station: 'ring-rehearsal',
    boot: 17,
    period: { from: 10, to: 90 },
    ports: [
      { index: 1, id: 'north-dc', connector: 'dc', minimumAmps: 40 },
      { index: 2, id: 'south-ac', connector: 'ac', minimumAmps: 16 },
    ],
    snapshots,
    gateway: await writeGateway(directory, rows),
    policy: { maxSilence: 24, idleConfirm: 10, publicLifetime: 30 },
  };
  await writeManifest(directory, manifest);
  return manifest;
}

export function backupGatewayRows() {
  return [
    offer('n-free', 1, 1, 21, 'free', 7),
    ack('n-free', 22),
    offer('s-free', 3, 1, 35, 'free', 14),
    ack('s-free', 36),
    offer('s-offline', 3, 2, 47, 'offline', 19),
    ack('s-offline', 48),
  ];
}

export function backupVisits() {
  return [
    { id: 'trip-a', connector: 'dc', selectedPort: 'north-dc', seenReceipt: 'n-free',
      selectedAt: 23, arrivedAt: 43 },
    { id: 'trip-b', connector: 'dc', selectedPort: 'north-dc', seenReceipt: 'n-free',
      selectedAt: 32, arrivedAt: 39 },
    { id: 'trip-c', connector: 'dc', selectedPort: 'north-dc', seenReceipt: null,
      selectedAt: 29, arrivedAt: 38 },
    { id: 'trip-d', connector: 'dc', selectedPort: 'north-dc', seenReceipt: null,
      selectedAt: 41, arrivedAt: 47 },
    { id: 'trip-h', connector: 'ac', selectedPort: 'south-ac', seenReceipt: null,
      selectedAt: 58, arrivedAt: 80 },
  ];
}

export function backupReassignments() {
  return [
    { id: 'hold-a', visit: 'trip-a', port: 'spare-dc', connector: 'dc',
      notifiedAt: 24, noticeExpiresAt: 54, confirmBy: 30, confirmedAt: 26, commitUntil: 46 },
    { id: 'hold-b', visit: 'trip-b', port: 'spare-dc', connector: 'dc',
      notifiedAt: 28, noticeExpiresAt: 58, confirmBy: 34, confirmedAt: 30, commitUntil: 46 },
    { id: 'hold-c', visit: 'trip-c', port: 'spare-dc', connector: 'dc',
      notifiedAt: 30, noticeExpiresAt: 50, confirmBy: 35, confirmedAt: null, commitUntil: 45 },
    { id: 'hold-d', visit: 'trip-d', port: 'spare-dc', connector: 'dc',
      notifiedAt: 42, noticeExpiresAt: 62, confirmBy: 45, confirmedAt: 43, commitUntil: 55 },
    { id: 'hold-h', visit: 'trip-h', port: 'south-ac', connector: 'ac',
      notifiedAt: 56, noticeExpiresAt: 78, confirmBy: 60, confirmedAt: 57, commitUntil: 72 },
    { id: 'hold-e', visit: 'trip-e', port: 'spare-dc', connector: 'dc',
      notifiedAt: 48, noticeExpiresAt: 68, confirmBy: 52, confirmedAt: 49, commitUntil: 65 },
  ];
}

export async function makeBackupStation(executable, directory) {
  await mkdir(directory, { recursive: true });
  const names = ['segment-early.bin', 'segment-mid.bin', 'segment-late.bin']
    .map((name) => join(directory, name));
  execFileSync(executable, ['backup', ...names], { timeout: 5000 });
  const snapshots = await Promise.all(names.map(fileIdentity));
  const manifest = {
    schema: 1,
    station: 'backup-rehearsal',
    boot: 17,
    period: { from: 10, to: 90 },
    ports: [
      { index: 1, id: 'north-dc', connector: 'dc', minimumAmps: 40 },
      { index: 2, id: 'south-ac', connector: 'ac', minimumAmps: 16 },
      { index: 3, id: 'spare-dc', connector: 'dc', minimumAmps: 40 },
    ],
    snapshots,
    gateway: await writeGateway(directory, backupGatewayRows()),
    policy: { maxSilence: 24, idleConfirm: 10, publicLifetime: 30 },
  };
  await writeManifest(directory, manifest);
  return manifest;
}

export async function writeNdjson(directory, name, rows) {
  await writeFile(join(directory, name), rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
  return join(directory, name);
}
