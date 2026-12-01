// The storage ops as the game's VPP window asks for them (design
// docs/specs/2026-12-01-openzone-storage-vpp-design.md, section 6). They are
// the very ops the site and the CLI call (storage-admin.js), so the three
// surfaces cannot disagree; only the answers are reshaped for Enforce Script:
//
// - no key named `class`: it is a keyword there, and a field of that name
//   cannot be declared, so the game would silently lose it (`cls` instead);
// - no null and no missing number: the game's JSON reader fills a field it
//   cannot read with whatever lies in memory (core's OZ_ConfigBase header);
// - only what the pages draw, so a busy server's list stays small on the
//   way to the client.
//
// A refusal keeps the site's English words in `why` and adds a `code` with up
// to three values (`a1`..`a3`): the page words those in the admin's own
// language. `tag` comes back as it was sent.

import { Xchg } from './storage-xchg.js';
import { StorageStore } from './storage-store.js';
import { stampNow } from './storage-wire.js';

const str = (v) => (v === null || v === undefined ? '' : String(v));
const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

// A string cut to `max` BYTES of UTF-8 without splitting a character: the
// game draws a half letter as nothing, and the rest of the line with it.
export function cutBytes(s, max) {
  const text = str(s);
  if (Buffer.byteLength(text, 'utf8') <= max) return text;
  let out = '';
  for (const ch of text) {
    if (Buffer.byteLength(out + ch + '…', 'utf8') > max) break;
    out += ch;
  }
  return `${out}…`;
}

// "Rag ×6, Morphine": the classes of a parked root's tree other than the root
// itself, counted, in the order they first appear.
export function treeSummary(types, rootType) {
  let list = [];
  try {
    list = JSON.parse(str(types));
  } catch {
    list = [];
  }
  if (!Array.isArray(list)) list = [];
  const rest = list.map(str);
  const at = rest.indexOf(str(rootType));
  if (at >= 0) rest.splice(at, 1);
  const counts = new Map();
  for (const t of rest) counts.set(t, (counts.get(t) || 0) + 1);
  const words = [...counts].map(([t, n]) => (n > 1 ? `${t} ×${n}` : t));
  return cutBytes(words.join(', '), 300);
}

// The site's refusals, one pattern each, to a code the page can word. The
// numbers ride in a1..a3. An unknown sentence is `other`, its words intact.
const REFUSALS = [
  [/^unknown (box|locker)$/, 'unknown_box'],
  [/^unknown target box$/, 'unknown_target'],
  [/^the target box is open; close it first$/, 'target_open'],
  [/^the box is open; close it first$/, 'box_open'],
  [/^the box moved on: you are looking at version (\d+), it is at (\d+)/, 'stale'],
  [/^no room: (\d+) cell\(s\) free, (\S+) needs (\d+×\d+)$/, 'no_room'],
  [/^no room: (\d+) cell\(s\) free in the target(?:, no slot left)?, its smallest root needs (\d+)$/, 'no_room_target'],
  [/^the target is not in the world either/, 'target_absent'],
  [/^the box is in the world; (close|remove) it with the live command instead$/, 'in_world'],
  [/^the stash's locker is in the world/, 'in_world'],
  [/^no server has booted storage yet/, 'no_boot'],
  [/has never heard of this stash's locker/, 'no_locker'],
  [/^the box is not open$/, 'not_open'],
  [/^(no such parked root|already returned)$/, 'unknown_parked'],
  [/^there is nothing in it to restore$/, 'empty_source'],
  [/^bad class name$/, 'bad_class'],
  [/^(bad quantity|bad health|nothing to change|bad root index|no root of this box was named)$/, 'bad_args'],
  [/^the item carries saved game state; reset it to edit$/, 'has_state'],
  [/^the same box$/, 'same_box'],
  [/^no such (version|root|node)/, 'gone'],
  [/^(the box is gone|the bytes of the root are gone)$/, 'gone'],
  [/^storage not configured$/, 'off'],
];

export function refusal(why, code = '') {
  const words = str(why);
  if (code) return { ok: false, code, why: words, a1: '', a2: '', a3: '' };
  for (const [re, c] of REFUSALS) {
    const m = re.exec(words);
    if (m) return { ok: false, code: c, why: words, a1: str(m[1]), a2: str(m[2]), a3: str(m[3]) };
  }
  return { ok: false, code: 'other', why: words, a1: '', a2: '', a3: '' };
}

const boxRow = (b) => ({
  id: str(b.box_id),
  cls: str(b.class),
  kind: str(b.kind || 'box'),
  pos: str(b.pos),
  status: str(b.status),
  world: str(b.in_world || 'unknown'),
  boot: str(b.world_boot),
  name: str(b.name),
  place: str(b.place),
  by: str(b.placed_by),
  byName: str(b.placed_by_name),
  at: str(b.placed_at),
  seen: str(b.last_seen_at),
  removed: str(b.removed_at),
  ver: num(b.current_version),
  items: num(b.entities),
  roots: num(b.roots),
  owner: str(b.owner),
  ownerName: str(b.owner_name),
  anchor: str(b.anchor),
});

const stashRow = (x) => ({
  id: str(x.box_id),
  owner: str(x.owner),
  ownerName: str(x.owner_name),
  items: num(x.entities),
  roots: num(x.roots),
  status: str(x.status),
  seen: str(x.last_seen_at),
});

const lockerRow = (l) => ({
  anchor: str(l.anchor),
  id: str(l.id),
  pos: str(l.pos),
  name: str(l.name),
  place: str(l.place),
  by: str(l.placed_by),
  byName: str(l.placed_by_name),
  at: str(l.placed_at),
  status: str(l.status),
  world: str(l.in_world || 'unknown'),
  seen: str(l.last_seen_at),
  stashes: (l.stashes || []).map(stashRow),
});

const itemRow = (it) => ({
  r: num(it.root_idx),
  n: num(it.node_idx),
  p: num(it.parent),
  t: str(it.type),
  loc: num(it.loc_type),
  slot: num(it.slot),
  row: num(it.row),
  col: num(it.col),
  flip: num(it.flip),
  hp: num(it.health),
  qty: num(it.quantity),
  liq: num(it.liquid),
  ammo: num(it.ammo),
  blob: num(it.has_blob),
});

const versionRow = (v) => ({
  id: num(v.id),
  at: str(v.created_at || v.stamp),
  source: str(v.source),
  roots: num(v.roots),
  items: num(v.entities),
  note: cutBytes(v.note, 300),
});

const eventRow = (e) => ({
  id: num(e.id),
  at: str(e.at),
  kind: str(e.kind),
  box: str(e.box_id),
  uid: str(e.uid),
  name: str(e.name),
  t: str(e.type),
  qty: num(e.qty),
  row: Number.isInteger(e.row) ? e.row : -1,
  col: Number.isInteger(e.col) ? e.col : -1,
  slot: str(e.slot),
  note: cutBytes(e.note, 300),
  admin: str(e.admin),
});

// AN EVENT AS EACH PAGE DRAWS IT, AND NOTHING MORE. The answers reach the admin's game
// at tens of kilobytes a second (measured on the stand 2026-12-02: the bridge answered a
// player in 4 ms, the 72 KB of it took 1.9 s to arrive, and a 204-byte answer behind it
// waited as long), so a field a page never draws is time the admin waits.
const pick = (row, keys) => Object.fromEntries(keys.map((k) => [k, row[k]]));
// Players: the player's own uid and name are the answer's, once; the page draws no note.
const playerRow = (e) => pick(eventRow(e), ['at', 'kind', 'box', 't', 'qty', 'row', 'col', 'slot']);
// History: one box, so no box; the page names the player, not his uid.
const historyRow = (e) => pick(eventRow(e), ['id', 'at', 'kind', 'name', 't', 'qty', 'row', 'col', 'slot', 'note', 'admin']);
// Journal: who, what, which box and the note, shorter.
const journalRow = (e) => ({ ...pick(eventRow(e), ['id', 'at', 'kind', 'box', 'admin']), note: cutBytes(e.note, 200) });

// What a write answers: the numbers a page needs to say what happened.
const written = (r) => ({
  ok: true,
  version: num(r.version),
  fromVersion: num(r.fromVersion),
  toVersion: num(r.toVersion),
  roots: num(r.roots),
  left: num(r.left),
  parked: num(r.parked),
  status: str(r.status),
  type: str(r.type),
});

const KIND = /^[a-z_]{1,24}$/;

export function storageVpp({ store, admin }) {
  // The labels and the decorated rows of every box, once per request that
  // needs to name boxes it was not asked about (the shelf, the finds).
  const named = (server) => {
    const rows = admin.boxes({ server });
    const byId = new Map();
    for (const b of rows.boxes) byId.set(b.box_id, b);
    return byId;
  };
  const labelOf = (byId, id) => {
    const b = byId.get(str(id));
    return b ? str(b.name) : '';
  };

  const ops = {
    list: ({ server }) => {
      const r = admin.boxes({ server });
      const boot = r.boxes.length ? str(r.boxes[0].world_boot) : '';
      return {
        ok: true,
        boot,
        boxes: r.boxes.filter((b) => b.kind !== 'stash').map(boxRow),
        lockers: (r.lockers || []).map(lockerRow),
      };
    },

    box: ({ id, server }) => {
      const r = admin.box({ id, server });
      if (!r.ok) return r;
      const row = boxRow(r.box);
      const cells = r.box.cells || {};
      row.cellsUsed = num(cells.used);
      row.cellsMax = num(cells.max);
      row.cellsUnknown = num(cells.unknown);
      row.lockerId = r.box.locker ? str(r.box.locker.id) : '';
      row.lockerPos = r.box.locker ? str(r.box.locker.pos) : '';
      row.siblings = (r.box.siblings || []).map(stashRow);
      // The current version's moment and source, for the card's "30.11 22:41 · session end".
      const now = (r.versions || [])[0] || null;
      row.verAt = now ? str(now.created_at || now.stamp) : '';
      row.verSource = now ? str(now.source) : '';
      return { ok: true, box: row, items: (r.items || []).map(itemRow) };
    },

    history: ({ id, limit }) => {
      const r = admin.history({ id, limit: limit || 200 });
      if (!r.ok) return r;
      return { ok: true, id: str(id), versions: r.versions.map(versionRow), events: r.events.map(historyRow) };
    },

    diff: ({ a, b }) => {
      const r = admin.diff({ a, b });
      const pair = (x) => ({ t: str(x.type), n: num(x.n) });
      return { ok: true, a: num(r.a), b: num(r.b), gone: (r.gone || []).map(pair), came: (r.came || []).map(pair) };
    },

    parked: ({ server }) => {
      const r = admin.parked();
      const byId = named(server);
      return {
        ok: true,
        parked: r.parked.map((p) => {
          const b = byId.get(str(p.box_id));
          return {
            id: num(p.id),
            box: str(p.box_id),
            boxName: b ? str(b.name) : '',
            boxCls: b ? str(b.class) : '',
            at: str(p.parked_at),
            reason: str(p.reason),
            t: str(p.type),
            tree: treeSummary(p.types, p.type),
            from: num(p.from_version),
          };
        }),
      };
    },

    find: ({ t, server }) => {
      const r = admin.find({ type: t });
      const byId = named(server);
      const last = r.last || null;
      return {
        ok: true,
        t: str(t),
        items: r.items.map((it) => {
          const b = byId.get(str(it.box_id));
          return {
            box: str(it.box_id),
            boxName: b ? str(b.name) : '',
            boxCls: str(it.box_class),
            kind: Xchg.splitId(it.box_id).kind,
            status: str(it.status),
            world: b ? str(b.in_world || 'unknown') : 'unknown',
            pos: str(it.pos),
            r: num(it.root_idx),
            loc: num(it.loc_type),
            slot: num(it.slot),
            row: num(it.row),
            col: num(it.col),
            qty: num(it.quantity),
            hp: num(it.health),
          };
        }),
        last: { at: str(last && last.at), uid: str(last && last.uid), name: str(last && last.name), box: str(last && last.box_id) },
      };
    },

    // The page's list shows the newest 150 moves; its counts come from all of them.
    player: ({ uid, limit }) => {
      const r = admin.player({ uid, limit: limit || 150 });
      const moves = store.movesBy(str(uid));
      return { ok: true, uid: str(uid), name: str(r.name), took: moves.took, put: moves.put, last: moves.last, events: r.events.map(playerRow) };
    },

    journal: ({ limit, server }) => {
      const r = admin.journal({ limit: limit || 150, server });
      const byId = named(server);
      return {
        ok: true,
        events: r.events.map((e) => ({ ...journalRow(e), boxName: labelOf(byId, e.box_id) })),
      };
    },

    health: () => {
      const h = admin.health();
      return {
        ok: true,
        xchg: !!h.xchg,
        auth: !!h.auth,
        dbMb: Math.round((num(h.dbBytes) / 1048576) * 10) / 10,
        keepVersions: num(h.keep && h.keep.versions),
        keepEvents: num(h.keep && h.keep.events),
        servers: (h.servers || []).map((x) => ({ id: str(x.id), at: str(x.at) })),
        open: (h.open || []).map((o) => ({ id: str(o.box_id), cls: str(o.class), seen: str(o.last_seen_at) })),
      };
    },

    label: ({ id, name, place, admin: who }) => {
      const r = admin.label({ id, name, place, admin: who });
      if (!r.ok) return r;
      return { ok: true, id: str(id), name: str(r.name), place: str(r.place) };
    },

    give: (a) => admin.give({ id: a.id, type: a.t, qty: a.qty, admin: a.admin, server: a.server }),
    empty: (a) => admin.empty({ id: a.id, admin: a.admin }),
    // The game's letter always carries both fields (Enforce writes every
    // field); an empty one means "leave it", as on the site.
    edit: (a) => admin.edit({
      id: a.id, root: a.root, node: a.node, version: a.version, admin: a.admin, reset: a.reset === true,
      quantity: str(a.qty).trim() === '' ? undefined : str(a.qty).trim(),
      health: str(a.hp).trim() === '' ? undefined : str(a.hp).trim(),
    }),
    shelve: (a) => admin.shelve({ id: a.id, root: a.root, version: a.version, admin: a.admin }),
    move: (a) => admin.move({ from: a.id, root: a.root, to: a.to, version: a.version, admin: a.admin }),
    rollback: (a) => admin.rollback({ id: a.id, version: a.version, admin: a.admin }),
    restore: (a) => admin.restore({ id: a.id, to: a.to, admin: a.admin, server: a.server }),
    unstick: (a) => admin.unstick({ id: a.id, admin: a.admin, server: a.server }),
    archive: (a) => admin.archive({ id: a.id, admin: a.admin, server: a.server }),
    unpark: (a) => admin.unpark({ parked: a.parked, admin: a.admin }),
    discard: (a) => admin.discard({ parked: a.parked, admin: a.admin }),

    // The game has just placed `to` for the admin: known from now on, in the
    // world from now on, then poured into in the same call (section 6.3).
    placenew: ({ from, to, cls, pos, by, admin: who, server }) => {
      if (!Xchg.isBoxId(to) || !Xchg.isBoxId(from)) return refusal('bad box id', 'bad_args');
      store.seen(str(to), { class: str(cls), pos: str(pos), at: stampNow(), by: str(by) });
      return admin.restore({ id: from, to, admin: who, server });
    },

    // One admin line for what the game did by itself (report, close, remove,
    // kit): the journal shows the VPP's work beside the site's.
    record: ({ kind, id, note, admin: who }) => {
      const k = str(kind);
      if (!KIND.test(k)) return refusal('bad kind', 'bad_args');
      store.events([{ at: stampNow(), kind: `admin_${k}`, box: str(id), admin: str(who), note: cutBytes(note, 500) }], 'admin');
      return { ok: true };
    },
  };

  const WRITES = new Set(['give', 'empty', 'edit', 'shelve', 'move', 'rollback', 'restore', 'unstick', 'archive', 'unpark', 'discard', 'placenew']);

  return {
    ops: Object.keys(ops),
    async handle(json, serverId) {
      const body = json && typeof json === 'object' ? json : {};
      const op = str(body.op);
      const tag = str(body.tag);
      const fn = Object.prototype.hasOwnProperty.call(ops, op) ? ops[op] : null;
      let answer;
      if (!fn) answer = refusal(`unknown op: ${op}`, 'unknown_op');
      else {
        try {
          const r = await fn({ ...body, admin: str(body.admin || 'vpp'), server: str(serverId || body.server || '') });
          if (!r) answer = refusal('no answer');
          else if (r.ok === false && r.code) answer = { ...r, why: str(r.why), a1: str(r.a1), a2: str(r.a2), a3: str(r.a3) };
          else if (r.ok === false) answer = refusal(r.why);
          else if (WRITES.has(op)) answer = written(r);
          else answer = r;
        } catch (e) {
          console.warn(`[storage] vpp ${op}: ${e.message}`);
          answer = refusal(`${op} failed: ${e.message}`);
        }
      }
      return { ...answer, op, tag };
    },
  };
}

// The key a label is filed under, for the tests and the page alike.
export const labelKey = (id) => StorageStore.labelKey(id);
