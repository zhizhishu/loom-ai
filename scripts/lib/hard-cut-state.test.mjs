// B0 sample of the *old* local state: `rovai.sqlite` with an uncheckpointed
// WAL, its `rovai_data_contract` marker, and the node/run/pairing credential
// material under the old digest domains.
//
// B0 proves three things: the sample is readable with the old contract, complete
// per the sample scope, and structurally frozen. The SQLite bytes are NOT
// committed: `*.sqlite`, `*.sqlite-wal` and `*.sqlite-shm` are build products
// that `generateStateSample` materialises into a fresh OS temp directory on
// every run. Only the text samples (`node-tokens.json`, `manifest.json`) live in
// this directory, so no runtime database, WAL or shared-memory file can be
// checked in.
//
// What is frozen is the state, not the encoding: the DDL and CHECK constraints,
// the contract marker, the row contents, the WAL frame count / index version and
// the difference between the database file alone and the database plus WAL.
// SQLite's WAL salts, frame checksums and header counters stay random, so the
// byte sizes and sha256 of the generated sqlite files are deliberately not
// recorded anywhere.
//
// It does not assert how a LOOM build must reject the sample; that negative
// acceptance lands with the B5 state hard cut, and this fixture is its input.
//
//   HARD_CUT_E13_REWRITE=1 node --test scripts/lib/hard-cut-state.test.mjs
//
// rewrites `node-tokens.json` and `manifest.json` from a freshly generated
// sample; it never writes sqlite files into the repository.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync
} from 'node:fs'
import { endianness, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { querySqliteRows, querySqliteScalar } from './sqlite.mjs'

const STATE_DIR = fileURLToPath(new URL('../fixtures/hard-cut-e13/state/', import.meta.url))
const MANIFEST_PATH = join(STATE_DIR, 'manifest.json')
// Freeze anchor for the manifest itself: editing the manifest or the committed
// token sample has to re-pin these two lines on purpose instead of silently
// re-freezing.
const FROZEN_MANIFEST_SHA256 = 'a57028eafaccc6f9f0f049fc8ee013ce432d40c07f6c878776efd3f5ef5b8575'
const FROZEN_MANIFEST_BYTES = 12245
/** The sample was captured at this commit and must keep describing it. */
const BASELINE_COMMIT = 'e13b6f8e35dcab611c76eeae90e44b29f50a7fe6'
/** Build products: generated at test time and never committed. */
const STATE_FILES = ['rovai.sqlite', 'rovai.sqlite-wal', 'rovai.sqlite-shm']
/** The only files allowed inside this fixture directory in the repository. */
const COMMITTED_FILES = ['manifest.json', 'node-tokens.json']
const SQLITE_STATE_FILE_PATTERN = /\.sqlite(?:-wal|-shm)?$/u
const CONTRACT = { contractVersion: 'v1.72', projectionSchema: 187, classifierVersion: 'activity-v4' }
const LAST_MIGRATION = 243
const PAGE_SIZE = 4096
const STAMP_BASE = '2026-11-17T09:00:00Z'
const STAMP_WAL = '2026-11-18T06:30:00Z'
const WAL_INDEX_VERSION = 3007000
const WAL_MAGICS = new Set([0x377f0682, 0x377f0683])
/** `node_run_credential` / `execution_node` store only a 64-hex digest. */
const DIGEST_PATTERN = /^[0-9a-f]{64}$/u
const ALLOWED_EXPECTATIONS = new Set([
  'old_database_rejected', 'old_wal_not_replayed', 'repair_node', 'rerun_required', 'pairing_redone'
])

// The three digest kinds are the `NODE_KIND` / `RUN_KIND` / `PAIRING_KIND`
// byte strings of the old web hub (`crates/rovai-web/src/nodes.rs`). They are
// frozen here because the hard cut replaces them and the old digests can then
// only be reproduced from this sample.
const DOMAINS = {
  node: { prefix: 'rovai-node-v1\u0000', storedIn: 'execution_node.token_digest' },
  run: { prefix: 'rovai-node-run-v1\u0000', storedIn: 'node_run_credential.token_digest' },
  pairing: {
    prefix: 'rovai-node-pairing-v1\u0000',
    storedIn: null,
    storage: 'the hub keeps only this keyed digest in memory, so no row can show it again'
  }
}
/** Fixture-only identity: no value here can resolve to a real account or host. */
const IDENTITY = {
  kind: 'isolated_test_identity',
  data_dir: 'scripts/fixtures/hard-cut-e13/state',
  user_data_name: 'b0-hard-cut-e13',
  instance_key: 'b0-freeze-only',
  owner_principal: 'b0-freeze@hard-cut-e13.invalid',
  local_node_id: 'node-b0-local',
  remote_node_id: 'node-b0-remote',
  member_id: 'member-b0-fixture',
  mission_id: 'mission-b0-fixture',
  run_id: 'run-b0-0001',
  note: 'every id, code and token below belongs to this fixture; never point a real Host or userData here'
}
const CREDENTIALS = {
  node: { nodeId: 'node-b0-remote', displayName: 'b0 remote desk', role: 'remote', plaintextToken: 'b0'.repeat(32) },
  run: {
    runId: 'run-b0-0001',
    attempt: 1,
    nodeId: 'node-b0-remote',
    memberId: 'member-b0-fixture',
    missionId: 'mission-b0-fixture',
    plaintextToken: 'c0'.repeat(32),
    dispatchStatus: 'running'
  },
  pairing: { code: 'B0-HARDCUT-PAIR-0001' }
}

const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const sha256File = path => digest(readFileSync(path))
const domainBytes = kind => Buffer.from(DOMAINS[kind].prefix, 'latin1')
/** `keyed_digest(kind, token)` of the old hub: sha256(kind bytes || token bytes). */
const keyedDigest = (kind, token) => createHash('sha256')
  .update(domainBytes(kind)).update(Buffer.from(token, 'utf8')).digest('hex')
const credentialDigest = {
  node: keyedDigest('node', CREDENTIALS.node.plaintextToken),
  run: keyedDigest('run', CREDENTIALS.run.plaintextToken),
  pairing: keyedDigest('pairing', CREDENTIALS.pairing.code)
}
const containsAscii = (bytes, text) => bytes.includes(Buffer.from(text, 'utf8'))

// The old store's own DDL, copied from the baseline source so the sample is not
// a shape of our invention: `rovai_data_contract` from `db.rs` migration 53,
// the node tables from `execution_node.rs` `SCHEMA_SQL`/`SHIM_SCHEMA_SQL`
// (migrations 225/226), the nullable CLI report columns added by migration 231
// (`db_remote_execution.rs`) and the device session columns added by migration
// 239 (`db_execution_node.rs`).
const STATE_SCHEMA_SQL = `
CREATE TABLE schema_migration (
    version INTEGER PRIMARY KEY,
    applied_at TEXT NOT NULL
);
CREATE TABLE rovai_data_contract (
    singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
    contract_version TEXT NOT NULL,
    projection_schema_version INTEGER NOT NULL,
    classifier_version TEXT NOT NULL,
    reset_reason TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE TABLE execution_node (
    node_id TEXT PRIMARY KEY CHECK(length(node_id) BETWEEN 1 AND 80),
    display_name TEXT NOT NULL CHECK(length(display_name) BETWEEN 1 AND 200),
    role TEXT NOT NULL CHECK(role IN ('local','remote')),
    os TEXT CHECK(os IS NULL OR length(os) BETWEEN 1 AND 32),
    arch TEXT CHECK(arch IS NULL OR length(arch) BETWEEN 1 AND 32),
    token_digest TEXT CHECK(token_digest IS NULL OR (length(token_digest) = 64 AND token_digest NOT GLOB '*[^0-9a-f]*')),
    paired_at TEXT NOT NULL,
    revoked_at TEXT,
    last_heartbeat TEXT,
    session_opened_at TEXT,
    session_closed_at TEXT,
    session_socket_id TEXT,
    CHECK(role = 'local' OR token_digest IS NOT NULL),
    CHECK(role <> 'local' OR token_digest IS NULL),
    CHECK(role <> 'local' OR revoked_at IS NULL)
);
CREATE UNIQUE INDEX execution_node_one_local ON execution_node(role) WHERE role = 'local';
CREATE TABLE execution_node_cli (
    node_id TEXT NOT NULL REFERENCES execution_node(node_id) ON DELETE CASCADE,
    adapter_kind TEXT NOT NULL CHECK(length(adapter_kind) BETWEEN 1 AND 64),
    path TEXT NOT NULL CHECK(length(path) BETWEEN 1 AND 4096),
    version TEXT CHECK(version IS NULL OR length(version) BETWEEN 1 AND 200),
    path_present INTEGER NOT NULL CHECK(path_present IN (0,1)),
    reported_at TEXT NOT NULL,
    installation_identity TEXT,
    installation_generation INTEGER CHECK(installation_generation IS NULL OR installation_generation BETWEEN 1 AND 9007199254740991),
    PRIMARY KEY (node_id, adapter_kind)
);
CREATE TABLE node_dispatch (
    run_id TEXT NOT NULL CHECK(length(run_id) BETWEEN 1 AND 80),
    attempt INTEGER NOT NULL CHECK(attempt >= 1),
    node_id TEXT NOT NULL REFERENCES execution_node(node_id),
    runtime TEXT NOT NULL CHECK(length(runtime) BETWEEN 1 AND 64),
    status TEXT NOT NULL CHECK(status IN ('running','exited','interrupted')),
    acked_seq INTEGER NOT NULL CHECK(acked_seq >= 0),
    exit_code INTEGER,
    started_at TEXT NOT NULL,
    finished_at TEXT,
    PRIMARY KEY (run_id, attempt)
);
CREATE INDEX node_dispatch_node_status_idx ON node_dispatch(node_id, status);
CREATE TABLE node_dispatch_output (
    run_id TEXT NOT NULL,
    attempt INTEGER NOT NULL,
    seq INTEGER NOT NULL CHECK(seq >= 1),
    stream TEXT NOT NULL CHECK(stream IN ('stdout','stderr')),
    data BLOB NOT NULL,
    PRIMARY KEY (run_id, attempt, seq),
    FOREIGN KEY (run_id, attempt) REFERENCES node_dispatch(run_id, attempt) ON DELETE CASCADE
);
CREATE TABLE node_run_credential (
    token_digest TEXT PRIMARY KEY CHECK(length(token_digest) = 64 AND token_digest NOT GLOB '*[^0-9a-f]*'),
    run_id TEXT NOT NULL CHECK(length(run_id) BETWEEN 1 AND 80),
    attempt INTEGER NOT NULL CHECK(attempt >= 1),
    node_id TEXT NOT NULL CHECK(length(node_id) BETWEEN 1 AND 80),
    member_id TEXT CHECK(member_id IS NULL OR length(member_id) BETWEEN 1 AND 80),
    mission_id TEXT CHECK(mission_id IS NULL OR length(mission_id) BETWEEN 1 AND 200),
    revoked_at TEXT,
    FOREIGN KEY (run_id, attempt) REFERENCES node_dispatch(run_id, attempt) ON DELETE CASCADE
);
CREATE INDEX node_run_credential_run_idx ON node_run_credential(run_id, attempt);
CREATE INDEX node_run_credential_node_idx ON node_run_credential(node_id);
`

// Everything in `writeBaseState` is checkpointed into the database file, so the
// file alone is a coherent older snapshot. Everything in `writeWalState` is
// committed after that checkpoint and therefore exists only in the WAL frames.
function writeBaseState (database) {
  database.exec('BEGIN IMMEDIATE')
  database.prepare(`INSERT INTO rovai_data_contract(
      singleton, contract_version, projection_schema_version, classifier_version,
      reset_reason, created_at, updated_at)
    VALUES (1, ?, ?, ?, NULL, ?, ?)`)
    .run(CONTRACT.contractVersion, CONTRACT.projectionSchema, CONTRACT.classifierVersion, STAMP_BASE, STAMP_BASE)
  database.prepare(`INSERT INTO execution_node(
      node_id, display_name, role, os, arch, token_digest, paired_at, revoked_at,
      last_heartbeat, session_opened_at, session_closed_at, session_socket_id)
    VALUES (?, ?, 'local', 'linux', 'x64', NULL, ?, NULL, ?, NULL, NULL, NULL)`)
    .run(IDENTITY.local_node_id, 'b0 local host', STAMP_BASE, STAMP_BASE)
  database.prepare(`INSERT INTO execution_node_cli(
      node_id, adapter_kind, path, version, path_present, reported_at,
      installation_identity, installation_generation)
    VALUES (?, 'codex', '/opt/b0-local/bin/codex', '0.9.0-b0', 1, ?, ?, ?)`)
    .run(IDENTITY.local_node_id, STAMP_BASE, `sha256:${'1f'.repeat(32)}`, 1)
  const receipt = database.prepare('INSERT INTO schema_migration(version, applied_at) VALUES (?, ?)')
  for (let version = 1; version <= LAST_MIGRATION; version += 1) receipt.run(version, STAMP_BASE)
  database.exec('COMMIT')
}

function writeWalState (database) {
  database.exec('BEGIN IMMEDIATE')
  database.prepare('UPDATE rovai_data_contract SET updated_at = ? WHERE singleton = 1').run(STAMP_WAL)
  database.prepare(`INSERT INTO execution_node(
      node_id, display_name, role, os, arch, token_digest, paired_at, revoked_at,
      last_heartbeat, session_opened_at, session_closed_at, session_socket_id)
    VALUES (?, ?, 'remote', 'linux', 'x64', ?, ?, NULL, ?, ?, NULL, ?)`)
    .run(CREDENTIALS.node.nodeId, CREDENTIALS.node.displayName, credentialDigest.node,
      '2026-11-18T06:20:00Z', '2026-11-18T06:29:58Z', '2026-11-18T06:20:01Z', 'socket-b0-1')
  database.prepare(`INSERT INTO execution_node_cli(
      node_id, adapter_kind, path, version, path_present, reported_at,
      installation_identity, installation_generation)
    VALUES (?, 'codex', '/opt/b0-remote/bin/codex', '0.9.0-b0', 1, ?, ?, ?)`)
    .run(CREDENTIALS.node.nodeId, '2026-11-18T06:21:00Z', `sha256:${'2e'.repeat(32)}`, 3)
  database.prepare(`INSERT INTO node_dispatch(
      run_id, attempt, node_id, runtime, status, acked_seq, exit_code, started_at, finished_at)
    VALUES (?, ?, ?, 'codex', ?, 7, NULL, '2026-11-18T06:22:00Z', NULL)`)
    .run(CREDENTIALS.run.runId, CREDENTIALS.run.attempt, CREDENTIALS.run.nodeId,
      CREDENTIALS.run.dispatchStatus)
  const output = database.prepare(`INSERT INTO node_dispatch_output(
      run_id, attempt, seq, stream, data) VALUES (?, ?, ?, ?, ?)`)
  output.run(CREDENTIALS.run.runId, CREDENTIALS.run.attempt, 1, 'stdout',
    Buffer.from('b0 fixture: node stdout line 1\n', 'utf8'))
  output.run(CREDENTIALS.run.runId, CREDENTIALS.run.attempt, 2, 'stderr',
    Buffer.from('b0 fixture: node stderr line 2\n', 'utf8'))
  database.prepare(`INSERT INTO node_run_credential(
      token_digest, run_id, attempt, node_id, member_id, mission_id, revoked_at)
    VALUES (?, ?, ?, ?, ?, ?, NULL)`)
    .run(credentialDigest.run, CREDENTIALS.run.runId, CREDENTIALS.run.attempt,
      CREDENTIALS.run.nodeId, CREDENTIALS.run.memberId, CREDENTIALS.run.missionId)
  database.exec('COMMIT')
}

/**
 * Build a sample with the newest rows left in uncheckpointed WAL frames.
 * The sample is written to a throwaway temp directory: the repository fixture
 * directory only ever receives text.
 */
function generateStateSample () {
  const staging = mkdtempSync(join(tmpdir(), 'hard-cut-e13-build-'))
  const output = mkdtempSync(join(tmpdir(), 'hard-cut-e13-sample-'))
  assert.equal(output.startsWith(STATE_DIR), false,
    'the runtime sample must live outside the repository fixture directory')
  const database = new DatabaseSync(join(staging, 'rovai.sqlite'))
  try {
    const journal = database.prepare('PRAGMA journal_mode = WAL').get()
    assert.equal(journal.journal_mode, 'wal', 'the sample must be a WAL store')
    database.exec('PRAGMA wal_autocheckpoint = 0')
    database.exec(STATE_SCHEMA_SQL)
    writeBaseState(database)
    const checkpoint = database.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()
    assert.equal(checkpoint.busy, 0, 'the base state must checkpoint cleanly')
    writeWalState(database)
    // Copy while the connection is still open: the frames written by
    // `writeWalState` have not been checkpointed, so the copies keep them in
    // the WAL instead of in the database file.
    for (const name of STATE_FILES) copyFileSync(join(staging, name), join(output, name))
    const sqliteVersion = database.prepare('SELECT sqlite_version() AS version').get().version
    return { directory: output, sqliteVersion }
  } catch (error) {
    rmSync(output, { recursive: true, force: true })
    throw error
  } finally {
    database.close()
    rmSync(staging, { recursive: true, force: true })
  }
}

/** Copy the frozen state so no check ever opens (and checkpoints) the sample. */
function copyStateFiles (sourceDir, { databaseOnly = false } = {}) {
  const copy = mkdtempSync(join(tmpdir(), 'hard-cut-e13-read-'))
  for (const name of databaseOnly ? STATE_FILES.slice(0, 1) : STATE_FILES) {
    copyFileSync(join(sourceDir, name), join(copy, name))
  }
  return copy
}

function withReadOnlyDatabase (path, operation) {
  const database = new DatabaseSync(path, { readOnly: true })
  try {
    return operation(database)
  } finally {
    database.close()
  }
}

function readWalBytes (walBytes) {
  const magic = walBytes.readUInt32BE(0)
  const pageSize = walBytes.readUInt32BE(8)
  return {
    magic: `0x${magic.toString(16)}`,
    magicValue: magic,
    version: walBytes.readUInt32BE(4),
    pageSize,
    checkpointSequence: walBytes.readUInt32BE(12),
    // Each frame is a 24-byte frame header plus one database page.
    frames: (walBytes.length - 32) / (pageSize + 24),
    salts: walBytes.subarray(16, 24).toString('hex')
  }
}

function readShmBytes (shmBytes) {
  // The WAL index is native-endian while the WAL header is big-endian.
  const littleEndian = endianness() === 'LE'
  const read = offset => littleEndian ? shmBytes.readUInt32LE(offset) : shmBytes.readUInt32BE(offset)
  const pageSize = littleEndian ? shmBytes.readUInt16LE(14) : shmBytes.readUInt16BE(14)
  return {
    bytes: shmBytes.length,
    littleEndian,
    indexVersion: read(0),
    initialized: shmBytes[12] === 1,
    pageSize: pageSize === 1 ? 65536 : pageSize,
    frames: read(16),
    databasePages: read(20),
    salts: shmBytes.subarray(32, 40).toString('hex')
  }
}

/**
 * Read the sample through copies and return everything the manifest records.
 * Measurement never opens the frozen files themselves.
 */
function measureSample (sourceDir) {
  const databaseCopy = copyStateFiles(sourceDir)
  const mainOnlyCopy = copyStateFiles(sourceDir, { databaseOnly: true })
  try {
    const walBytes = readFileSync(join(sourceDir, 'rovai.sqlite-wal'))
    const shmBytes = readFileSync(join(sourceDir, 'rovai.sqlite-shm'))
    const wal = readWalBytes(walBytes)
    const shm = readShmBytes(shmBytes)
    const withWal = withReadOnlyDatabase(join(databaseCopy, 'rovai.sqlite'), database => ({
      integrity: database.prepare('PRAGMA integrity_check').get().integrity_check,
      journalMode: database.prepare('PRAGMA journal_mode').get().journal_mode,
      pageSize: database.prepare('PRAGMA page_size').get().page_size,
      pageCount: database.prepare('PRAGMA page_count').get().page_count,
      tables: database.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name")
        .all().map(row => row.name),
      contract: database.prepare(`SELECT singleton, contract_version, projection_schema_version,
          classifier_version, reset_reason, created_at, updated_at
        FROM rovai_data_contract WHERE singleton = 1`).get(),
      latestMigration: database.prepare('SELECT MAX(version) AS version FROM schema_migration').get().version,
      migrationReceipts: database.prepare('SELECT COUNT(*) AS receipts FROM schema_migration').get().receipts,
      nodes: database.prepare(`SELECT node_id, display_name, role, token_digest, paired_at,
          revoked_at, session_socket_id FROM execution_node ORDER BY node_id`).all(),
      clis: database.prepare(`SELECT node_id, adapter_kind, path, installation_identity,
          installation_generation FROM execution_node_cli ORDER BY node_id, adapter_kind`).all(),
      dispatches: database.prepare(`SELECT run_id, attempt, node_id, status, acked_seq
        FROM node_dispatch ORDER BY run_id, attempt`).all(),
      outputs: database.prepare(`SELECT run_id, attempt, seq, stream, length(data) AS bytes,
          hex(data) AS hex FROM node_dispatch_output ORDER BY run_id, attempt, seq`).all(),
      credentials: database.prepare(`SELECT token_digest, run_id, attempt, node_id, member_id,
          mission_id, revoked_at FROM node_run_credential ORDER BY token_digest`).all(),
      digestSchema: database.prepare(`SELECT name, sql FROM sqlite_schema
        WHERE type = 'table' AND name IN ('execution_node','node_run_credential')
        ORDER BY name`).all()
    }))
    const mainOnly = withReadOnlyDatabase(join(mainOnlyCopy, 'rovai.sqlite'), database => ({
      contractUpdatedAt: database.prepare('SELECT updated_at FROM rovai_data_contract WHERE singleton = 1').get().updated_at,
      nodes: database.prepare('SELECT COUNT(*) AS count FROM execution_node').get().count,
      clis: database.prepare('SELECT COUNT(*) AS count FROM execution_node_cli').get().count,
      dispatches: database.prepare('SELECT COUNT(*) AS count FROM node_dispatch').get().count,
      outputs: database.prepare('SELECT COUNT(*) AS count FROM node_dispatch_output').get().count,
      runCredentials: database.prepare('SELECT COUNT(*) AS count FROM node_run_credential').get().count
    }))
    return {
      state: {
        file: 'rovai.sqlite',
        bytes: statSync(join(sourceDir, 'rovai.sqlite')).size,
        journalMode: withWal.journalMode,
        pageSize: withWal.pageSize,
        pageCount: withWal.pageCount,
        integrity: withWal.integrity,
        tables: withWal.tables,
        contract: {
          singleton: withWal.contract.singleton,
          contractVersion: withWal.contract.contract_version,
          projectionSchema: withWal.contract.projection_schema_version,
          classifierVersion: withWal.contract.classifier_version,
          resetReason: withWal.contract.reset_reason,
          createdAt: withWal.contract.created_at,
          updatedAt: withWal.contract.updated_at
        },
        schemaVersion: {
          latestMigration: withWal.latestMigration,
          receipts: withWal.migrationReceipts
        },
        nodes: withWal.nodes.map(row => ({
          nodeId: row.node_id,
          displayName: row.display_name,
          role: row.role,
          tokenDigest: row.token_digest,
          pairedAt: row.paired_at,
          revokedAt: row.revoked_at,
          sessionSocketId: row.session_socket_id
        })),
        clis: withWal.clis.map(row => ({
          nodeId: row.node_id,
          adapterKind: row.adapter_kind,
          path: row.path,
          installationIdentity: row.installation_identity,
          installationGeneration: row.installation_generation
        })),
        dispatches: withWal.dispatches.map(row => ({
          runId: row.run_id, attempt: row.attempt, nodeId: row.node_id,
          status: row.status, ackedSeq: row.acked_seq
        })),
        outputs: withWal.outputs.map(row => ({
          runId: row.run_id, attempt: row.attempt, seq: row.seq,
          stream: row.stream, bytes: row.bytes, hex: row.hex
        })),
        runCredentials: withWal.credentials.map(row => ({
          digestHex: row.token_digest,
          runId: row.run_id,
          attempt: row.attempt,
          nodeId: row.node_id,
          memberId: row.member_id,
          missionId: row.mission_id,
          revokedAt: row.revoked_at
        })),
        digestConstraints: Object.fromEntries(withWal.digestSchema.map(row => [row.name,
          row.sql.includes("length(token_digest) = 64 AND token_digest NOT GLOB '*[^0-9a-f]*'")]))
      },
      wal: {
        file: 'rovai.sqlite-wal',
        bytes: walBytes.length,
        magic: wal.magic,
        indexVersion: wal.version,
        pageSize: wal.pageSize,
        checkpointSequence: wal.checkpointSequence,
        frames: wal.frames,
        checkpointed: false,
        checkpointNote: 'the base state was flushed with PRAGMA wal_checkpoint(TRUNCATE) before the newest rows were committed; those frames were never checkpointed, so rovai.sqlite alone is the older snapshot',
        shm: { file: 'rovai.sqlite-shm', ...shm },
        mainOnlyState: {
          contractUpdatedAt: mainOnly.contractUpdatedAt,
          nodes: mainOnly.nodes,
          clis: mainOnly.clis,
          dispatches: mainOnly.dispatches,
          outputs: mainOnly.outputs,
          runCredentials: mainOnly.runCredentials
        },
        newestStateOnlyInWal: [
          `rovai_data_contract.updated_at=${STAMP_WAL}`,
          `execution_node:${CREDENTIALS.node.nodeId}`,
          `execution_node_cli:${CREDENTIALS.node.nodeId}/codex`,
          `node_dispatch:${CREDENTIALS.run.runId}#${CREDENTIALS.run.attempt}`,
          `node_dispatch_output:${CREDENTIALS.run.runId}#${CREDENTIALS.run.attempt}:1-2`,
          `node_run_credential:${CREDENTIALS.run.runId}#${CREDENTIALS.run.attempt}`
        ]
      }
    }
  } finally {
    rmSync(databaseCopy, { recursive: true, force: true })
    rmSync(mainOnlyCopy, { recursive: true, force: true })
  }
}

/** The parts of a sample that must not depend on SQLite's random WAL salt. */
function semanticSnapshot (measurement) {
  const { state, wal } = measurement
  return {
    tables: state.tables,
    contract: state.contract,
    schemaVersion: state.schemaVersion,
    nodes: state.nodes,
    clis: state.clis,
    dispatches: state.dispatches,
    outputs: state.outputs,
    runCredentials: state.runCredentials,
    digestConstraints: state.digestConstraints,
    walPageSize: wal.pageSize,
    walIndexVersion: wal.indexVersion,
    walMagic: wal.magic,
    newestStateOnlyInWal: wal.newestStateOnlyInWal,
    mainOnlyState: wal.mainOnlyState
  }
}

const semanticSnapshotFromManifest = manifest => semanticSnapshot({ state: manifest.state, wal: manifest.wal })

function credentialSample () {
  return {
    schema: 1,
    fixture: 'hard-cut-e13/state',
    purpose: 'old node/run/pairing credential material frozen for B0; isolated test identity only',
    baseline_commit: BASELINE_COMMIT,
    identity: IDENTITY,
    domains: Object.fromEntries(Object.entries(DOMAINS).map(([kind, domain]) => [kind, {
      prefixText: domain.prefix,
      prefixHex: domainBytes(kind).toString('hex'),
      storedIn: domain.storedIn,
      ...(domain.storage ? { storage: domain.storage } : {})
    }])),
    credentials: {
      node: {
        nodeId: CREDENTIALS.node.nodeId,
        displayName: CREDENTIALS.node.displayName,
        role: CREDENTIALS.node.role,
        plaintextToken: CREDENTIALS.node.plaintextToken,
        digestHex: credentialDigest.node
      },
      run: { ...CREDENTIALS.run, digestHex: credentialDigest.run },
      pairing: { code: CREDENTIALS.pairing.code, digestHex: credentialDigest.pairing }
    },
    recompute: {
      formula: 'sha256(domainPrefixHex bytes || utf8(plaintext))',
      note: 'digestHex values are the old ones; a LOOM-domain recompute must differ'
    }
  }
}

function expectations () {
  return [
    {
      id: 'old-state-store',
      sample: 'rovai.sqlite + rovai.sqlite-wal',
      category: 'old_database_rejected',
      expectation_after_hard_cut: 'a LOOM build must not adopt this store: no migration, dual read or table alias over rovai_data_contract; the old files stay as they are and the user starts on a fresh loom store',
      shared_with: 'B5.1 本机状态/启动'
    },
    {
      id: 'uncheckpointed-wal',
      sample: 'rovai.sqlite-wal',
      category: 'old_wal_not_replayed',
      expectation_after_hard_cut: 'the newest rows that exist only in these WAL frames must not be recovered into a LOOM store; no checkpoint or rename bridges the two contracts',
      shared_with: 'B5.1 本机状态/启动'
    },
    {
      id: 'node-token-digest',
      sample: 'execution_node.token_digest',
      category: 'repair_node',
      expectation_after_hard_cut: 'a rovai-node-v1 digest cannot authenticate a node after the cut; the desktop node must pair again and store a LOOM-domain digest',
      shared_with: 'B5.3 节点与浏览器身份'
    },
    {
      id: 'run-token-digest',
      sample: 'node_run_credential.token_digest',
      category: 'rerun_required',
      expectation_after_hard_cut: 'a rovai-node-run-v1 digest cannot authorise a run after the cut; the dispatch is re-issued instead of resumed',
      shared_with: 'B5.3 节点与浏览器身份'
    },
    {
      id: 'pairing-digest',
      sample: 'node-tokens.json#credentials.pairing',
      category: 'pairing_redone',
      expectation_after_hard_cut: 'a rovai-node-pairing-v1 code digest cannot redeem a LOOM pairing; the operator pairs again',
      shared_with: 'B5.3 节点与浏览器身份'
    }
  ]
}

const FILE_ROLES = {
  'node-tokens.json': 'old_credential_sample'
}
const GENERATED_FILE_ROLES = {
  'rovai.sqlite': 'old_state_database',
  'rovai.sqlite-wal': 'old_state_uncheckpointed_wal',
  'rovai.sqlite-shm': 'old_state_wal_index'
}

function fixtureManifest (measurement, sqliteVersion, generatedAt) {
  // Drop every value that changes between two runs of the generator: sqlite
  // file sizes, WAL checkpoint counters and WAL salts are encoding details, not
  // the state this fixture freezes.
  const state = { ...measurement.state }
  delete state.bytes
  const wal = { ...measurement.wal, shm: { ...measurement.wal.shm } }
  delete wal.bytes
  delete wal.shm.salts
  return {
    fixture: 'hard-cut-e13',
    batch: 'B0',
    worker: 'state-and-node-samples',
    baseline_commit: BASELINE_COMMIT,
    generated_at: generatedAt,
    generated_by: {
      method: 'generated by the fixture generator in scripts/lib/hard-cut-state.test.mjs',
      command: 'HARD_CUT_E13_REWRITE=1 node --test scripts/lib/hard-cut-state.test.mjs',
      node: process.version,
      sqlite: sqliteVersion,
      platform: `${process.platform}-${process.arch}`,
      source_of_truth: 'the DDL, contract marker, digest domains and node tables are copied from the baseline source instead of being invented here',
      not_produced_by: 'no production binary, Host, Electron userData or real account was run to obtain this sample',
      timestamps: `all timestamps are fixed literals (${STAMP_BASE} / ${STAMP_WAL}); they are not copied from a real install`
    },
    fixture_scope: {
      kind: 'minimal_honest_subset',
      materialization: 'generated_at_runtime',
      is_real_user_database: false,
      included: [
        'schema_migration receipts 1..243',
        'rovai_data_contract marker at the baseline contract (v1.72 / projection 187 / activity-v4)',
        'execution_node with one local and one remote row (migration 225 plus 239 columns)',
        'execution_node_cli with the migration 231 installation columns',
        'node_dispatch / node_dispatch_output for one running run',
        'node_run_credential holding an old rovai-node-run-v1 digest',
        'uncheckpointed WAL frames carrying the newest rows, plus the matching WAL index'
      ],
      excluded: [
        'the remaining Core tables of a real rovai.sqlite (threads, camps, messages, memory, Loom rows)',
        'browser profile state (auth, device, editing recovery, tab recovery) — sibling B0 samples',
        'feishu rovaiAction cards, dingtalk rovai.v1. action ids, structured clipboard HTML and installers — sibling B0 samples',
        'real row history, row ids, applied_at values and the receipt gaps of an actual install',
        'any real credential, account, node or path outside the fixture identity',
        'the sqlite/wal/shm bytes themselves: the project forbids committing runtime databases, so they are rebuilt per test run'
      ],
      why: 'a complete production database needs a running baseline binary; this sample freezes the exact state the B5 hard cut must refuse without pretending to be a user backup, and without checking a runtime database into git'
    },
    identity: IDENTITY,
    // Committed text samples only. `manifest.json` cannot hash itself; the
    // directory contents are checked against COMMITTED_FILES by the tests.
    committed_files: Object.entries(FILE_ROLES).map(([name, role]) => ({
      path: name,
      bytes: statSync(join(STATE_DIR, name)).size,
      sha256: sha256File(join(STATE_DIR, name)),
      role
    })),
    generated_at_runtime: {
      files: Object.entries(GENERATED_FILE_ROLES).map(([path, role]) => ({ path, role })),
      location: 'a fresh OS temp directory (mkdtemp) per test process; nothing is written into scripts/fixtures/hard-cut-e13/state',
      command: 'node --test scripts/lib/hard-cut-state.test.mjs',
      fixed: [
        'the old DDL, indexes and digest CHECK constraints',
        'the rovai_data_contract marker values',
        'schema_migration receipts 1..243',
        'every node/cli/dispatch/output/run-credential row',
        'WAL frame count, WAL index version/magic and the fact that it is uncheckpointed',
        'the database-file-only snapshot versus the database-plus-WAL state',
        'the node/run/pairing digest domains and the absence of plaintext secrets'
      ],
      volatile: [
        'rovai.sqlite / rovai.sqlite-wal / rovai.sqlite-shm byte sizes and sha256',
        'WAL salt bytes, frame checksums and shared-memory salt copy',
        'sqlite header change counters and page allocation',
        'generated_at in this manifest'
      ],
      hash_policy: 'no committed byte size or sha256 is claimed for the generated sqlite files; the tests regenerate them and compare structure and row content instead'
    },
    state,
    wal,
    credentials: {
      sample: 'node-tokens.json',
      sampleSha256: sha256File(join(STATE_DIR, 'node-tokens.json')),
      domains: Object.fromEntries(Object.entries(DOMAINS).map(([kind, domain]) => [kind, {
        prefixHex: domainBytes(kind).toString('hex'),
        storedIn: domain.storedIn
      }])),
      digests: credentialDigest
    },
    expectations: expectations(),
    negative_acceptance: {
      asserted_here: false,
      reason: 'B0 proves the old sample is readable, complete and structurally frozen; proving that a LOOM build refuses it belongs to B5 and B7'
    },
    regenerate: {
      command: 'HARD_CUT_E13_REWRITE=1 node --test scripts/lib/hard-cut-state.test.mjs',
      effect: 'regenerates the sample in a temp directory, rewrites node-tokens.json and this manifest from it; the sqlite/wal/shm files are never written to the repository',
      repin: 'after regenerating, paste the new manifest sha256 and byte size into FROZEN_MANIFEST_SHA256 / FROZEN_MANIFEST_BYTES in the test so the manifest is re-pinned on purpose',
      not_byte_identical: 'SQLite WAL salts and header counters are random, so two generated samples have different file hashes while encoding the same state; that is why only the state is frozen'
    }
  }
}

function writeFixtureManifest () {
  // Build the sample first: the manifest describes state that exists at test
  // time, and no sqlite file is copied into the repository.
  const generated = generateStateSample()
  try {
    writeFileSync(join(STATE_DIR, 'node-tokens.json'), `${JSON.stringify(credentialSample(), null, 2)}\n`)
    const measurement = measureSample(generated.directory)
    const manifest = fixtureManifest(measurement, generated.sqliteVersion, new Date().toISOString())
    writeFileSync(MANIFEST_PATH, `${JSON.stringify(manifest, null, 2)}\n`)
    const bytes = readFileSync(MANIFEST_PATH)
    return { manifest, manifestPin: { sha256: digest(bytes), bytes: bytes.length } }
  } finally {
    rmSync(generated.directory, { recursive: true, force: true })
  }
}

let frozen
function readFixture () {
  if (frozen) return frozen
  if (process.env.HARD_CUT_E13_REWRITE === '1') {
    const { manifestPin } = writeFixtureManifest()
    process.stdout.write(`[hard-cut-e13] manifest rewritten from a runtime sample; re-pin manifest: `
      + `FROZEN_MANIFEST_SHA256 = '${manifestPin.sha256}', FROZEN_MANIFEST_BYTES = ${manifestPin.bytes}\n`)
  }
  const manifest = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'))
  const tokens = JSON.parse(readFileSync(join(STATE_DIR, 'node-tokens.json'), 'utf8'))
  // The old store is materialised here, on every run. It is never read from a
  // committed file and never written back into the repository.
  const generated = generateStateSample()
  frozen = { manifest, tokens, stateDir: generated.directory, sqliteVersion: generated.sqliteVersion }
  process.once('exit', () => rmSync(frozen.stateDir, { recursive: true, force: true }))
  return frozen
}

test('B0: the fixture directory is text-only and no runtime database is committed', () => {
  const { manifest, stateDir } = readFixture()
  assert.equal(manifest.fixture, 'hard-cut-e13')
  assert.equal(manifest.batch, 'B0')
  assert.equal(manifest.baseline_commit, BASELINE_COMMIT)
  assert.deepEqual(readdirSync(STATE_DIR).sort(), [...COMMITTED_FILES].sort(),
    'the fixture directory may hold only the committed text samples')
  assert.equal(readdirSync(STATE_DIR).some(name => SQLITE_STATE_FILE_PATTERN.test(name)), false,
    'sqlite/wal/shm files must never be committed (project red line)')
  assert.deepEqual(manifest.committed_files.map(file => file.path), ['node-tokens.json'])
  for (const file of manifest.committed_files) {
    const path = join(STATE_DIR, file.path)
    assert.equal(statSync(path).size, file.bytes, `${file.path} changed size`)
    assert.equal(sha256File(path), file.sha256, `${file.path} changed bytes`)
    assert.match(file.sha256, DIGEST_PATTERN)
    assert.ok(file.role, `${file.path} needs a role in the manifest`)
  }
  assert.equal(manifest.files, undefined, 'the manifest must not claim committed sqlite bytes')
  assert.deepEqual(manifest.generated_at_runtime.files.map(file => file.path), STATE_FILES)
  for (const file of manifest.generated_at_runtime.files) {
    assert.equal('bytes' in file || 'sha256' in file, false,
      `${file.path} must not carry a fixed byte size or hash`)
    assert.ok(file.role, `${file.path} needs a generated role`)
  }
  // The generated sample exists, lives outside the repo, and keeps a non-empty WAL.
  assert.equal(stateDir.startsWith(STATE_DIR), false, 'the runtime sample must not live in the repository')
  for (const name of STATE_FILES) {
    assert.ok(statSync(join(stateDir, name)).size > 0, `${name} must be generated`)
  }
  assert.ok(statSync(join(stateDir, 'rovai.sqlite-wal')).size > 0,
    'the generated sample must keep a non-empty WAL')
})

test('B0: the old store still reads through scripts/lib/sqlite.mjs with its old data contract', () => {
  const { manifest, stateDir } = readFixture()
  const copy = copyStateFiles(stateDir)
  try {
    const databasePath = join(copy, 'rovai.sqlite')
    const marker = querySqliteRows(databasePath, `SELECT contract_version, projection_schema_version,
        classifier_version, reset_reason, created_at, updated_at
      FROM rovai_data_contract WHERE singleton = 1`)[0]
    assert.equal(marker.contract_version, CONTRACT.contractVersion)
    assert.equal(marker.projection_schema_version, CONTRACT.projectionSchema)
    assert.equal(marker.classifier_version, CONTRACT.classifierVersion)
    assert.equal(marker.reset_reason, null)
    assert.equal(querySqliteScalar(databasePath, 'SELECT MAX(version) FROM schema_migration'), LAST_MIGRATION)
    const tables = querySqliteRows(databasePath,
      "SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name").map(row => row.name)
    assert.deepEqual(tables, manifest.state.tables)
    assert.ok(tables.includes('rovai_data_contract'), 'the frozen store keeps the old table name')
    assert.equal(manifest.state.integrity, 'ok')
    assert.deepEqual(querySqliteRows(databasePath, 'PRAGMA foreign_key_check'), [],
      'the frozen rows must satisfy the old foreign keys')
    // The shapes the old store itself re-checks on reopen: migration 239's
    // device session columns and migration 226's run credential table.
    const nodeColumns = querySqliteRows(databasePath,
      "SELECT name, type FROM pragma_table_info('execution_node')")
    for (const column of ['session_opened_at', 'session_closed_at', 'session_socket_id']) {
      assert.equal(nodeColumns.find(entry => entry.name === column)?.type, 'TEXT',
        `execution_node must keep the migration 239 column ${column}`)
    }
    const credentialSchema = querySqliteScalar(databasePath,
      "SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'node_run_credential'")
    for (const token of ['token_digest TEXT PRIMARY KEY', 'member_id TEXT', 'mission_id TEXT',
      'revoked_at TEXT', 'REFERENCES node_dispatch(run_id, attempt)']) {
      assert.ok(credentialSchema.includes(token), `node_run_credential lost "${token}"`)
    }
  } finally {
    rmSync(copy, { recursive: true, force: true })
  }
})

test('B0: the generated WAL is not checkpointed and carries the newest state', () => {
  const { manifest, stateDir } = readFixture()
  const walBytes = readFileSync(join(stateDir, 'rovai.sqlite-wal'))
  const wal = readWalBytes(walBytes)
  const shm = readShmBytes(readFileSync(join(stateDir, 'rovai.sqlite-shm')))
  assert.equal(manifest.wal.checkpointed, false)
  assert.ok(wal.frames > 0, 'the WAL must hold frames')
  assert.ok(WAL_MAGICS.has(wal.magicValue), 'the WAL header magic must be a SQLite WAL magic')
  assert.equal(wal.version, WAL_INDEX_VERSION)
  assert.equal(wal.pageSize, PAGE_SIZE)
  assert.equal(wal.frames, manifest.wal.frames)
  assert.equal(walBytes.length, 32 + wal.frames * (PAGE_SIZE + 24))
  assert.equal(shm.bytes, 32768)
  if (shm.littleEndian) {
    assert.equal(shm.indexVersion, WAL_INDEX_VERSION)
    assert.equal(shm.initialized, true)
    assert.equal(shm.pageSize, wal.pageSize)
    assert.equal(shm.frames, wal.frames, 'the WAL index describes exactly the generated frames')
    assert.equal(shm.salts, wal.salts, 'the WAL index belongs to this WAL')
  }
  assert.equal(manifest.wal.shm.frames, shm.frames)
  assert.equal(manifest.state.pageSize, PAGE_SIZE)
  assert.ok(manifest.state.pageCount > 0)

  // Read a copy with the WAL present, then a copy of the database file alone:
  // the difference is exactly the state that only the WAL holds.
  const withWal = copyStateFiles(stateDir)
  const mainOnly = copyStateFiles(stateDir, { databaseOnly: true })
  try {
    const count = (path, sql) => withReadOnlyDatabase(path, database => database.prepare(sql).get().count)
    const current = withReadOnlyDatabase(join(withWal, 'rovai.sqlite'), database => ({
      updatedAt: database.prepare('SELECT updated_at FROM rovai_data_contract WHERE singleton = 1').get().updated_at,
      nodes: database.prepare('SELECT COUNT(*) AS count FROM execution_node').get().count,
      credentials: database.prepare('SELECT COUNT(*) AS count FROM node_run_credential').get().count
    }))
    const mainPath = join(mainOnly, 'rovai.sqlite')
    const stale = {
      contractUpdatedAt: withReadOnlyDatabase(mainPath, database =>
        database.prepare('SELECT updated_at FROM rovai_data_contract WHERE singleton = 1').get().updated_at),
      nodes: count(mainPath, 'SELECT COUNT(*) AS count FROM execution_node'),
      clis: count(mainPath, 'SELECT COUNT(*) AS count FROM execution_node_cli'),
      dispatches: count(mainPath, 'SELECT COUNT(*) AS count FROM node_dispatch'),
      outputs: count(mainPath, 'SELECT COUNT(*) AS count FROM node_dispatch_output'),
      runCredentials: count(mainPath, 'SELECT COUNT(*) AS count FROM node_run_credential')
    }
    assert.equal(current.updatedAt, STAMP_WAL)
    assert.equal(stale.contractUpdatedAt, STAMP_BASE, 'the database file alone is the older checkpointed snapshot')
    assert.equal(current.nodes, stale.nodes + 1)
    assert.equal(current.credentials, stale.runCredentials + 1)
    assert.deepEqual(stale, manifest.wal.mainOnlyState)
  } finally {
    rmSync(withWal, { recursive: true, force: true })
    rmSync(mainOnly, { recursive: true, force: true })
  }
})

test('B0: node, run and pairing samples keep the old digest domains and storage shape', () => {
  const { manifest, tokens, stateDir } = readFixture()
  assert.deepEqual(semanticSnapshot(measureSample(stateDir)), semanticSnapshotFromManifest(manifest))
  assert.equal(tokens.baseline_commit, BASELINE_COMMIT)
  assert.equal(tokens.identity.kind, 'isolated_test_identity')
  assert.equal(tokens.fixture, 'hard-cut-e13/state')

  // The domain prefixes are byte-frozen, so an old digest can be reproduced
  // exactly and a new domain can be told apart from it.
  for (const [kind, domain] of Object.entries(DOMAINS)) {
    const frozenDomain = tokens.domains[kind]
    const expectedHex = Buffer.from(domain.prefix, 'latin1').toString('hex')
    assert.equal(frozenDomain.prefixHex, expectedHex, `${kind} domain prefix bytes changed`)
    assert.equal(Buffer.from(frozenDomain.prefixHex, 'hex').toString('latin1'), domain.prefix)
    assert.equal(frozenDomain.prefixHex.endsWith('00'), true, 'the old domain ends with a NUL byte')
    assert.equal(manifest.credentials.domains[kind].prefixHex, expectedHex)
  }

  const nodeDigest = keyedDigest('node', tokens.credentials.node.plaintextToken)
  const runDigest = keyedDigest('run', tokens.credentials.run.plaintextToken)
  const pairingDigest = keyedDigest('pairing', tokens.credentials.pairing.code)
  assert.equal(tokens.credentials.node.digestHex, nodeDigest)
  assert.equal(tokens.credentials.run.digestHex, runDigest)
  assert.equal(tokens.credentials.pairing.digestHex, pairingDigest)
  assert.deepEqual(manifest.credentials.digests,
    { node: nodeDigest, run: runDigest, pairing: pairingDigest })
  assert.equal(manifest.credentials.sampleSha256, sha256File(join(STATE_DIR, 'node-tokens.json')))

  // Every stored digest is one of the frozen old-domain digests, so the sample
  // cannot contain a digest from a domain we did not freeze.
  const storedNodeDigests = manifest.state.nodes.map(node => node.tokenDigest).filter(Boolean)
  assert.deepEqual(storedNodeDigests, [nodeDigest])
  assert.deepEqual(manifest.state.runCredentials.map(row => row.digestHex), [runDigest])
  for (const stored of [...storedNodeDigests, ...manifest.state.runCredentials.map(row => row.digestHex)]) {
    assert.match(stored, DIGEST_PATTERN, 'the old store keeps only 64-hex digests')
  }
  assert.deepEqual(manifest.state.digestConstraints,
    { execution_node: true, node_run_credential: true },
    'both tables must keep the old 64-hex digest CHECK constraint')

  // The old hub stores digests only. The plaintext node/run tokens and the
  // pairing code must not appear anywhere in the generated bytes, and the
  // pairing digest itself is ephemeral so it is not persisted either.
  const frozenBytes = STATE_FILES.map(name => readFileSync(join(stateDir, name)))
  for (const secret of [tokens.credentials.node.plaintextToken,
    tokens.credentials.run.plaintextToken, tokens.credentials.pairing.code]) {
    for (const [index, bytes] of frozenBytes.entries()) {
      assert.equal(containsAscii(bytes, secret),
        false, `plaintext material leaked into ${STATE_FILES[index]}`)
    }
  }
  for (const [index, bytes] of frozenBytes.entries()) {
    assert.equal(containsAscii(bytes, pairingDigest), false,
      `the ephemeral pairing digest must not be persisted (${STATE_FILES[index]})`)
  }

  // Node/run/pairing samples describe the same isolated identity.
  assert.equal(tokens.credentials.node.nodeId, IDENTITY.remote_node_id)
  assert.equal(tokens.credentials.run.nodeId, IDENTITY.remote_node_id)
  assert.equal(tokens.credentials.run.runId, IDENTITY.run_id)
  assert.equal(tokens.credentials.run.memberId, IDENTITY.member_id)
  assert.deepEqual(manifest.state.nodes.map(node => node.nodeId),
    [IDENTITY.local_node_id, IDENTITY.remote_node_id])
  assert.equal(manifest.state.nodes.find(node => node.role === 'remote').revokedAt, null)
  assert.equal(manifest.state.dispatches[0].status, CREDENTIALS.run.dispatchStatus)
})

test('B0: the manifest declares what the hard cut must refuse, without asserting it here', () => {
  const { manifest } = readFixture()
  assert.equal(manifest.negative_acceptance.asserted_here, false)
  assert.equal(manifest.fixture_scope.kind, 'minimal_honest_subset')
  assert.equal(manifest.fixture_scope.materialization, 'generated_at_runtime')
  assert.equal(manifest.fixture_scope.is_real_user_database, false)
  assert.ok(manifest.fixture_scope.excluded.some(entry => entry.includes('browser profile')))
  assert.ok(manifest.fixture_scope.excluded.some(entry => entry.includes('sqlite')))
  assert.ok(manifest.fixture_scope.why.length > 0)
  assert.match(manifest.generated_by.not_produced_by, /no production binary/u)
  assert.match(manifest.regenerate.command, /HARD_CUT_E13_REWRITE=1/u)
  assert.ok(manifest.generated_at_runtime.volatile.some(entry => entry.includes('sha256')),
    'the manifest must say which values are not fixed')
  assert.match(manifest.generated_at_runtime.hash_policy, /no committed byte size or sha256/u)
  assert.deepEqual(new Set(manifest.expectations.map(entry => entry.category)), ALLOWED_EXPECTATIONS)
  assert.equal(new Set(manifest.expectations.map(entry => entry.id)).size, manifest.expectations.length)
  for (const entry of manifest.expectations) {
    assert.ok(ALLOWED_EXPECTATIONS.has(entry.category), `${entry.id} has an unknown category`)
    assert.ok(entry.sample.length > 0 && entry.expectation_after_hard_cut.length > 0)
    assert.match(entry.shared_with, /^B5\.[0-9]/u, `${entry.id} must name the batch that proves it`)
  }
})

test('B0: the generator produces exactly the state the manifest describes', () => {
  const { manifest } = readFixture()
  const generated = generateStateSample()
  try {
    const fresh = measureSample(generated.directory)
    assert.equal(fresh.wal.checkpointed, false)
    assert.ok(fresh.wal.frames > 0)
    assert.deepEqual(semanticSnapshot(fresh), semanticSnapshotFromManifest(manifest))
    assert.deepEqual(fresh.state.runCredentials.map(row => row.digestHex), [credentialDigest.run])
    assert.deepEqual(fresh.state.nodes.map(node => node.tokenDigest).filter(Boolean), [credentialDigest.node])
    assert.deepEqual(fresh.wal.mainOnlyState.contractUpdatedAt, STAMP_BASE)
    // A second generation is a different encoding of the same state: its
    // hashes are not recorded anywhere, which is why only structure is frozen.
    assert.equal(manifest.generated_at_runtime.files.some(file => 'sha256' in file), false)
  } finally {
    rmSync(generated.directory, { recursive: true, force: true })
  }
})

test('B0: the committed manifest is itself pinned against silent re-freezing', t => {
  const bytes = readFileSync(MANIFEST_PATH)
  const actual = digest(bytes)
  if (process.env.HARD_CUT_E13_REWRITE === '1') {
    t.diagnostic(`re-pin manifest: FROZEN_MANIFEST_SHA256 = '${actual}', FROZEN_MANIFEST_BYTES = ${bytes.length}`)
    return
  }
  assert.equal(bytes.length, FROZEN_MANIFEST_BYTES, 'the committed manifest changed size')
  assert.equal(actual, FROZEN_MANIFEST_SHA256, 'the committed manifest was re-frozen without re-pinning')
})

test('B0: verifying the sample never mutates the committed text or the runtime sample', () => {
  const { manifest, stateDir } = readFixture()
  const generatedBefore = new Map(STATE_FILES.map(name => [name, sha256File(join(stateDir, name))]))
  measureSample(stateDir)
  for (const [name, before] of generatedBefore) {
    assert.equal(sha256File(join(stateDir, name)), before,
      `${name} was written during verification`)
  }
  for (const file of manifest.committed_files) {
    assert.equal(sha256File(join(STATE_DIR, file.path)), file.sha256,
      `${file.path} was written during verification`)
  }
})
