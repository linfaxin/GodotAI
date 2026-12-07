import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createStaticServer } from '../apps/playground/scripts/serve.mjs';
import { PlaytestArchive, MAX_PLAYTEST_FILE_BYTES, playtestDigest, playtestRuntimeAssets } from '../packages/engine/dist/playtest/archive.js';
import { playtestJSON } from '../packages/engine/dist/playtest/game.js';
import { adaptPlaytestDatabase } from './playtest-sqlite.mjs';

const idPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const hashPattern = /^[a-f0-9]{64}$/;
const uploadLimit = 24 * 1024 * 1024;
const inboxLimit = 256 * 1024 * 1024;
const entryLimit = 2000;
const playerProject = playtestJSON({ purpose: 'playtest-feedback' });

function trustedOrigin(value) {
  const url = new URL(value);
  if (url.origin !== value || url.protocol !== 'https:'
    && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))
    throw Error('Use an HTTPS origin or loopback HTTP origin');
  return url.origin;
}

async function readAsset(root, name, sha256, byteLength) {
  const filename = path.join(root, name);
  if ((await stat(filename)).size > MAX_PLAYTEST_FILE_BYTES) throw Error('Published asset exceeds the budget for ' + name);
  const bytes = await readFile(filename);
  if (bytes.length > MAX_PLAYTEST_FILE_BYTES || byteLength !== undefined && bytes.length !== byteLength
    || await playtestDigest(bytes) !== sha256) throw Error('Published asset differs for ' + name);
  return { path: name, bytes, sha256 };
}

function respond(response, status, body) {
  response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(body));
}

async function receive(request) {
  const declared = Number(request.headers['content-length'] ?? 0);
  if (!Number.isSafeInteger(declared) || declared < 0 || declared > uploadLimit)
    throw Object.assign(Error('Feedback exceeds the upload limit'), { status: 413 });
  let size = 0;
  const chunks = [];
  // Leave the request open long enough to deliver a 413 instead of resetting the connection.
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > uploadLimit) throw Object.assign(Error('Feedback exceeds the upload limit'), { status: 413 });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

async function openFeedback(bytes, inspect) {
  const scratch = await mkdtemp(path.join(os.tmpdir(), 'godotai-feedback-'));
  const filename = path.join(scratch, 'feedback.sqlite');
  let db;
  try {
    await writeFile(filename, bytes, { flag: 'wx', mode: 0o600 });
    db = new DatabaseSync(filename);
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON;');
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type IN ('trigger','view') OR sql LIKE 'CREATE VIRTUAL TABLE%' LIMIT 1").get())
      throw Error('Unexpected feedback database objects');
    const result = await inspect(PlaytestArchive.open(adaptPlaytestDatabase(db)));
    db.close();
    db = undefined;
    return result === undefined ? await readFile(filename) : result;
  } finally {
    try { db?.close(); } finally { await rm(scratch, { recursive: true, force: true }); }
  }
}

/** Store only evidence; rebuild a portable archive from the deployment's immutable assets on request. */
export async function createPlaytestFeedbackServer({ playerDir, previewDir, inboxDir, publicOrigin, editorOrigin, authorToken }) {
  if (typeof authorToken !== 'string' || !/^[!-~]{24,512}$/.test(authorToken))
    throw Error('Set a private feedback author token of 24–512 printable non-space ASCII characters');
  const playerOrigin = trustedOrigin(publicOrigin);
  const allowedEditor = editorOrigin ? trustedOrigin(editorOrigin) : playerOrigin;
  const token = createHash('sha256').update('Bearer ' + authorToken).digest();
  const player = await realpath(playerDir);
  const preview = await realpath(previewDir);
  await mkdir(inboxDir, { recursive: true, mode: 0o700 });
  const inbox = await realpath(inboxDir);
  if ([player, preview].some(root => { const relative = path.relative(root, inbox);
    return !relative || relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
  }))
    throw Error('Keep the feedback inbox outside both static directories');
  const launch = JSON.parse(await readFile(path.join(player, 'launch.json'), 'utf8'));
  if (launch.version !== 1 || !launch.onlineFeedback?.contract
    || !['descriptorHash', 'candidateId', 'buildKey', 'artifactId', 'releaseId'].every(key => hashPattern.test(launch[key]))
    || !Array.isArray(launch.packs) || !launch.packs.length || launch.packs.length > 512
    || launch.packs.some(value => !hashPattern.test(value)) || new Set(launch.packs).size !== launch.packs.length)
    throw Error('Expected a player packaged with --online-feedback');
  const descriptor = await readAsset(preview, 'engine-release.json', launch.descriptorHash);
  const manifest = await readAsset(preview, 'manifest.json', launch.candidateId);
  const assets = [descriptor, manifest];
  let assetBytes = descriptor.bytes.length + manifest.bytes.length;
  const runtime = playtestRuntimeAssets(JSON.parse(new TextDecoder().decode(descriptor.bytes)),
    JSON.parse(new TextDecoder().decode(manifest.bytes)));
  for (const { root, path: name, sha256, bytes } of [
    ...runtime.map(asset => ({ ...asset, root: preview })),
    ...launch.packs.map(sha256 => ({ path: 'packs/' + sha256 + '.pck', sha256, root: player })),
  ]) {
    const asset = await readAsset(root, name, sha256, bytes);
    assetBytes += asset.bytes.length;
    if (assetBytes > MAX_PLAYTEST_FILE_BYTES - uploadLimit - 2 * 1024 * 1024)
      throw Error('Published assets leave insufficient space for a portable feedback archive');
    assets.push(asset);
  }
  const deployment = createHash('sha256').update(playtestJSON({ ...launch, previewBase: null })).digest('hex');
  const matches = header => ['releaseId', 'descriptorHash', 'candidateId', 'buildKey', 'artifactId', 'sourceRevision']
    .every(key => header[key] === launch[key]) && playtestJSON(header.packs) === playtestJSON(launch.packs)
    && playtestJSON(header.compiled) === playtestJSON(launch.compiled)
    && playtestJSON(header.artifactSet ?? null) === playtestJSON(launch.artifactSet ?? null)
    && playtestJSON(header.contract) === playtestJSON(launch.onlineFeedback.contract);

  const db = new DatabaseSync(path.join(inbox, 'feedback.sqlite'));
  try {
    db.exec(`PRAGMA trusted_schema=OFF;
      PRAGMA journal_mode=WAL;
      PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS feedback (
        id TEXT PRIMARY KEY, created_at TEXT NOT NULL, build_key TEXT NOT NULL,
        artifact_id TEXT NOT NULL, deployment TEXT NOT NULL, frame_id TEXT NOT NULL, step INTEGER NOT NULL,
        message TEXT NOT NULL, sha256 TEXT NOT NULL, clip BLOB NOT NULL
      );`);
    const list = db.prepare(`SELECT rowid, id, created_at AS createdAt, build_key AS buildKey, artifact_id AS artifactId,
        frame_id AS frameId, step, message, length(clip) AS bytes
        FROM feedback WHERE deployment=? AND (? IS NULL OR rowid < ?) ORDER BY rowid DESC LIMIT 101`);
    const previous = db.prepare('SELECT sha256 FROM feedback WHERE id=?');
    const clip = db.prepare('SELECT clip FROM feedback WHERE id=? AND deployment=?');
    const totals = db.prepare('SELECT count(*) AS entries, coalesce(sum(length(clip)), 0) AS bytes FROM feedback');
    const insert = db.prepare('INSERT INTO feedback VALUES (?,?,?,?,?,?,?,?,?,?)');
    const save = (id, target, message, digest, bytes) => {
      db.exec('BEGIN IMMEDIATE;');
      try {
        const saved = previous.get(id);
        if (saved && saved.sha256 !== digest) throw Object.assign(Error('Feedback ID already exists'), { status: 409 });
        if (!saved) {
          const usage = totals.get();
          if (usage.entries >= entryLimit || usage.bytes + bytes.length > inboxLimit)
            throw Object.assign(Error('Feedback inbox is full'), { status: 507 });
          insert.run(id, new Date().toISOString(), launch.buildKey, launch.artifactId, deployment, target.frameId, target.step, message, digest, bytes);
        }
        db.exec('COMMIT;');
      } catch (error) { db.exec('ROLLBACK;'); throw error; }
    };

    const staticPlayer = createStaticServer(player).listeners('request')[0];
    let active = 0;
    const server = createServer(async (request, response) => {
      let url;
      try { url = new URL(request.url, playerOrigin); }
      catch { return respond(response, 400, { error: 'Invalid request path' }); }
      if (!url.pathname.startsWith('/api/feedback')) return staticPlayer(request, response);
      const match = /^\/api\/feedback\/([^/.]+)(\.godotrecord)?$/.exec(url.pathname);
      const id = match && idPattern.test(match[1]) ? match[1] : null;
      const atList = url.pathname === '/api/feedback';
      if (request.headers.origin === allowedEditor) {
        response.setHeader('Access-Control-Allow-Origin', allowedEditor);
        response.setHeader('Vary', 'Origin');
      }
      if (request.method === 'OPTIONS' && request.headers.origin === allowedEditor) {
        response.writeHead(204, { 'Access-Control-Allow-Methods': 'GET', 'Access-Control-Allow-Headers': 'Authorization' }).end();
        return;
      }
      if (request.method === 'GET') {
        const supplied = createHash('sha256').update(request.headers.authorization ?? '').digest();
        if (!timingSafeEqual(supplied, token)) return respond(response, 401, { error: 'Author access required' });
        if (atList) {
          const raw = url.searchParams.get('before');
          const before = raw === null ? null : Number(raw);
          if (before !== null && (!/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(before)))
            return respond(response, 400, { error: 'Invalid feedback cursor' });
          const rows = list.all(deployment, before, before);
          const items = rows.slice(0, 100).map(({ rowid: _rowid, ...item }) => item);
          return respond(response, 200, { items, nextBefore: rows.length > 100 ? rows[99].rowid : null });
        }
        if (!id || !match[2]) return respond(response, 404, { error: 'Feedback not found' });
      } else if (request.method === 'PUT') {
        if (!id || match[2]) return respond(response, 404, { error: 'Feedback not found' });
        if (request.headers.origin !== playerOrigin) return respond(response, 403, { error: 'A same-origin player is required' });
        if (request.headers['content-type'] !== 'application/octet-stream')
          return respond(response, 415, { error: 'Expected a binary feedback reference' });
      } else return respond(response, 405, { error: 'Method unavailable' });
      if (active >= 4) return respond(response, 503, { error: 'Feedback inbox is busy' });
      active++;
      try {
        if (request.method === 'PUT') {
          const bytes = await receive(request);
          const { target, message } = await openFeedback(bytes, async archive => {
            const target = archive.header.clip?.feedbackTarget;
            const timeline = archive.paths();
            if (!target || target.feedbackId !== id || archive.replayStart !== 0 || target.step !== archive.header.clip.last
              || !matches(archive.header)
              || timeline.length !== 1 || timeline[0].state !== 'complete' || archive.assetEntries().length
              || !archive.project() || playtestJSON(JSON.parse(archive.project())) !== playerProject)
              throw Error('Feedback differs from the published build');
            await archive.validateRecording();
            const note = archive.feedbackById('original', id, target);
            if (note.text.length > 1000) throw Error('Feedback text exceeds the limit');
            return { target, message: note.text };
          });
          save(id, target, message, await playtestDigest(bytes), bytes);
          respond(response, 201, { feedbackId: id, frameId: target.frameId, step: target.step, bytes: bytes.length });
        } else {
          const saved = clip.get(id, deployment);
          if (!saved) return respond(response, 404, { error: 'Feedback not found' });
          const file = await openFeedback(saved.clip, async archive => {
            for (const asset of assets) await archive.addAsset(asset);
            await archive.validatePortable({ assetsAlreadyVerified: true });
          });
          if (file.length > MAX_PLAYTEST_FILE_BYTES) throw Error('Portable feedback archive exceeds its size limit');
          response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store',
            'Content-Length': file.length, 'Content-Disposition': 'attachment; filename="' + id + '.godotrecord"' }).end(file);
        }
      } catch (error) {
        respond(response, error.status ?? (request.method === 'PUT' ? 422 : 500),
          { error: error.status ? error.message : request.method === 'PUT' ? 'Invalid feedback for this build' : 'Unable to open feedback' });
      } finally { active--; }
    });
    server.requestTimeout = 30_000;
    server.once('close', () => db.close());
    return server;
  } catch (error) { db.close(); throw error; }
}
