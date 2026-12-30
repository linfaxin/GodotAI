import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createStaticServer } from '../apps/playground/scripts/serve.mjs';
import { readCandidateAdoption } from '../apps/playground/src/playtest-candidate.ts';
import { PlaytestArchive, MAX_PLAYTEST_FILE_BYTES, playtestDigest, playtestRuntimeAssets } from '../packages/engine/dist/playtest/archive.js';
import { playtestJSON } from '../packages/engine/dist/playtest/game.js';
import { adaptPlaytestDatabase } from './playtest-sqlite.mjs';

const idPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const versionPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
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
  const digest = await playtestDigest(bytes);
  if (bytes.length > MAX_PLAYTEST_FILE_BYTES || byteLength !== undefined && bytes.length !== byteLength
    || sha256 !== undefined && digest !== sha256) throw Error('Published asset differs for ' + name);
  return { path: name, bytes, sha256: digest };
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

function contains(root, file) {
  const relative = path.relative(root, file);
  return !relative || relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

function publishedCompiler(compiled) {
  const { generation: _generation, releaseContext, ...manifest } = compiled;
  const { releaseRoot: _releaseRoot, ...context } = releaseContext ?? {};
  return { ...manifest, releaseContext: context };
}

async function readPublication({ version, player, preview, source }, assetCache) {
  const launch = JSON.parse(await readFile(path.join(player, 'launch.json'), 'utf8'));
  if (launch.version !== 1 || !launch.onlineFeedback?.contract
    || !['descriptorHash', 'candidateId', 'buildKey', 'artifactId', 'releaseId'].every(key => hashPattern.test(launch[key]))
    || !Array.isArray(launch.packs) || !launch.packs.length || launch.packs.length > 512
    || launch.packs.some(value => !hashPattern.test(value)) || new Set(launch.packs).size !== launch.packs.length)
    throw Error('Expected a player packaged with --online-feedback');
  const load = async (root, name, digest, length) => {
    const filename = await realpath(path.join(root, name));
    if (!contains(root, filename)) throw Error('Published asset escapes its directory');
    return readAsset(root, name, digest, length);
  };
  const descriptor = await load(preview, 'engine-release.json', launch.descriptorHash);
  const manifest = await load(preview, 'manifest.json', launch.candidateId);
  const assets = [
    { root: preview, name: descriptor.path, sha256: descriptor.sha256, length: descriptor.bytes.length },
    { root: preview, name: manifest.path, sha256: manifest.sha256, length: manifest.bytes.length },
  ];
  let assetBytes = descriptor.bytes.length + manifest.bytes.length;
  const runtime = playtestRuntimeAssets(JSON.parse(new TextDecoder().decode(descriptor.bytes)),
    JSON.parse(new TextDecoder().decode(manifest.bytes)));
  for (const { root, path: name, sha256, bytes } of [
    ...runtime.map(asset => ({ ...asset, root: preview })),
    ...launch.packs.map(sha256 => ({ path: 'packs/' + sha256 + '.pck', sha256, root: player })),
  ]) {
    const key = path.join(root, name) + ':' + sha256;
    let length = assetCache.get(key);
    if (length === undefined) {
      length = (await load(root, name, sha256, bytes)).bytes.length;
      assetCache.set(key, length);
    }
    if (bytes !== undefined && bytes !== length) throw Error('Published asset length differs for ' + name);
    assetBytes += length;
    if (assetBytes > MAX_PLAYTEST_FILE_BYTES - uploadLimit - 2 * 1024 * 1024)
      throw Error('Published assets leave insufficient space for a portable feedback archive');
    assets.push({ root, name, sha256, length });
  }
  const deployment = createHash('sha256').update(playtestJSON({ ...launch, previewBase: null })).digest('hex');
  const matches = header => ['releaseId', 'descriptorHash', 'candidateId', 'buildKey', 'artifactId', 'sourceRevision']
    .every(key => header[key] === launch[key]) && playtestJSON(header.packs) === playtestJSON(launch.packs)
    && playtestJSON(publishedCompiler(header.compiled)) === playtestJSON(launch.compiled)
    && playtestJSON(header.artifactSet ?? null) === playtestJSON(launch.artifactSet ?? null)
    && playtestJSON(header.contract) === playtestJSON(launch.onlineFeedback.contract);
  let checkpoint;
  if (source) {
    // Published source bytes are pinned verbatim. A loose journal may hold newer commits.
    for (const ext of ['-wal', '-journal']) {
      const info = await stat(source + ext).catch(error => { if (error.code !== 'ENOENT') throw error; });
      if (info?.size) throw Error('Source has a SQLite journal. Stop writing and use recover before publication.');
    }
    const file = await readAsset(path.dirname(source), path.basename(source));
    const adoption = await openFeedback(file.bytes, async archive => {
      if (archive.header.clip || !matches(archive.header)) throw Error('Version archive differs from the published build');
      if (archive.sharedEngine) throw Error('Source requires the local engine cache. Use repack --mode portable before publication.');
      await archive.validatePortable();
      const project = JSON.parse(archive.project());
      if (project.schemaVersion !== 4 || !project.files || typeof project.files !== 'object')
        throw Error('Version archive must contain an editable project');
      const original = await readCandidateAdoption(cursor => archive.observationsAt('original', 0, cursor), archive.header);
      return original && [original.sha256, original.artifactId, original.buildKey].every(value => typeof value === 'string' && hashPattern.test(value))
        ? { buildKey: original.buildKey, artifactId: original.artifactId, sha256: original.sha256,
          ...(typeof original.feedbackId === 'string' && idPattern.test(original.feedbackId) && { feedbackId: original.feedbackId }) } : null;
    });
    checkpoint = { filename: source, sha256: file.sha256, ...(adoption && { adoption }) };
  }
  const prefix = version ? '/versions/' + version + '/' : '/';
  return { version, prefix, deployment, matches, assets, checkpoint, launch,
    serve: createStaticServer(player, { urlPrefix: prefix }).listeners('request')[0] };
}

async function publicationPaths(project, playerDir, previewDir) {
  if (!project) return [{ player: await realpath(playerDir), preview: await realpath(previewDir) }];
  const filename = await realpath(project);
  const config = JSON.parse(await readFile(filename, 'utf8'));
  if (config.version !== 1 || !Array.isArray(config.releases) || !config.releases.length || config.releases.length > 32
    || config.releases.some(item => !item || typeof item.id !== 'string' || !versionPattern.test(item.id)
      || ![item.player, item.preview, item.archive].every(value => typeof value === 'string' && value.length))
    || new Set(config.releases.map(item => item.id)).size !== config.releases.length)
    throw Error('Expected a version 1 project with unique releases and private source archives');
  const localPath = value => realpath(path.resolve(path.dirname(filename), value));
  return Promise.all(config.releases.map(async ({ id, player, preview, archive }) => ({
    version: id, player: await localPath(player), preview: await localPath(preview), source: await localPath(archive),
  })));
}

/** Store only evidence; rebuild a portable archive from the deployment's immutable assets on request. */
export async function createPlaytestFeedbackServer({ project, playerDir, previewDir, inboxDir, publicOrigin, editorOrigin, authorToken }) {
  if (typeof authorToken !== 'string' || !/^[!-~]{24,512}$/.test(authorToken))
    throw Error('Set a private feedback author token of 24–512 printable non-space ASCII characters');
  const playerOrigin = trustedOrigin(publicOrigin);
  const allowedEditor = editorOrigin ? trustedOrigin(editorOrigin) : playerOrigin;
  const token = createHash('sha256').update('Bearer ' + authorToken).digest();
  const paths = await publicationPaths(project, playerDir, previewDir);
  const staticRoots = paths.flatMap(item => [item.player, item.preview]);
  await mkdir(inboxDir, { recursive: true, mode: 0o700 });
  const inbox = await realpath(inboxDir);
  if (staticRoots.some(root => contains(root, inbox) || paths.some(item => item.source && contains(root, item.source))))
    throw Error('Keep the feedback inbox and source archives outside the static directories');
  const assetCache = new Map();
  const releases = [];
  for (const publication of paths) releases.push(await readPublication(publication, assetCache));
  const byDeployment = new Map(releases.map(item => [item.deployment, item]));
  const byVersion = new Map(releases.map(item => [item.version, item]));
  if (byDeployment.size !== releases.length) throw Error('Each project release must pin a different build');

  const db = new DatabaseSync(path.join(inbox, 'feedback.sqlite'));
  try {
    db.exec(`PRAGMA trusted_schema=OFF;
      PRAGMA journal_mode=WAL;
      PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS feedback (
        id TEXT PRIMARY KEY, created_at TEXT NOT NULL, build_key TEXT NOT NULL,
        artifact_id TEXT NOT NULL, deployment TEXT NOT NULL, frame_id TEXT NOT NULL, step INTEGER NOT NULL,
        message TEXT NOT NULL, sha256 TEXT NOT NULL, clip BLOB NOT NULL
      );
      CREATE TABLE IF NOT EXISTS published_versions (
        version TEXT PRIMARY KEY, deployment TEXT NOT NULL, archive_sha256 TEXT NOT NULL
      );`);
    if (project) {
      const existing = db.prepare('SELECT deployment, archive_sha256 FROM published_versions WHERE version=?');
      const register = db.prepare('INSERT INTO published_versions VALUES (?,?,?)');
      db.exec('BEGIN IMMEDIATE;');
      try {
        for (const { version, deployment, checkpoint } of releases) {
          const previous = existing.get(version);
          if (!previous) register.run(version, deployment, checkpoint.sha256);
          else if (previous.deployment !== deployment || previous.archive_sha256 !== checkpoint.sha256)
            throw Error('Published version is already pinned: ' + version);
        }
        db.exec('COMMIT;');
      } catch (error) { db.exec('ROLLBACK;'); throw error; }
    }
    const list = db.prepare(`SELECT rowid, deployment, id, created_at AS createdAt, build_key AS buildKey, artifact_id AS artifactId,
        frame_id AS frameId, step, message, length(clip) AS bytes
        FROM feedback WHERE deployment IN (${releases.map(() => '?').join(',')})
        AND (? IS NULL OR rowid < ?) ORDER BY rowid DESC LIMIT 101`);
    const previous = db.prepare('SELECT sha256, deployment FROM feedback WHERE id=?');
    const clip = db.prepare('SELECT clip, deployment FROM feedback WHERE id=?');
    const feedbackBuild = db.prepare('SELECT deployment FROM feedback WHERE id=?');
    const totals = db.prepare('SELECT count(*) AS entries, coalesce(sum(length(clip)), 0) AS bytes FROM feedback');
    const insert = db.prepare('INSERT INTO feedback VALUES (?,?,?,?,?,?,?,?,?,?)');
    const save = ({ launch, deployment }, id, target, message, digest, bytes) => {
      db.exec('BEGIN IMMEDIATE;');
      try {
        const saved = previous.get(id);
        if (saved && (saved.sha256 !== digest || saved.deployment !== deployment)) throw Object.assign(Error('Feedback ID already exists'), { status: 409 });
        if (!saved) {
          const usage = totals.get();
          if (usage.entries >= entryLimit || usage.bytes + bytes.length > inboxLimit)
            throw Object.assign(Error('Feedback inbox is full'), { status: 507 });
          insert.run(id, new Date().toISOString(), launch.buildKey, launch.artifactId, deployment, target.frameId, target.step, message, digest, bytes);
        }
        db.exec('COMMIT;');
      } catch (error) { db.exec('ROLLBACK;'); throw error; }
    };

    let active = 0;
    const server = createServer(async (request, response) => {
      let url;
      try { url = new URL(request.url, playerOrigin); }
      catch { return respond(response, 400, { error: 'Invalid request path' }); }
      const versionPath = project && /^\/versions\/([^/]+)(\/.*)?$/.exec(url.pathname);
      const publication = byVersion.get(versionPath ? versionPath[1] : undefined);
      const route = versionPath ? versionPath[2] ?? '/' : url.pathname;
      if (!route.startsWith('/api/feedback') && !route.startsWith('/api/releases')) {
        if (project && (url.pathname === '/' || versionPath && !versionPath[2] && publication)) {
          response.writeHead(302, { Location: (publication ?? releases.at(-1)).prefix }).end();
          return;
        }
        if (publication) return publication.serve(request, response);
        return respond(response, 404, { error: 'Version not found' });
      }
      const match = /^\/api\/feedback\/([^/.]+)(\/source\.godotrecord|\.godotrecord)?$/.exec(route);
      const id = match && idPattern.test(match[1]) ? match[1] : null;
      const releaseTarget = /^\/api\/releases\/([^/.]+)\.godotrecord$/.exec(route);
      const atList = route === '/api/feedback';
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
          const rows = list.all(...byDeployment.keys(), before, before);
          const items = rows.slice(0, 100).map(({ rowid: _rowid, deployment, ...item }) => {
            const { version } = byDeployment.get(deployment);
            return { ...item, ...(version && { version }) };
          });
          return respond(response, 200, { items, nextBefore: rows.length > 100 ? rows[99].rowid : null });
        }
        if (route === '/api/releases' && project) {
          return respond(response, 200, { items: releases.map(({ version, launch, checkpoint, prefix }) => ({
            version, playerPath: prefix, buildKey: launch.buildKey, artifactId: launch.artifactId,
            ...(checkpoint.adoption && { adoption: checkpoint.adoption }),
          })) });
        }
        if (!(id && match[2] || releaseTarget)) return respond(response, 404, { error: 'Feedback not found' });
      } else if (request.method === 'PUT') {
        if (!id || match[2] || !publication) return respond(response, 404, { error: 'Feedback not found' });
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
              || !publication.matches(archive.header) || playtestJSON(archive.header.compiled) !== playtestJSON(publication.launch.compiled)
              || timeline.length !== 1 || timeline[0].state !== 'complete' || archive.assetEntries().length
              || !archive.project() || playtestJSON(JSON.parse(archive.project())) !== playerProject)
              throw Error('Feedback differs from the published build');
            await archive.validateRecording();
            const note = archive.feedbackById('original', id, target);
            if (note.text.length > 1000) throw Error('Feedback text exceeds the limit');
            return { target, message: note.text };
          });
          const sha256 = await playtestDigest(bytes);
          save(publication, id, target, message, sha256, bytes);
          const { releaseId, descriptorHash, candidateId, buildKey, artifactId } = publication.launch;
          respond(response, 201, { feedbackId: id, frameId: target.frameId, step: target.step, bytes: bytes.length,
            sha256, deployment: { releaseId, descriptorHash, candidateId, buildKey, artifactId } });
        } else {
          let file, name, metadata;
          if (releaseTarget || match[2] === '/source.godotrecord') {
            const release = releaseTarget ? byVersion.get(releaseTarget[1]) : byDeployment.get(feedbackBuild.get(id)?.deployment);
            const saved = release?.checkpoint;
            if (!saved) return respond(response, 404, { error: 'Project checkpoint not found' });
            file = (await readAsset(path.dirname(saved.filename), path.basename(saved.filename), saved.sha256)).bytes;
            name = release.version;
            metadata = { 'X-Playtest-Artifact': release.launch.artifactId, 'X-Playtest-Build': release.launch.buildKey,
              'X-Playtest-Version': release.version, 'Access-Control-Expose-Headers': 'X-Playtest-Artifact, X-Playtest-Build, X-Playtest-Version' };
          } else {
            const saved = clip.get(id);
            const release = saved && byDeployment.get(saved.deployment);
            if (!release) return respond(response, 404, { error: 'Feedback not found' });
            file = await openFeedback(saved.clip, async archive => {
              for (const { root, name, sha256, length } of release.assets)
                await archive.addAsset(await readAsset(root, name, sha256, length));
              await archive.validatePortable({ assetsAlreadyVerified: true });
            });
            name = id;
          }
          if (file.length > MAX_PLAYTEST_FILE_BYTES) throw Error('Portable feedback archive exceeds its size limit');
          response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store',
            'Content-Length': file.length, 'Content-Disposition': 'attachment; filename="' + name + '.godotrecord"', ...metadata }).end(file);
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
