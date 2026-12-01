// The game's VPP window over the storage ops (design
// docs/specs/2026-12-01-openzone-storage-vpp-design.md, section 6): the same
// ops as the site, answers an Enforce script can read whole -- no key named
// `class`, no null, refusals with a code -- and the two things only the game
// asks for (placenew, record). Offline, throwaway database and directory.

import { existsSync, mkdtempSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { StorageStore } from '../src/storage-store.js';
import { Xchg } from '../src/storage-xchg.js';
import { storageAdmin } from '../src/storage-admin.js';
import { cutBytes, refusal, storageVpp, treeSummary } from '../src/storage-vpp.js';
import { storageRoutes } from '../src/storage-routes.js';
import { buildChunk } from '../src/storage-wire.js';

const path = join(tmpdir(), `oz-storage-vpp-${process.pid}.sqlite`);
for (const f of [path, `${path}-wal`, `${path}-shm`]) if (existsSync(f)) unlinkSync(f);
const dir = mkdtempSync(join(tmpdir(), 'oz-vpp-xchg-'));

let pass = 0;
let fail = 0;
function ok(what, got, want) {
  if (JSON.stringify(got) === JSON.stringify(want)) {
    pass++;
    console.log(`  ok   ${what}`);
    return;
  }
  fail++;
  console.log(`  FAIL ${what}\n       got  ${JSON.stringify(got)}\n       want ${JSON.stringify(want)}`);
}

// Every key of every object in an answer, at any depth, and whether a value
// anywhere is null: the two things the game cannot read.
function keysOf(v, out = new Set()) {
  if (Array.isArray(v)) v.forEach((x) => keysOf(x, out));
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) {
    out.add(k);
    keysOf(x, out);
  }
  return out;
}
function hasNull(v) {
  if (v === null || v === undefined) return true;
  if (Array.isArray(v)) return v.some(hasNull);
  if (typeof v === 'object') return Object.values(v).some(hasNull);
  return false;
}
const readable = (answer) => !keysOf(answer).has('class') && !hasNull(answer);

const BOX = '-1836652215-591616390-994303877-1955932247';
const BOX2 = '-111-222-333-444';
const GONE = '-555-666-777-888';
const NEW = '-999-1000-1001-1002';
const STASH = 's_4654x10254_76561198000000001';
const node = (type, row, col, parent = -1, extra = {}) => ({ parent, type, locType: 3, slot: -1, row, col, flip: 0, health: 100, quantity: 0, liquid: 0, ammo: 0, hasBlob: 0, ...extra });
const header = (stamp, boxClass = 'OZ_StorageBox_Large') => ({ stamp, boxClass, saveVer: 142 });

const base = new Store(path);
const s = new StorageStore(base);
const at = (m) => `2026-12-01 05:${String(m).padStart(2, '0')}:00`;
s.seen(BOX, { class: 'OZ_StorageBox_Large', pos: '4690.2 339.1 10190.4', at: at(0), by: '76561198000000002' });
s.ingestClose({ boxId: BOX, header: header(at(1)), chunks: [
  buildChunk([node('AKM', -1, -1, -1, { locType: 2, slot: 0, health: 90, hasBlob: 1 }), node('Mag_AKM_30Rnd', 0, 0, 0, { quantity: 30, hasBlob: 1 })], Buffer.from('aa', 'hex')),
  buildChunk([node('TaloonBag_Blue', 0, 4), node('Rag', 0, 0, 0, { quantity: 6, health: 40 })], Buffer.from('bb', 'hex')),
], at: at(2) });
s.seen(BOX2, { class: 'OZ_StorageBox_Medium', pos: '4738.3 338.6 10100.9', at: at(3) });
s.ingestClose({ boxId: BOX2, header: header(at(3), 'OZ_StorageBox_Medium'), chunks: [buildChunk([node('Paper', 0, 0)], Buffer.from('cc', 'hex'))], at: at(4) });
s.seen(GONE, { class: 'OZ_StorageBox_Large', pos: '4665.0 339.0 10403.0', at: '2026-11-29 21:15:00' });
s.ingestClose({ boxId: GONE, header: header('2026-11-29 21:14:00'), chunks: [buildChunk([node('NailBox', 0, 0)], Buffer.from('dd', 'hex')), buildChunk([node('Apple', 0, 1)], Buffer.from('ee', 'hex'))], at: '2026-11-29 21:15:00' });
s.seen(STASH, { by: '76561198000000001', at: at(5) });
s.ingestClose({ boxId: STASH, header: header(at(5), 'OZ_PersonalStash'), chunks: [buildChunk([node('Morphine', 0, 0)], Buffer.from('ff', 'hex'))], at: at(6) });
s.lockerSeen('-752164600-1145197753--884775745--1185021615', { key: '4654x10254', pos: '4654.0 339.4 10254.1', at: at(6), by: '76561198000000003' });
s.events([
  { at: at(7), kind: 'take', box: BOX, uid: '76561198000000002', name: 'Сокіл', type: 'AKM', qty: 1, row: -1, col: -1, slot: '0' },
  { at: at(7), kind: 'open', box: STASH, uid: '76561198000000001', name: 'Lis' },
], 'stand');
s.label(StorageStore.labelKey(BOX), { name: 'Склад біля ангару', place: 'ВПП, ангар 2' });
const shelved = s.park({ boxId: BOX, rootIdx: 1, reason: 'refused', at: at(8) });

// The stand's last storage boot at 05:00: GONE was last seen the day before.
const health = () => ({ xchg: true, auth: true, dbBytes: 432640000, keep: { versions: 12, events: 80 },
  servers: [{ id: 'stand', at: at(9), since: at(0), kinds: { storage: '2026-12-01T05:00:00Z' } }] });
const x = new Xchg(dir);
const admin = storageAdmin({ store: s, xchg: x, push: () => {}, health });
const vpp = storageVpp({ store: s, admin });
const ask = (body) => vpp.handle(body, 'stand');

console.log('vpp: the shapes the game reads');

const list = await ask({ op: 'list', tag: 'boxes' });
ok('list answers, echoes op and tag', [list.ok, list.op, list.tag], [true, 'list', 'boxes']);
ok('list names the boxes and leaves the stash rows to their locker', list.boxes.map((b) => b.id).sort(), [BOX, BOX2, GONE].sort());
const depot = list.boxes.find((b) => b.id === BOX);
ok('a row carries class as cls, the label, the placer and the counts', [depot.cls, depot.name, depot.place, depot.by, depot.byName, depot.roots, depot.kind], ['OZ_StorageBox_Large', 'Склад біля ангару', 'ВПП, ангар 2', '76561198000000002', 'Сокіл', 1, 'box']);
ok('a box seen before the last boot is not in the world', list.boxes.find((b) => b.id === GONE).world, 'no');
ok('one seen after it is', depot.world, 'yes');
ok('the locker carries its stashes by owner', list.lockers.map((l) => [l.anchor, l.stashes.map((x) => [x.owner, x.ownerName])]), [['4654x10254', [['76561198000000001', 'Lis']]]]);
ok('list is readable by the game', readable(list), true);

const box = await ask({ op: 'box', id: BOX });
ok('box answers the row with its cells and the items', [box.ok, box.box.id, box.box.cellsMax >= 0, box.items.length], [true, BOX, true, 2]);
ok('an item is the short shape', box.items[0], { r: 0, n: 0, p: -1, t: 'AKM', loc: 2, slot: 0, row: -1, col: -1, flip: 0, hp: 90, qty: 0, liq: 0, ammo: 0, blob: 1 });
ok('box is readable by the game', readable(box), true);
ok('box names the moment and the source of its current version', [box.box.verAt !== '', box.box.verSource], [true, 'park']);
const stashBox = await ask({ op: 'box', id: STASH });
ok('a stash names its locker', [stashBox.box.kind, stashBox.box.anchor, stashBox.box.lockerId], ['stash', '4654x10254', '-752164600-1145197753--884775745--1185021615']);
ok('a stash is readable by the game', readable(stashBox), true);

const hist = await ask({ op: 'history', id: BOX });
ok('history answers versions and events', [hist.ok, hist.versions.length > 0, hist.events.some((e) => e.kind === 'take' && e.t === 'AKM' && e.name === 'Сокіл')], [true, true, true]);
ok('history is readable by the game', readable(hist), true);
ok('a history event carries no box and no uid (one box, the name is drawn)', hist.events.every((e) => !('box' in e) && !('uid' in e)), true);

const v = hist.versions.map((x) => x.id);
const diff = await ask({ op: 'diff', a: v[0], b: v[v.length - 1] });
ok('diff counts by class with short keys', [diff.ok, diff.gone.every((g) => 't' in g && 'n' in g), readable(diff)], [true, true, true]);

const parked = await ask({ op: 'parked' });
const p = parked.parked.find((x) => x.id === shelved.parked);
ok('a parked root names its box and summarises its tree', [p.box, p.boxName, p.boxCls, p.reason, p.t, p.tree], [BOX, 'Склад біля ангару', 'OZ_StorageBox_Large', 'refused', 'TaloonBag_Blue', 'Rag']);
ok('parked is readable by the game', readable(parked), true);

const found = await ask({ op: 'find', t: 'AKM' });
ok('find names where and who took it last', [found.items.length, found.items[0].box, found.items[0].boxName, found.items[0].world, found.last.name, found.last.box], [1, BOX, 'Склад біля ангару', 'yes', 'Сокіл', BOX]);
const none = await ask({ op: 'find', t: 'Nothing_Here' });
ok('a class nobody took has an empty last, not null', [none.items.length, none.last], [0, { at: '', uid: '', name: '', box: '' }]);
ok('find is readable by the game', readable(found) && readable(none), true);

const player = await ask({ op: 'player', uid: '76561198000000002' });
ok('player answers the name and the events', [player.name, player.events.length], ['Сокіл', 1]);
ok('a player event is what the page draws, no more', Object.keys(player.events[0]).sort(), ['at', 'box', 'col', 'kind', 'qty', 'row', 'slot', 't']);
ok('player counts the moves over all events, not the page of rows', [player.took, player.put, player.last !== ''], [1, 0, true]);
ok('player is readable by the game', readable(player), true);

const health1 = await ask({ op: 'health' });
ok('health is in megabytes with the clean-up counts and the servers', [health1.dbMb, health1.keepVersions, health1.keepEvents, health1.servers.map((x) => x.id)], [412.6, 12, 80, ['stand']]);
ok('health is readable by the game', readable(health1), true);

console.log('vpp: writes and refusals');

const gave = await ask({ op: 'give', id: BOX, t: 'Paper', qty: 2, admin: 'Ведмідь (VPP)' });
ok('give answers the new version and nothing the game cannot read', [gave.ok, gave.version > 0, readable(gave)], [true, true, true]);
const journal = await ask({ op: 'journal' });
ok('the journal names the VPP admin and the box by its label', journal.events.filter((e) => e.kind === 'admin_give').map((e) => [e.admin, e.boxName]), [['Ведмідь (VPP)', 'Склад біля ангару']]);
ok('a journal line is what the page draws, no more', Object.keys(journal.events[0]).sort(), ['admin', 'at', 'box', 'boxName', 'id', 'kind', 'note']);

const stale = await ask({ op: 'shelve', id: BOX, root: 0, version: 1 });
ok('a stale version is refused with its numbers', [stale.ok, stale.code, stale.a1, Number(stale.a2) > 1], [false, 'stale', '1', true]);
const unknown = await ask({ op: 'give', id: '-1-2-3-4', t: 'Paper', qty: 1 });
ok('an unknown box is the code unknown_box', [unknown.ok, unknown.code, unknown.why], [false, 'unknown_box', 'unknown box']);
const edited = await ask({ op: 'edit', id: BOX2, root: 0, node: 0, qty: '', hp: '50', reset: false, version: s.boxOf(BOX2).current_version });
ok('an empty field of an edit means "leave it"', [edited.ok, edited.version > 0], [true, true]);
const nothing = await ask({ op: 'edit', id: BOX2, root: 0, node: 0, qty: '', hp: '', reset: false });
ok('an edit with nothing in it is bad_args', [nothing.ok, nothing.code], [false, 'bad_args']);
const strange = await ask({ op: 'nope' });
ok('an unknown op is unknown_op', [strange.ok, strange.code, strange.op], [false, 'unknown_op', 'nope']);
const absent = await ask({ op: 'restore', id: GONE, to: GONE });
ok('pouring into an absent box is target_absent', [absent.ok, absent.code], [false, 'target_absent']);
ok('every refusal is readable by the game', [stale, unknown, nothing, strange, absent].every(readable), true);

console.log('vpp: what only the game asks for');

const fresh = await ask({ op: 'placenew', from: GONE, to: NEW, cls: 'OZ_StorageBox_Large', pos: '4700.0 339.1 10195.0', by: '76561198000000009', admin: 'Ведмідь (VPP)' });
ok('placenew makes the new box known and pours the old cargo into it', [fresh.ok, fresh.roots, fresh.left], [true, 2, 0]);
ok('the new box stands where the game put it, in the world', [s.boxOf(NEW).pos, (await ask({ op: 'list' })).boxes.find((b) => b.id === NEW).world], ['4700.0 339.1 10195.0', 'yes']);
ok('and holds the cargo', s.itemsOf(NEW).filter((it) => it.parent === -1).map((it) => it.type).sort(), ['Apple', 'NailBox']);
const badNew = await ask({ op: 'placenew', from: GONE, to: 'not-an-id', cls: 'OZ_StorageBox_Large', pos: '', by: '' });
ok('placenew refuses a bad id', [badNew.ok, badNew.code], [false, 'bad_args']);

s.events([{ at: at(30), kind: 'admin_moved', box: BOX2, uid: '76561198000000009', name: 'Ведмідь', admin: 'Ведмідь (VPP)', type: 'OZ_StorageBox_Medium', note: '4701.5 339.1 10196.2' }], 'stand');
ok('an admin_moved event moves the box in the record', s.boxOf(BOX2).pos, '4701.5 339.1 10196.2');
ok('and is an admin line of the journal', (await ask({ op: 'journal' })).events.some((e) => e.kind === 'admin_moved' && e.admin === 'Ведмідь (VPP)'), true);

const rec = await ask({ op: 'record', kind: 'kit', id: '', note: 'OZ_StorageBoxKit_Medium to Вовк, hands', admin: 'Ведмідь (VPP)' });
ok('record writes one admin line', [rec.ok, (await ask({ op: 'journal' })).events.some((e) => e.kind === 'admin_kit' && e.note.includes('Вовк'))], [true, true]);
const recBad = await ask({ op: 'record', kind: 'Drop Table', id: '', note: '' });
ok('record refuses a kind that is not a word', [recBad.ok, recBad.code], [false, 'bad_args']);

console.log('vpp: helpers and the route');

ok('cutBytes keeps whole letters', [cutBytes('абв', 5), cutBytes('абв', 4), Buffer.byteLength(cutBytes('ґ'.repeat(400), 300), 'utf8') <= 300], ['а…', '…', true]);
ok('treeSummary counts and drops the root once', treeSummary('["TaloonBag_Blue","Rag","Rag","Morphine"]', 'TaloonBag_Blue'), 'Rag ×2, Morphine');
ok('treeSummary survives a broken list', treeSummary('nope', 'X'), '');
ok('refusal maps the room sentence', refusal('no room: 3 cell(s) free, AKM needs 2×5'), { ok: false, code: 'no_room', why: 'no room: 3 cell(s) free, AKM needs 2×5', a1: '3', a2: 'AKM', a3: '2×5' });

const routes = storageRoutes({ store: s, xchg: x, admin });
const viaRoute = await routes['/v1/storage/vpp']({ Json: { op: 'list', tag: 't1' }, ServerId: 'stand' });
ok('the route answers through the same ops', [viaRoute.ok, viaRoute.tag, viaRoute.boxes.length > 0], [true, 't1', true]);
const offRoute = await storageRoutes({ store: s, xchg: null, admin })['/v1/storage/vpp']({ Json: { op: 'list', tag: 't2' }, ServerId: 'stand' });
ok('without storage the route refuses with the code off', [offRoute.ok, offRoute.code, offRoute.tag], [false, 'off', 't2']);

console.log(`\n${pass} passed, ${fail} failed`);
base.close();
rmSync(dir, { recursive: true, force: true });
process.exit(fail ? 1 : 0);
