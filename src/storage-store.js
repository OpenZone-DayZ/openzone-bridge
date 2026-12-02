// The storage tables (design 2026-09-19, section 4): where a CLOSED box
// lives. A version is a list of root chunks kept byte for byte, deduplicated
// by hash; the item rows of the CURRENT version answer the queries; any past
// composition is read back out of its chunks. On the bridge's own database,
// beside the chat tables, but in its own module: nothing here is chat.

import { createHash } from 'node:crypto';
import { buildChunk, parseChunk, stampNow, typesOf, unplace } from './storage-wire.js';
import { Xchg } from './storage-xchg.js';

const DDL = [
  `CREATE TABLE IF NOT EXISTS storage_boxes (
     box_id          TEXT PRIMARY KEY,
     class           TEXT NOT NULL DEFAULT '',
     pos             TEXT NOT NULL DEFAULT '',
     placed_at       TEXT NOT NULL DEFAULT '',
     placed_by       TEXT NOT NULL DEFAULT '',
     removed_at      TEXT NOT NULL DEFAULT '',
     status          TEXT NOT NULL DEFAULT 'closed',
     current_version INTEGER NOT NULL DEFAULT 0,
     last_seen_at    TEXT NOT NULL DEFAULT '',
     cache_stamp     TEXT NOT NULL DEFAULT '',
     cache_size      INTEGER NOT NULL DEFAULT 0,
     open_by         TEXT NOT NULL DEFAULT ''
   )`,
  `CREATE TABLE IF NOT EXISTS storage_versions (
     id           INTEGER PRIMARY KEY AUTOINCREMENT,
     box_id       TEXT NOT NULL,
     stamp        TEXT NOT NULL,
     created_at   TEXT NOT NULL,
     source       TEXT NOT NULL,
     save_version INTEGER NOT NULL DEFAULT 0,
     roots        INTEGER NOT NULL DEFAULT 0,
     entities     INTEGER NOT NULL DEFAULT 0,
     note         TEXT NOT NULL DEFAULT ''
   )`,
  `CREATE INDEX IF NOT EXISTS storage_versions_box ON storage_versions(box_id, id)`,
  `CREATE TABLE IF NOT EXISTS storage_roots (
     version_id INTEGER NOT NULL,
     idx        INTEGER NOT NULL,
     hash       TEXT NOT NULL,
     PRIMARY KEY (version_id, idx)
   )`,
  `CREATE INDEX IF NOT EXISTS storage_roots_hash ON storage_roots(hash)`,
  `CREATE TABLE IF NOT EXISTS storage_blobs (
     hash  TEXT PRIMARY KEY,
     bytes BLOB NOT NULL,
     size  INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS storage_items (
     box_id   TEXT NOT NULL,
     root_idx INTEGER NOT NULL,
     node_idx INTEGER NOT NULL,
     parent   INTEGER NOT NULL,
     type     TEXT NOT NULL,
     loc_type INTEGER NOT NULL,
     slot     INTEGER NOT NULL,
     row      INTEGER NOT NULL,
     col      INTEGER NOT NULL,
     flip     INTEGER NOT NULL,
     health   REAL NOT NULL,
     quantity REAL NOT NULL,
     liquid   INTEGER NOT NULL,
     ammo     INTEGER NOT NULL,
     has_blob INTEGER NOT NULL,
     PRIMARY KEY (box_id, root_idx, node_idx)
   )`,
  `CREATE INDEX IF NOT EXISTS storage_items_type ON storage_items(type)`,
  `CREATE TABLE IF NOT EXISTS storage_parked (
     id           INTEGER PRIMARY KEY AUTOINCREMENT,
     box_id       TEXT NOT NULL,
     parked_at    TEXT NOT NULL,
     reason       TEXT NOT NULL,
     type         TEXT NOT NULL,
     types        TEXT NOT NULL,
     hash         TEXT NOT NULL,
     from_version INTEGER NOT NULL,
     restored_at  TEXT NOT NULL DEFAULT ''
   )`,
  `CREATE TABLE IF NOT EXISTS storage_events (
     id        INTEGER PRIMARY KEY AUTOINCREMENT,
     at        TEXT NOT NULL,
     kind      TEXT NOT NULL,
     box_id    TEXT NOT NULL DEFAULT '',
     uid       TEXT NOT NULL DEFAULT '',
     name      TEXT NOT NULL DEFAULT '',
     type      TEXT NOT NULL DEFAULT '',
     qty       REAL NOT NULL DEFAULT 0,
     row       INTEGER NOT NULL DEFAULT -1,
     col       INTEGER NOT NULL DEFAULT -1,
     slot      TEXT NOT NULL DEFAULT '',
     note      TEXT NOT NULL DEFAULT '',
     server_id TEXT NOT NULL DEFAULT '',
     admin     TEXT NOT NULL DEFAULT ''
   )`,
  `CREATE INDEX IF NOT EXISTS storage_events_box ON storage_events(box_id, id)`,
  // THE ADMIN'S OWN WORDS FOR A BOX OR A LOCKER (owner, 2026-09-27): a
  // name and where it stands, empty by default, never read by the game.
  // Keyed by the box id, or by locker:<anchor> for a personal stash's
  // locker -- one label for the locker, whoever's stash is looked at.
  `CREATE TABLE IF NOT EXISTS storage_labels (
     key   TEXT PRIMARY KEY,
     name  TEXT NOT NULL DEFAULT '',
     place TEXT NOT NULL DEFAULT '',
     at    TEXT NOT NULL DEFAULT ''
   )`,
  // THE LOCKERS OF PERSONAL STASHES (owner, 2026-09-27): not boxes, kept
  // apart. Keyed by where the locker stands (the stashes' key), with the
  // engine's id of the item as the mod names it in the boot letter and at
  // its placement; a locker placed again on the same spot is a new item
  // under the same key.
  `CREATE TABLE IF NOT EXISTS storage_lockers (
     key          TEXT PRIMARY KEY,
     entity_id    TEXT NOT NULL DEFAULT '',
     pos          TEXT NOT NULL DEFAULT '',
     placed_at    TEXT NOT NULL DEFAULT '',
     placed_by    TEXT NOT NULL DEFAULT '',
     last_seen_at TEXT NOT NULL DEFAULT '',
     removed_at   TEXT NOT NULL DEFAULT ''
   )`,
  `CREATE INDEX IF NOT EXISTS storage_events_uid ON storage_events(uid, id)`,
];

const hashOf = (bytes) => createHash('sha256').update(bytes).digest('hex');
const asBuffer = (b) => (Buffer.isBuffer(b) ? b : Buffer.from(b));

export class StorageStore {
  constructor(store) {
    this.db = store.db;
    for (const ddl of DDL) this.db.exec(ddl);
    // WHICH SERVER HOLDS A BOX OPEN (review 2026-09-26, B6). A column added
    // after the table first shipped: CREATE TABLE IF NOT EXISTS leaves an
    // existing table as it is, so the column is put in by hand where it is
    // missing.
    const cols = this.db.prepare('PRAGMA table_info(storage_boxes)').all().map((c) => c.name);
    if (!cols.includes('open_by')) this.db.exec(`ALTER TABLE storage_boxes ADD COLUMN open_by TEXT NOT NULL DEFAULT ''`);
    // The labels lived on the box rows for one morning (2026-09-27) before
    // they moved to storage_labels, keyed by box or locker. A database from
    // that morning carries them over -- a stash's label to its locker --
    // and loses the two columns.
    if (cols.includes('name') && cols.includes('place')) {
      const carry = this.db.prepare(`SELECT box_id, name, place FROM storage_boxes WHERE name != '' OR place != ''`).all();
      const put = this.db.prepare(`INSERT OR IGNORE INTO storage_labels(key, name, place, at) VALUES (?, ?, ?, ?)`);
      for (const r of carry) put.run(StorageStore.labelKey(r.box_id), r.name, r.place, stampNow());
      for (const gone of ['name', 'place']) {
        try {
          this.db.exec(`ALTER TABLE storage_boxes DROP COLUMN ${gone}`);
        } catch {
          // an older SQLite keeps the column; it is empty and unread
        }
      }
    }
    const q = (sql) => this.db.prepare(sql);
    this.q = {
      boxGet: q('SELECT * FROM storage_boxes WHERE box_id = ?'),
      boxSeen: q(`INSERT INTO storage_boxes(box_id, class, pos, placed_at, placed_by, last_seen_at)
                  VALUES (?, ?, ?, ?, ?, ?)
                  ON CONFLICT(box_id) DO UPDATE SET
                    class = CASE WHEN excluded.class = '' THEN class ELSE excluded.class END,
                    pos = CASE WHEN excluded.pos = '' THEN pos ELSE excluded.pos END,
                    placed_at = CASE WHEN placed_at = '' THEN excluded.placed_at ELSE placed_at END,
                    placed_by = CASE WHEN placed_by = '' THEN excluded.placed_by ELSE placed_by END,
                    last_seen_at = excluded.last_seen_at`),
      boxStatus: q('UPDATE storage_boxes SET status = ?, open_by = ? WHERE box_id = ?'),
      // A SESSION'S VERSION IS RETIRED WHEN THE SESSION ENDS. `live` is what
      // applyOps mutates in place; left `live` after the close, the NEXT
      // session found it and mutated it too, so two sessions shared one
      // version and "one version per session" held for the first only
      // (review 2026-09-26, E5).
      verRetire: q(`UPDATE storage_versions SET source = 'session' WHERE id = ? AND source = 'live'`),
      // THE STATUS IS NOT A SIDE EFFECT OF WRITING A VERSION.
      //
      // This used to set `status = 'closed'` as well, so anything that made a
      // version -- a give, an unpark, a rollback, a repair in the middle of a
      // live session -- also declared the box shut. `open` is what keeps an
      // admin from writing into a record a session is about to overwrite, and
      // a flag that clears itself on an unrelated write cannot do that job.
      // Who holds the contents is said by markOpen and markClosed, and by
      // nothing else (owner asked what `open` even means, 2026-09-26).
      boxCurrent: q(`UPDATE storage_boxes SET current_version = ?, cache_stamp = '', cache_size = 0
                     WHERE box_id = ?`),
      boxCache: q('UPDATE storage_boxes SET cache_stamp = ?, cache_size = ? WHERE box_id = ?'),
      labelGet: q('SELECT name, place FROM storage_labels WHERE key = ?'),
      labelSet: q(`INSERT INTO storage_labels(key, name, place, at) VALUES (?, ?, ?, ?)
                   ON CONFLICT(key) DO UPDATE SET name = excluded.name, place = excluded.place, at = excluded.at`),
      labelsAll: q('SELECT key, name, place FROM storage_labels'),
      lockerGet: q('SELECT * FROM storage_lockers WHERE key = ?'),
      lockerPut: q(`INSERT OR REPLACE INTO storage_lockers(key, entity_id, pos, placed_at, placed_by, last_seen_at, removed_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?)`),
      lockerRemoved: q('UPDATE storage_lockers SET removed_at = ? WHERE entity_id = ?'),
      lockersAll: q('SELECT * FROM storage_lockers ORDER BY key'),
      // The last name each player was seen with, off the events. Not
      // "proxy": the mod signs the fill of a box with that word instead of
      // the opener's name (OZS_Proxy, RequestOpenAs), and it would
      // otherwise be the latest name of everyone who opens boxes.
      //
      // FROM PLAYER TO PLAYER DOWN THE (uid, id) INDEX, NOT THROUGH THE WHOLE
      // JOURNAL. Nearly every admin page asks for the names, and the bridge
      // answers nobody meanwhile: grouped over all the events they took 4.6 s
      // at a million of them and 11 to 19 s at three million, and the game
      // gives a turn up after ten (measured 2026-12-02; this takes 3 ms).
      evNames: q(`WITH RECURSIVE u(uid) AS (
                    SELECT MIN(uid) FROM storage_events WHERE uid > ''
                    UNION ALL
                    SELECT (SELECT MIN(uid) FROM storage_events WHERE uid > u.uid) FROM u WHERE u.uid IS NOT NULL
                  )
                  SELECT p.uid AS uid, p.name AS name FROM (
                    SELECT u.uid AS uid,
                           (SELECT e.name FROM storage_events e
                            WHERE e.uid = u.uid AND e.name != '' AND e.name != 'proxy'
                            ORDER BY e.id DESC LIMIT 1) AS name
                    FROM u WHERE u.uid IS NOT NULL) p
                  WHERE p.name IS NOT NULL`),
      boxRemoved: q(`UPDATE storage_boxes SET status = 'removed', removed_at = ? WHERE box_id = ?`),
      boxBack: q(`UPDATE storage_boxes SET status = 'closed', removed_at = '' WHERE box_id = ?`),
      boxIds: q(`SELECT box_id FROM storage_boxes WHERE status != 'removed' ORDER BY box_id`),
      boxesLive: q(`SELECT box_id, status, current_version FROM storage_boxes
                    WHERE status != 'removed' AND current_version > 0 ORDER BY box_id`),
      boxesAll: q(`SELECT b.*,
                     COALESCE((SELECT v.roots FROM storage_versions v WHERE v.id = b.current_version), 0) AS roots,
                     COALESCE((SELECT v.entities FROM storage_versions v WHERE v.id = b.current_version), 0) AS entities
                   FROM storage_boxes b ORDER BY b.box_id`),

      verIns: q(`INSERT INTO storage_versions(box_id, stamp, created_at, source, save_version, roots, entities, note)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`),
      verGet: q('SELECT * FROM storage_versions WHERE id = ?'),
      verOf: q('SELECT * FROM storage_versions WHERE box_id = ? ORDER BY id DESC LIMIT ?'),
      verNewestSave: q('SELECT save_version FROM storage_versions WHERE box_id = ? AND save_version > 0 ORDER BY id DESC LIMIT 1'),
      verOld: q(`SELECT v.id FROM storage_versions v JOIN storage_boxes b ON b.box_id = v.box_id
                 WHERE v.created_at < ? AND v.id != b.current_version`),
      verOldCount: q(`SELECT COUNT(*) AS n FROM storage_versions v JOIN storage_boxes b ON b.box_id = v.box_id
                      WHERE v.created_at < ? AND v.id != b.current_version`),
      verDel: q('DELETE FROM storage_versions WHERE id = ?'),

      rootIns: q('INSERT INTO storage_roots(version_id, idx, hash) VALUES (?, ?, ?)'),
      rootsOf: q(`SELECT r.idx, b.bytes FROM storage_roots r JOIN storage_blobs b ON b.hash = r.hash
                  WHERE r.version_id = ? ORDER BY r.idx`),
      rootsDel: q('DELETE FROM storage_roots WHERE version_id = ?'),
      blobIns: q('INSERT OR IGNORE INTO storage_blobs(hash, bytes, size) VALUES (?, ?, ?)'),
      blobGet: q('SELECT bytes FROM storage_blobs WHERE hash = ?'),
      blobGc: q(`DELETE FROM storage_blobs
                 WHERE NOT EXISTS (SELECT 1 FROM storage_roots r WHERE r.hash = storage_blobs.hash)
                   AND NOT EXISTS (SELECT 1 FROM storage_parked p WHERE p.hash = storage_blobs.hash)`),

      itemsDel: q('DELETE FROM storage_items WHERE box_id = ?'),
      itemIns: q(`INSERT INTO storage_items(box_id, root_idx, node_idx, parent, type, loc_type, slot, row, col, flip,
                                            health, quantity, liquid, ammo, has_blob)
                  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
      itemsOf: q('SELECT * FROM storage_items WHERE box_id = ? ORDER BY root_idx, node_idx'),
      itemsByType: q(`SELECT i.*, b.status, b.class AS box_class, b.pos FROM storage_items i
                      JOIN storage_boxes b ON b.box_id = i.box_id
                      WHERE i.type = ? ORDER BY i.box_id, i.root_idx, i.node_idx`),
      classesLive: q('SELECT DISTINCT type FROM storage_items ORDER BY type'),

      parkIns: q(`INSERT INTO storage_parked(box_id, parked_at, reason, type, types, hash, from_version)
                  VALUES (?, ?, ?, ?, ?, ?, ?)`),
      parkOpen: q(`SELECT * FROM storage_parked WHERE restored_at = '' ORDER BY id`),
      parkGet: q('SELECT * FROM storage_parked WHERE id = ?'),
      parkDone: q('UPDATE storage_parked SET restored_at = ? WHERE id = ?'),
      parkDel: q('DELETE FROM storage_parked WHERE id = ?'),

      evIns: q(`INSERT INTO storage_events(at, kind, box_id, uid, name, type, qty, row, col, slot, note, server_id, admin)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
      evOfBox: q('SELECT * FROM storage_events WHERE box_id = ? ORDER BY id DESC LIMIT ?'),
      evOfUid: q('SELECT * FROM storage_events WHERE uid = ? ORDER BY id DESC LIMIT ?'),
      // A player's moves counted whole, not out of a page of rows (the VPP players page).
      evMovesOfUid: q(`SELECT kind, COUNT(*) AS n, MAX(at) AS last FROM storage_events
                       WHERE uid = ? AND kind IN ('take', 'out', 'stack_out', 'put', 'in', 'stack_in')
                       GROUP BY kind`),
      // The bridge's own lines are filed under the server id 'admin' (the
      // admin ops' record()), so they are kept beside the chosen server's.
      evAdmin: q("SELECT * FROM storage_events WHERE admin != '' AND (? = '' OR server_id = ? OR server_id IN ('', 'admin')) ORDER BY id DESC LIMIT ?"),
      evOld: q('DELETE FROM storage_events WHERE at < ?'),
      evOldCount: q('SELECT COUNT(*) AS n FROM storage_events WHERE at < ?'),
      evLastTake: q(`SELECT * FROM storage_events WHERE type = ? AND kind IN ('take', 'out', 'stack_out') ORDER BY id DESC LIMIT 1`),
      evResult: q(`SELECT * FROM storage_events WHERE kind = 'admin_result' AND note LIKE ? ORDER BY id DESC LIMIT 1`),
    };
  }

  // ---- plumbing ----

  #tx(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  #reindex(boxId, parsed) {
    this.q.itemsDel.run(boxId);
    parsed.forEach((p, rootIdx) => {
      p.nodes.forEach((n, nodeIdx) => {
        this.q.itemIns.run(boxId, rootIdx, nodeIdx, n.parent, n.type, n.locType, n.slot, n.row, n.col, n.flip,
          n.health, n.quantity, n.liquid, n.ammo, n.hasBlob ? 1 : 0);
      });
    });
  }

  // A new current version of a box out of the chunks given. Inside a
  // transaction of the caller's or its own.
  #newVersion(boxId, chunks, { stamp = stampNow(), at = stampNow(), source, saveVer = 0, note = '' }) {
    const parsed = chunks.map((c) => parseChunk(c));
    let entities = 0;
    for (const p of parsed) entities += p.nodes.length;
    const version = Number(this.q.verIns.run(boxId, stamp, at, source, saveVer | 0, chunks.length, entities, note).lastInsertRowid);
    chunks.forEach((c, i) => {
      const h = hashOf(c);
      this.q.blobIns.run(h, c, c.length);
      this.q.rootIns.run(version, i, h);
    });
    this.#reindex(boxId, parsed);
    this.q.boxCurrent.run(version, boxId);
    return { version, roots: chunks.length, entities };
  }

  // The save version a version with bodies must carry: the engine hands
  // it to every OnStoreLoad, and a bodied chunk under 0 misparses. The
  // first non-zero candidate wins, then the box's newest non-zero one
  // (a version keep() has not purged), then 0 -- only ever for a
  // version without bodies.
  #saveVerFor(boxId, ...candidates) {
    for (const c of candidates) if (c) return c;
    const row = this.q.verNewestSave.get(boxId);
    return row ? row.save_version : 0;
  }

  // ---- boxes ----

  seen(boxId, { class: cls = '', pos = '', at = stampNow(), by = '' } = {}) {
    this.q.boxSeen.run(boxId, cls, pos, at, by, at);
  }

  boxOf(boxId) {
    return this.q.boxGet.get(boxId) || null;
  }

  knownIds() {
    return this.q.boxIds.all().map((r) => r.box_id);
  }

  removed(boxId, at = stampNow()) {
    this.q.boxRemoved.run(at, boxId);
  }

  // A BOX IS HELD OPEN BY THE SERVER THAT OPENED IT. The same server asking
  // again is a restart -- the engine knows better than SQL whether its
  // session survived -- and is allowed; a DIFFERENT server asking while it
  // is open would materialise the same record twice, and both would write
  // it (review 2026-09-26, B6). A server with no name is the old
  // configuration, and is held out of nothing.
  #heldByAnother(box, server) {
    const s = String(server || '');
    return box.status === 'open' && !!box.open_by && !!s && box.open_by !== s;
  }

  markOpen(boxId, opts = {}) {
    // The second argument was the stamp alone until 2026-09-26; a bare
    // string still means that.
    const { server = '', at = stampNow() } = typeof opts === 'string' ? { at: opts } : (opts || {});
    const box = this.boxOf(boxId);
    if (!box || box.status === 'removed') return false;
    if (this.#heldByAnother(box, server)) return false;
    this.q.boxStatus.run('open', String(server || ''), boxId);
    this.q.boxSeen.run(boxId, '', '', '', '', at);
    return true;
  }

  // Closing also retires the session's `live` version (see verRetire), so
  // the next session forks a version of its own.
  markClosed(boxId, { server = '' } = {}) {
    const box = this.boxOf(boxId);
    if (!box || box.status === 'removed') return false;
    if (this.#heldByAnother(box, server)) return false;
    this.q.boxStatus.run('closed', '', boxId);
    if (box.current_version) this.q.verRetire.run(box.current_version);
    return true;
  }

  cacheNote(boxId, stamp, size) {
    this.q.boxCache.run(stamp, size | 0, boxId);
  }

  // The boot exchange (design section 3.3): every box the engine has, with
  // what SQL knows about each, and every class that SQL holds anywhere.
  boot(boxes, at = stampNow(), server = '') {
    const out = [];
    const back = [];
    const me = String(server || '');
    for (const b of boxes) {
      this.seen(b.id, { class: b.class || '', pos: b.pos || '', at });
      let row = this.boxOf(b.id);
      // A box SQL calls removed that the engine HAS. The entity behind a
      // real delete never comes back -- the id is the engine's own and is
      // not reused -- so this is a world rolled back to before the box was
      // written off, and SQL is the one that is wrong. It comes back closed,
      // with everything the archive still holds. Answering 'none' here while
      // the open route answered 'unknown box' left such a box in the world
      // that no player could open at all.
      if (row && row.status === 'removed') {
        this.q.boxBack.run(b.id);
        back.push(b.id);
        row = this.boxOf(b.id);
      }
      if (!row || row.current_version === 0) {
        out.push({ id: b.id, status: 'none', version: 0, roots: 0 });
        continue;
      }
      const v = this.q.verGet.get(row.current_version);
      // A box another server holds open is CLOSED as far as this one is
      // concerned -- it may not open it and must not close it -- and the
      // answer says who has it, for the log.
      if (this.#heldByAnother(row, me)) {
        out.push({ id: b.id, status: 'closed', version: row.current_version, roots: v ? v.roots : 0, held_by: row.open_by });
        continue;
      }
      out.push({ id: b.id, status: row.status, version: row.current_version, roots: v ? v.roots : 0 });
    }
    if (back.length) {
      this.events(back.map((id) => ({ at, kind: 'back_in_world', box: id, note: 'the server has it again; it was archived' })), 'boot');
    }
    return { boxes: out, classes: this.classes(), back };
  }

  classes() {
    const set = new Set(this.q.classesLive.all().map((r) => r.type));
    for (const p of this.q.parkOpen.all()) {
      let types = [];
      try { types = JSON.parse(p.types); } catch { types = [p.type]; }
      for (const t of types) set.add(t);
    }
    return [...set].sort();
  }

  // ---- versions ----

  ingestClose({ boxId, header, chunks, by = '', why = 'player', at = stampNow() }) {
    return this.#tx(() => {
      this.seen(boxId, { class: header.boxClass || '', at });
      return this.#newVersion(boxId, chunks.map(asBuffer), {
        stamp: header.stamp || at,
        at,
        source: why === 'boot' ? 'boot' : 'close',
        saveVer: header.saveVer,
        note: by,
      });
    });
  }

  // ---- one turn of a proxy session (design 2026-09-24 section 7) ----
  //
  // A turn changes a ROOT or two, not the box. The roots of the current
  // version are rewritten in place, so history stays readable: the version is
  // forked ONCE, on the first turn after it was written by something else, and
  // every turn of that session then mutates the fork. One version per session
  // rather than one per drag.
  //
  // `rewrite` and `drop` are POSITIONS in the record as the game knew it when
  // it sent the letter -- both in the numbering BEFORE this letter is applied,
  // because that is the order the game applies them in too. Rewrites land
  // first, then the drops leave the list, then the additions join the end.
  // THE WHOLE RECORD, SET TO WHAT THE BOX ACTUALLY HOLDS.
  //
  // Every other write is RELATIVE -- rewrite this position, drop that one --
  // and relative writes can only stay honest while both sides agree about the
  // positions. When they stop agreeing there is nothing a relative letter can
  // say that fixes it, because it is written in the very numbering that is
  // wrong. So there is one absolute form, and this is it: the roots of the
  // current version become exactly these chunks, in this order.
  //
  // It is not a close. The version stays 'live' and the history is untouched:
  // this is the same session still going, with its record put straight.
  //
  // WHO IS ALLOWED TO SAY IT: only the side holding the authority, because
  // only that side knows what the box really holds. That is also why it is
  // safe -- within a session the authority IS the contents, and a root the
  // record has that the box does not is a root that was parked out of the
  // version before the box was ever filled (see parkMissing).
  //
  // `close` is the CLOSING WRITE: the session is over and the box is shut in
  // the same step as its roots are written. Sent as two requests they were
  // concurrent, and an admin's write landing between them was overwritten by
  // the session's rewrite (review 2026-09-26, C4).
  replaceRoots({ boxId, chunks, saveVer = 0, by = '', at = stampNow(), close = false, server = '' }) {
    return this.#tx(() => {
      const box = this.boxOf(boxId);
      if (!box) throw new Error('the box has no record to change');
      const parsed = chunks.map((c) => parseChunk(c));
      let entities = 0;
      for (const p of parsed) entities += p.nodes.length;
      let version = box.current_version;
      if (version === 0 || this.q.verGet.get(version)?.source !== 'live') {
        // Nothing to put straight yet, or the session has not forked its own
        // version: make one rather than rewriting what a close left behind.
        //
        // THE SAVE VERSION HAS TO BE CARRIED, and forgetting it does not fail
        // loudly -- it makes the box unopenable. The chunks are bodies the
        // GAME wrote under its own save version; a version that claims 0
        // hands them back to the game as if they were written by an older
        // build, the first body misparses, and every root is parked in turn
        // until the open gives up ("the marker after the root does not
        // match"). Measured 2026-09-25: a box of 117 roots stopped opening
        // after one ordinary close.
        // The letter's own first, then whatever this box last carried. A box
        // with no history has nothing to fall back on, which is exactly the
        // case the letter answers.
        const keep = this.#saveVerFor(boxId, saveVer, box.current_version ? (this.q.verGet.get(box.current_version)?.save_version || 0) : 0);
        const made = this.#newVersion(boxId, chunks, { source: 'live', note: by || 'repair', saveVer: keep });
        if (close) this.markClosed(boxId, { server });
        return { version: made.version, roots: made.roots, entities: made.entities };
      }
      this.q.rootsDel.run(version);
      chunks.forEach((c, i) => {
        const h = hashOf(c);
        this.q.blobIns.run(h, c, c.length);
        this.q.rootIns.run(version, i, h);
      });
      this.db.prepare('UPDATE storage_versions SET roots = ?, entities = ?, stamp = ?, note = ?, save_version = ? WHERE id = ?')
        .run(chunks.length, entities, at, by || 'repair', this.#saveVerFor(boxId, this.q.verGet.get(version)?.save_version || 0, saveVer), version);
      this.#reindex(boxId, parsed);
      this.db.prepare(`UPDATE storage_boxes SET current_version = ?, cache_stamp = '', cache_size = 0 WHERE box_id = ?`)
        .run(version, boxId);
      if (close) this.markClosed(boxId, { server });
      return { version, roots: chunks.length, entities };
    });
  }

  applyOps({ boxId, chunks, rewrite = [], drop = [], adds = 0, expect = [], saveVer = 0, by = '', at = stampNow() }) {
    return this.#tx(() => {
      const box = this.boxOf(boxId);
      if (!box) throw new Error('the box has no record to change');
      let version = box.current_version;
      // A BOX NOBODY HAS EVER WRITTEN TO STILL TAKES ITS FIRST ITEM.
      //
      // A version is made by a CLOSE, so a box that has only ever been opened
      // has none -- and every brand-new one is in that state, a personal stash
      // most of all, since it comes into being the first time somebody walks
      // up to a locker. Refusing that first turn cost the player the item they
      // were putting in: it was already inside the authority, the session
      // ended on the refusal, and the authority was discarded with it still
      // there (measured 2026-09-25, a pair of trousers).
      //
      // So the first turn opens the record instead of being turned away. An
      // empty version costs one row and no blobs.
      if (version === 0) {
        // Same as replaceRoots: whatever save version this box last carried.
        // An empty version has no bodies to misread, but the roots that land
        // in it next do.
        version = this.#newVersion(boxId, [], { source: 'live', note: by || 'first turn', saveVer: this.#saveVerFor(boxId, saveVer) }).version;
      }
      let v = this.q.verGet.get(version);
      if (!v) throw new Error('the box names a version that is not there');
      // Copy on write: the first turn of a session forks the version it found,
      // so what the session started from stays in the history.
      if (v.source !== 'live') {
        const rows = this.q.rootsOf.all(version);
        const forked = Number(this.q.verIns.run(boxId, v.stamp, at, 'live', this.#saveVerFor(boxId, v.save_version, saveVer), v.roots, v.entities, by).lastInsertRowid);
        rows.forEach((r, i) => this.q.rootIns.run(forked, i, hashOf(asBuffer(r.bytes))));
        version = forked;
        v = this.q.verGet.get(version);
      }
      // The roots as they are now, in order.
      const list = this.q.rootsOf.all(version).map((r) => asBuffer(r.bytes));
      const want = rewrite.length + adds;
      if (chunks.length !== want) throw new Error(`the file holds ${chunks.length} root(s), the letter says ${want}`);
      // POSITION k MUST MEAN THE SAME ROOT ON BOTH SIDES, and this is where
      // that is established rather than assumed. The letter names the class it
      // believes stands at each position it touches; if the record holds
      // something else the two numberings have come apart, and applying the
      // letter would rewrite and drop the wrong roots while leaving the counts
      // looking right -- which is exactly how a drifted turn corrupted a box
      // without the count check noticing (measured 2026-09-25).
      //
      // Refusing throws, so the transaction takes nothing: the session is told
      // no and answers with an absolute rewrite, which is the one letter that
      // does not depend on the numbering.
      //
      // Only the named positions are parsed, so this costs one or two parses
      // per turn, not one per root.
      const named = [...rewrite, ...drop];
      for (let i = 0; i < named.length && i < expect.length; i++) {
        const said = String(expect[i] || '');
        // An empty name is this side having nothing to say, not a mismatch.
        if (!said) continue;
        const pos = named[i];
        if (!Number.isInteger(pos) || pos < 0 || pos >= list.length) continue;
        const held = parseChunk(list[pos])?.nodes?.[0]?.type || '';
        if (held !== said) {
          throw new Error(`root ${pos} holds ${held || 'nothing'}, the letter says ${said}: the two sides have stopped agreeing about positions`);
        }
      }
      rewrite.forEach((pos, i) => {
        if (!Number.isInteger(pos) || pos < 0 || pos >= list.length) throw new Error(`root ${pos} is not in this record`);
        list[pos] = chunks[i];
      });
      const gone = [...new Set(drop)].sort((a, b) => b - a);
      for (const pos of gone) {
        if (!Number.isInteger(pos) || pos < 0 || pos >= list.length) throw new Error(`root ${pos} is not in this record`);
        list.splice(pos, 1);
      }
      for (let i = 0; i < adds; i++) list.push(chunks[rewrite.length + i]);
      // The version is rewritten whole: its roots are a short list of hashes
      // and the blobs are shared, so this costs one row per root and no bytes.
      const parsed = list.map((c) => parseChunk(c));
      let entities = 0;
      for (const p of parsed) entities += p.nodes.length;
      this.q.rootsDel.run(version);
      list.forEach((c, i) => {
        const h = hashOf(c);
        this.q.blobIns.run(h, c, c.length);
        this.q.rootIns.run(version, i, h);
      });
      this.db.prepare('UPDATE storage_versions SET roots = ?, entities = ?, stamp = ?, note = ? WHERE id = ?')
        .run(list.length, entities, at, by, version);
      this.#reindex(boxId, parsed);
      // The box keeps its status: a session is not a close. The cache is void
      // either way -- the next open builds a fresh file.
      this.db.prepare(`UPDATE storage_boxes SET current_version = ?, cache_stamp = '', cache_size = 0 WHERE box_id = ?`)
        .run(version, boxId);
      return { version, roots: list.length, entities };
    });
  }

  currentChunks(boxId) {
    const box = this.boxOf(boxId);
    if (!box || box.current_version === 0) return null;
    const v = this.q.verGet.get(box.current_version);
    if (!v) return null;
    const chunks = this.q.rootsOf.all(v.id).map((r) => asBuffer(r.bytes));
    return {
      version: v.id, stamp: v.stamp, saveVer: v.save_version, boxClass: box.class,
      roots: v.roots, entities: v.entities, chunks,
    };
  }

  versionsOf(boxId, limit = 50) {
    return this.q.verOf.all(boxId, limit);
  }

  itemsOf(boxId) {
    return this.q.itemsOf.all(boxId);
  }

  itemsOfVersion(versionId) {
    return this.q.rootsOf.all(versionId).map((r) => ({ rootIdx: r.idx, nodes: parseChunk(asBuffer(r.bytes)).nodes }));
  }

  find(type) {
    return this.q.itemsByType.all(type);
  }

  // ---- parking (design sections 3.2, 3.3) ----

  parked(boxId = '') {
    const rows = this.q.parkOpen.all();
    return boxId ? rows.filter((r) => r.box_id === boxId) : rows;
  }

  park({ boxId, rootIdx, reason, at = stampNow(), note = '' }) {
    const cur = this.currentChunks(boxId);
    if (!cur || rootIdx < 0 || rootIdx >= cur.chunks.length) return null;
    return this.#tx(() => {
      const chunk = cur.chunks[rootIdx];
      const nodes = parseChunk(chunk).nodes;
      const keep = cur.chunks.filter((_, i) => i !== rootIdx);
      const { version } = this.#newVersion(boxId, keep, { at, source: 'park', saveVer: cur.saveVer, note });
      const parked = Number(this.q.parkIns.run(boxId, at, reason, nodes[0].type, JSON.stringify(typesOf(nodes)), hashOf(chunk), cur.version).lastInsertRowid);
      return { version, parked, type: nodes[0].type };
    });
  }

  parkMissing(missing, at = stampNow()) {
    const gone = new Set(missing);
    const boxes = [];
    let parked = 0;
    if (!gone.size) return { parked, boxes };
    for (const b of this.q.boxesLive.all()) {
      const cur = this.currentChunks(b.box_id);
      if (!cur) continue;
      const keep = [];
      const out = [];
      for (const c of cur.chunks) {
        const nodes = parseChunk(c).nodes;
        const types = typesOf(nodes);
        (types.some((t) => gone.has(t)) ? out : keep).push({ c, nodes, types });
      }
      if (!out.length) continue;
      this.#tx(() => {
        this.#newVersion(b.box_id, keep.map((k) => k.c), { at, source: 'park', saveVer: cur.saveVer, note: 'missing class' });
        for (const o of out) {
          this.q.parkIns.run(b.box_id, at, 'missing_class', o.nodes[0].type, JSON.stringify(o.types), hashOf(o.c), cur.version);
        }
      });
      parked += out.length;
      boxes.push(b.box_id);
    }
    return { parked, boxes };
  }

  unparkPresent(present, at = stampNow()) {
    const have = new Set(present);
    const boxes = new Set();
    let unparked = 0;
    for (const p of this.q.parkOpen.all()) {
      let types = [];
      try { types = JSON.parse(p.types); } catch { types = [p.type]; }
      if (!types.every((t) => have.has(t))) continue;
      const box = this.boxOf(p.box_id);
      // `removed` only, and NOT `open`. This runs from one place -- the class
      // list a server sends at BOOT -- and at boot there are no live sessions:
      // an `open` here is left over from the run before, which the boot
      // reconciliation is about to settle. Refusing it left a root parked that
      // the server can hold again, and the refusal was invisible.
      //
      // The check used to pass only because writing a version cleared the
      // status as a side effect; that side effect is gone (see boxCurrent),
      // which is what made this one visible.
      if (!box || box.status === 'removed') continue;
      const blob = this.q.blobGet.get(p.hash);
      if (!blob) continue;
      const cur = this.currentChunks(p.box_id);
      const chunks = cur ? cur.chunks : [];
      this.#tx(() => {
        this.#newVersion(p.box_id, [...chunks, unplace(asBuffer(blob.bytes))], {
          at, source: 'unpark', saveVer: this.#saveVerFor(p.box_id, cur ? cur.saveVer : 0), note: `parked ${p.id} (${p.type})`,
        });
        this.q.parkDone.run(at, p.id);
      });
      unparked++;
      boxes.add(p.box_id);
    }
    return { unparked, boxes: [...boxes] };
  }

  // ---- rollback (design section 4.4) ----

  rollback(boxId, versionId, { at = stampNow(), admin = '' } = {}) {
    const box = this.boxOf(boxId);
    if (!box || box.status === 'removed') return { ok: false, why: 'unknown box' };
    if (box.status === 'open') return { ok: false, why: 'the box is open; close it first' };
    const v = this.q.verGet.get(versionId);
    if (!v || v.box_id !== boxId) return { ok: false, why: 'no such version of this box' };
    const chunks = this.q.rootsOf.all(v.id).map((r) => asBuffer(r.bytes));
    const { version } = this.#tx(() => this.#newVersion(boxId, chunks, {
      at, source: 'rollback', saveVer: v.save_version, note: `from ${v.id}${admin ? ` by ${admin}` : ''}`,
    }));
    return { ok: true, version };
  }

  // ---- events (design section 3.4) ----

  events(list, serverId = '') {
    let stored = 0;
    this.#tx(() => {
      for (const e of list) {
        const kind = String(e?.kind || '').slice(0, 32);
        if (!kind) continue;
        const at = String(e.at || stampNow());
        const box = String(e.box || '');
        const uid = String(e.uid || '');
        this.q.evIns.run(at, kind, box, uid, String(e.name || ''), String(e.type || ''), Number(e.qty) || 0,
          Number.isInteger(e.row) ? e.row : -1, Number.isInteger(e.col) ? e.col : -1, String(e.slot || ''),
          String(e.note || ''), String(serverId || ''), String(e.admin || ''));
        stored++;
        // A LOCKER IS NOT A BOX: its placement and removal go to the
        // lockers. The audit's slot field carries its key, the note its spot.
        if (String(e.type || '') === 'OZ_StashAnchor') {
          if (kind === 'placed' && box) this.lockerSeen(box, { key: String(e.slot || ''), pos: String(e.note || ''), at, by: uid });
          if (kind === 'removed' && box) this.lockerRemoved(box, at);
        } else {
          if (kind === 'placed' && box) this.seen(box, { class: String(e.type || ''), pos: String(e.note || ''), at, by: uid });
          if (kind === 'removed' && box) this.removed(box, at);
          // An admin moved a box in the game (the VPP window's "put it where I
          // stand"): the list and the map follow it before the next boot.
          if (kind === 'admin_moved' && box && e.note) this.seen(box, { pos: String(e.note), at });
        }
      }
    });
    return stored;
  }

  eventsOf(boxId, limit = 100) {
    return this.q.evOfBox.all(boxId, limit);
  }

  // Every admin action, across boxes: the journal page.
  // `serverId` narrows to one game server's events; the bridge's own
  // (server_id empty) always show.
  journal(limit = 100, serverId = '') {
    const s = String(serverId || '');
    return this.q.evAdmin.all(s, s, Math.max(1, Math.min(1000, Math.trunc(Number(limit)) || 100)));
  }
  eventsBy(uid, limit = 100) {
    return this.q.evOfUid.all(uid, limit);
  }

  // How many times a player took from and put into storage, over all the events the
  // database keeps, and when last: { took, put, last }.
  movesBy(uid) {
    const took = new Set(['take', 'out', 'stack_out']);
    const out = { took: 0, put: 0, last: '' };
    for (const r of this.q.evMovesOfUid.all(String(uid || ''))) {
      if (took.has(r.kind)) out.took += r.n;
      else out.put += r.n;
      if (String(r.last || '') > out.last) out.last = String(r.last);
    }
    return out;
  }

  // ---- retention (design section 4.3) ----

  keep({ versionsDays, eventsDays, now = new Date() }) {
    const cutoff = (days) => stampNow(new Date(now.getTime() - days * 86400 * 1000));
    return this.#tx(() => {
      const old = this.q.verOld.all(cutoff(versionsDays));
      for (const v of old) {
        this.q.rootsDel.run(v.id);
        this.q.verDel.run(v.id);
      }
      const blobs = this.q.blobGc.run().changes;
      const events = this.q.evOld.run(cutoff(eventsDays)).changes;
      return { versions: old.length, blobs: Number(blobs), events: Number(events) };
    });
  }

  // ---- the admin side (design sections 4.4, 4.5, 8) ----

  boxes() {
    return this.q.boxesAll.all();
  }

  // WHAT A LABEL IS KEYED BY. A plain box by its id; a personal stash by
  // its locker, because the locker is the thing an admin names and every
  // player's stash there is the same locker (owner, 2026-09-27). A key
  // already of the locker form stays.
  static labelKey(id) {
    const s = String(id || '');
    if (s.startsWith('locker:')) return s;
    const split = Xchg.splitId(s);
    return split.kind === 'stash' ? `locker:${split.anchor}` : s;
  }

  // The admin's own words for a box or a locker: a name, and where it
  // stands. Trimmed and capped; empty is allowed, because clearing is a
  // label too.
  label(id, { name = '', place = '' } = {}, at = stampNow()) {
    const key = StorageStore.labelKey(id);
    if (!key) return { ok: false, why: 'no key' };
    const n = String(name ?? '').trim().slice(0, 64);
    const p = String(place ?? '').trim().slice(0, 200);
    this.q.labelSet.run(key, n, p, at);
    return { ok: true, key, name: n, place: p };
  }

  labelOf(id) {
    return this.q.labelGet.get(StorageStore.labelKey(id)) || { name: '', place: '' };
  }

  labels() {
    const m = new Map();
    for (const r of this.q.labelsAll.all()) m.set(r.key, { name: r.name, place: r.place });
    return m;
  }

  // ---- lockers ----

  // A locker's key from where it stands, as the mod makes it
  // (OZS_Const.AnchorKeyAt): whole metres, never below zero, digits and
  // one x. A fallback for a letter that carries the spot but not the key.
  static anchorKeyAt(pos) {
    const m = String(pos || '').trim().split(/\s+/).map(Number);
    if (m.length !== 3 || m.some((v) => !Number.isFinite(v))) return '';
    return `${Math.max(0, Math.round(m[0]))}x${Math.max(0, Math.round(m[2]))}`;
  }

  // A locker the mod named: in a boot letter, or at its placement. Seen
  // again under the same engine id, it keeps its placement and moves its
  // last sight; a different item on the same spot is a new placement
  // under the same key, and either way it is in the world again.
  lockerSeen(entityId, { key = '', pos = '', at = stampNow(), by = '' } = {}) {
    const k = String(key || '') || StorageStore.anchorKeyAt(pos);
    if (!k) return false;
    const id = String(entityId || '');
    const had = this.q.lockerGet.get(k);
    const fresh = !had || (id !== '' && had.entity_id !== id);
    const placedAt = fresh ? at : had.placed_at;
    const placedBy = fresh ? by : (had.placed_by || by);
    this.q.lockerPut.run(k, id || (had ? had.entity_id : ''), pos || (had ? had.pos : ''), placedAt, placedBy, at, '');
    return true;
  }

  lockerRemoved(entityId, at = stampNow()) {
    return this.q.lockerRemoved.run(at, String(entityId || '')).changes > 0;
  }

  lockerOf(key) {
    return this.q.lockerGet.get(String(key || '')) || null;
  }

  lockers() {
    return this.q.lockersAll.all();
  }

  // Whose stash is whose, by name: the last name every player was seen
  // with, so the admin page need not show SteamIDs alone.
  names() {
    const m = new Map();
    for (const r of this.q.evNames.all()) m.set(r.uid, r.name);
    return m;
  }

  // One parked root back into its box, unplaced; only into a closed box.
  unparkOne(parkedId, at = stampNow(), note = '') {
    const p = this.q.parkGet.get(parkedId);
    if (!p) return { ok: false, why: 'no such parked root' };
    if (p.restored_at) return { ok: false, why: 'already returned' };
    const box = this.boxOf(p.box_id);
    if (!box || box.status === 'removed') return { ok: false, why: 'the box is gone' };
    if (box.status !== 'closed') return { ok: false, why: 'the box is open; close it first' };
    const blob = this.q.blobGet.get(p.hash);
    if (!blob) return { ok: false, why: 'the bytes of the root are gone' };
    const cur = this.currentChunks(p.box_id);
    const chunks = cur ? cur.chunks : [];
    const origin = this.q.verGet.get(p.from_version);
    const saveVer = this.#saveVerFor(p.box_id, cur ? cur.saveVer : 0, origin ? origin.save_version : 0);
    const { version } = this.#tx(() => {
      const v = this.#newVersion(p.box_id, [...chunks, unplace(asBuffer(blob.bytes))], {
        at, source: 'unpark', saveVer, note: note || `parked ${p.id} (${p.type})`,
      });
      this.q.parkDone.run(at, p.id);
      return v;
    });
    return { ok: true, version, boxId: p.box_id, type: p.type };
  }

  // A parked root thrown away for good; its bytes go with the next keep.
  discardParked(parkedId) {
    const p = this.q.parkGet.get(parkedId);
    if (!p) return { ok: false, why: 'no such parked root' };
    if (p.restored_at) return { ok: false, why: 'already returned' };
    this.q.parkDel.run(parkedId);
    return { ok: true, boxId: p.box_id, type: p.type };
  }

  // A new root without a body: the engine creates it in a free cell with the
  // descriptor's state (health -1 = the class default). Closed boxes only.
  give(boxId, type, quantity = 0, { at = stampNow(), admin = '' } = {}) {
    const box = this.boxOf(boxId);
    if (!box || box.status === 'removed') return { ok: false, why: 'unknown box' };
    if (box.status !== 'closed') return { ok: false, why: 'the box is open; close it first' };
    if (!/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(String(type))) return { ok: false, why: 'bad class name' };
    const chunk = buildChunk([{
      parent: -1, type: String(type), locType: 3, slot: -1, row: -1, col: -1, flip: 0,
      health: -1, quantity: Number(quantity) || 0, liquid: 0, ammo: 0, hasBlob: 0,
    }]);
    const cur = this.currentChunks(boxId);
    const chunks = cur ? cur.chunks : [];
    const { version } = this.#tx(() => this.#newVersion(boxId, [...chunks, chunk], {
      at, source: 'admin', saveVer: cur ? cur.saveVer : 0, note: `give ${type}${admin ? ` by ${admin}` : ''}`,
    }));
    return { ok: true, version };
  }

  // A closed box emptied: a version with no roots.
  empty(boxId, { at = stampNow(), admin = '' } = {}) {
    const box = this.boxOf(boxId);
    if (!box || box.status === 'removed') return { ok: false, why: 'unknown box' };
    if (box.status !== 'closed') return { ok: false, why: 'the box is open; close it first' };
    const { version } = this.#tx(() => this.#newVersion(boxId, [], {
      at, source: 'admin', saveVer: 0, note: `empty${admin ? ` by ${admin}` : ''}`,
    }));
    return { ok: true, version };
  }

  // The engine's answer to a live command, by the ref the command carried.
  resultOf(ref) {
    if (!/^[0-9a-f]{12}$/.test(String(ref || ''))) return null;
    return this.q.evResult.get(`${ref}: %`) || null;
  }

  // Who took a class last, for the search page: the newest take event of it.
  lastTake(type) {
    return this.q.evLastTake.get(String(type)) || null;
  }

  // What keep() would delete now, without deleting it (the health page).
  keepPreview({ versionsDays, eventsDays, now = new Date() }) {
    const cutoff = (days) => stampNow(new Date(now.getTime() - days * 86400 * 1000));
    return {
      versions: Number(this.q.verOldCount.get(cutoff(versionsDays)).n),
      events: Number(this.q.evOldCount.get(cutoff(eventsDays)).n),
    };
  }

  // One root out of a closed box into another closed box, unplaced: the
  // engine finds it a free cell at the target's next open, or parks it as
  // no_room. Two new versions in one transaction, so neither box is ever
  // seen with the root both here and there, or nowhere.
  moveRoot(fromId, rootIdx, toId, { at = stampNow(), admin = '' } = {}) {
    if (fromId === toId) return { ok: false, why: 'the same box' };
    const from = this.boxOf(fromId);
    if (!from) return { ok: false, why: 'unknown box' };
    const to = this.boxOf(toId);
    if (!to || to.status === 'removed') return { ok: false, why: 'unknown target box' };
    // The SOURCE may be an archive: taking a root out of a deleted box is
    // the only way its cargo ever reaches the world again, and nothing in
    // the game has to exist for it. The TARGET must be a real closed box,
    // because that is what the player will open.
    if (from.status === 'open') return { ok: false, why: 'the box is open; close it first' };
    if (to.status !== 'closed') return { ok: false, why: 'the target box is open; close it first' };
    const cur = this.currentChunks(fromId);
    if (!cur || !Number.isInteger(rootIdx) || rootIdx < 0 || rootIdx >= cur.chunks.length) return { ok: false, why: 'no such root of this box' };
    const chunk = cur.chunks[rootIdx];
    const type = parseChunk(chunk).nodes[0].type;
    const target = this.currentChunks(toId);
    const targetChunks = target ? target.chunks : [];
    const who = admin ? ` by ${admin}` : '';
    return this.#tx(() => {
      const a = this.#newVersion(fromId, cur.chunks.filter((_, i) => i !== rootIdx), {
        at, source: 'admin', saveVer: cur.saveVer, note: `move ${type} to ${toId}${who}`,
      });
      const b = this.#newVersion(toId, [...targetChunks, unplace(chunk)], {
        at, source: 'admin', saveVer: this.#saveVerFor(toId, target ? target.saveVer : 0, cur.saveVer), note: `move ${type} from ${fromId}${who}`,
      });
      // #newVersion marks the box it writes to as closed. A deleted source
      // must not come back to life because something was taken out of it.
      if (from.status === 'removed') this.q.boxRemoved.run(from.removed_at || at, fromId);
      return { ok: true, fromVersion: a.version, toVersion: b.version, type };
    });
  }

  // Un-archiving: everything a box held, poured into a box that exists.
  //
  // The deleted box itself never comes back. Its id is the engine's own
  // persistent id, and the entity behind it is gone -- so a restore always
  // lands somewhere else, in a closed box the admin picks, whose next open
  // carries the archived cargo.
  //
  // The cargo MOVES, it is not copied: the archive is left with a version
  // holding nothing. Copying would let one archive be poured twice and mint
  // items out of nothing. The history stays either way -- the older versions
  // still show what the box held, and what was restored, when and by whom.
  // `take` names the roots to move, by index, for when not all of them fit
  // in the target; leaving it out moves the lot. What is not taken stays in
  // the source, so a box holding more than any one of today's boxes can hold
  // is emptied over several targets, one call each.
  restoreBox(fromId, toId, { at = stampNow(), admin = '', take = null } = {}) {
    if (fromId === toId) return { ok: false, why: 'the same box' };
    const from = this.boxOf(fromId);
    if (!from) return { ok: false, why: 'unknown box' };
    const to = this.boxOf(toId);
    if (!to || to.status === 'removed') return { ok: false, why: 'unknown target box' };
    if (from.status === 'open') return { ok: false, why: 'the box is open; close it first' };
    if (to.status !== 'closed') return { ok: false, why: 'the target box is open; close it first' };
    const cur = this.currentChunks(fromId);
    if (!cur || cur.chunks.length === 0) return { ok: false, why: 'there is nothing in it to restore' };
    const wanted = take === null
      ? cur.chunks.map((_, i) => i)
      : [...new Set(take.map(Number))].filter((i) => Number.isInteger(i) && i >= 0 && i < cur.chunks.length).sort((x, y) => x - y);
    if (wanted.length === 0) return { ok: false, why: 'no root of this box was named' };
    const moving = new Set(wanted);
    const goes = wanted.map((i) => cur.chunks[i]);
    const stays = cur.chunks.filter((_, i) => !moving.has(i));
    const target = this.currentChunks(toId);
    const targetChunks = target ? target.chunks : [];
    const roots = goes.length;
    const who = admin ? ` by ${admin}` : '';
    const rest = stays.length ? `, ${stays.length} left` : '';
    return this.#tx(() => {
      const a = this.#newVersion(fromId, stays, {
        at, source: 'admin', saveVer: cur.saveVer, note: `restored ${roots} root(s) into ${toId}${who}${rest}`,
      });
      const b = this.#newVersion(toId, [...targetChunks, ...goes.map(unplace)], {
        at, source: 'admin', saveVer: this.#saveVerFor(toId, target ? target.saveVer : 0, cur.saveVer),
        note: `restored ${roots} root(s) from ${fromId}${who}`,
      });
      if (from.status === 'removed') this.q.boxRemoved.run(from.removed_at || at, fromId);
      return { ok: true, roots, left: stays.length, fromVersion: a.version, toVersion: b.version };
    });
  }

  // Quantity and health of one node, written into its descriptor. A node
  // with a body keeps its real state in that body, and the bodies of a root
  // are one opaque run for all of its nodes -- no single segment can be cut
  // out -- so such a node is editable only by dropping the whole root's
  // bodies (reset), after which every node of the root carries only what
  // its descriptor says.
  editNode(boxId, rootIdx, nodeIdx, { quantity, health, reset = false } = {}, { at = stampNow(), admin = '' } = {}) {
    const box = this.boxOf(boxId);
    if (!box || box.status === 'removed') return { ok: false, why: 'unknown box' };
    if (box.status !== 'closed') return { ok: false, why: 'the box is open; close it first' };
    const cur = this.currentChunks(boxId);
    if (!cur || !Number.isInteger(rootIdx) || rootIdx < 0 || rootIdx >= cur.chunks.length) return { ok: false, why: 'no such root of this box' };
    const chunk = cur.chunks[rootIdx];
    const { nodes, bodyOffset } = parseChunk(chunk);
    if (!Number.isInteger(nodeIdx) || nodeIdx < 0 || nodeIdx >= nodes.length) return { ok: false, why: 'no such node of this root' };
    const given = (v) => !(v === undefined || v === null || v === '');
    const q = given(quantity) ? Number(quantity) : null;
    const h = given(health) ? Number(health) : null;
    if (q !== null && !(Number.isFinite(q) && q >= 0)) return { ok: false, why: 'bad quantity' };
    if (h !== null && !(Number.isFinite(h) && h >= -1)) return { ok: false, why: 'bad health' };
    if (q === null && h === null) return { ok: false, why: 'nothing to change' };
    if (nodes[nodeIdx].hasBlob && !reset) return { ok: false, why: 'the item carries saved game state; reset it to edit' };
    const edited = nodes.map((n, i) => {
      const m = reset ? { ...n, hasBlob: 0 } : { ...n };
      if (i === nodeIdx) {
        if (q !== null) m.quantity = q;
        if (h !== null) m.health = h;
      }
      return m;
    });
    const body = reset ? Buffer.alloc(0) : chunk.subarray(bodyOffset);
    const chunks = cur.chunks.map((c, i) => (i === rootIdx ? buildChunk(edited, body) : c));
    const type = nodes[nodeIdx].type;
    const { version } = this.#tx(() => this.#newVersion(boxId, chunks, {
      at, source: 'admin', saveVer: cur.saveVer, note: `edit ${type}${reset ? ' (state reset)' : ''}${admin ? ` by ${admin}` : ''}`,
    }));
    return { ok: true, version, type, reset: !!reset };
  }
}
