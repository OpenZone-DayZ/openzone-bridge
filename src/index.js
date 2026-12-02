// OpenZone Bridge.
//
// DISCORD IS THE SOURCE OF TRUTH. The game does not keep conversations; it
// asks for them and shows what comes back. A message a player sends is not in
// the conversation until Discord has it — which is why the game sees its own
// message only after it comes back down the poll. That is the point, not a
// delay to be optimised away.
//
// The bridge keeps an index (which thread is which conversation, which Discord
// account is which SteamID) and a tail cache of recent messages, because
// Discord's rate limits make re-reading a thread on every page open
// impossible. Neither is an authority: anything the cache has not seen is
// simply not shown.

import { config as loadEnv } from 'dotenv';
import { HOME } from './home.js';
import { byteClip, stamp, GAME_STR_MAX } from './clip.js';
import { Store, snowflake } from './store.js';
import { StorageStore } from './storage-store.js';
import { Xchg } from './storage-xchg.js';
import { storageRoutes } from './storage-routes.js';
import { storageAdmin } from './storage-admin.js';
import { runKeep } from './storage-keep.js';
import { storageAuth } from './storage-auth.js';
import { adminWeb } from './admin-web.js';
import { ResearchStore } from './research-store.js';
import { ResearchXchg } from './research-xchg.js';
import { researchRoutes } from './research-routes.js';
import { researchAdmin } from './research-admin.js';
import { CoreStore } from './core-store.js';
import { coreAdmin } from './core-admin.js';
import { CLASSES_FILE, classSizes, storeClassDump } from './core-classes.js';
import { statSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { openPage, olderFromStore, toLine, fillFromTail, untilStamp, isAnon } from './history.js';
import { fillMirror } from './mirror.js';
import { DiscordSide } from './discord.js';
import { HttpSide } from './http.js';
import { LinkCodes } from './codes.js';
import { Roles } from './roles.js';
import { RolesMirror } from './roles-mirror.js';
import { News, BODY_MAX } from './news.js';
import { Personas } from './personas.js';

// .env beside the bridge, whatever the current directory is.
loadEnv({ path: join(HOME, '.env') });

// Store timestamps are UTC written as "YYYY-MM-DD HH:MM:SS". Date.parse
// reads a space-separated stamp as LOCAL time, which silently shifted the
// history window by the machine's offset -- so the parse is explicit.
function parseAt(at) {
  const s = String(at);
  // Two stamp dialects live in the index: the old writer kept the raw
  // toISOString (with T and Z), the newer one writes "YYYY-MM-DD HH:MM:SS"
  // in UTC. A parser that chokes on one of them returns 0, and 0 passes
  // every window check at once -- measured live as "the whole history in
  // one page".
  const t = Date.parse(s.includes('T') ? s : s.replace(' ', 'T') + 'Z');
  return Number.isFinite(t) ? t : 0;
}


function need(name) {
  const v = process.env[name];
  if (!v) {
    console.error(`[bridge] ${name} is missing from .env — see SETUP.md`);
    process.exit(1);
  }
  return v;
}

// THE DISCORD FOUR ARE OPTIONAL, THE SECRET IS NOT (TZ-2 R2.6).
//
// need() stood on all five and the bridge refused to start without a bot
// token -- so chat, news, factions and the wipe, every one of which lives in
// this bot's own database, were as optional as a Discord application. The
// owner asked for the lowest rung: with no token the HTTP side and the store
// run exactly as they do with one, and the guild side is a stub that says so.
//
// The three ids beside the token are only ever read by that stub, so they are
// demanded together with it: half a Discord configuration is a mistake worth
// naming, an absent one is a mode.
const token = String(process.env.DISCORD_BOT_TOKEN || '').trim();
const needBot = (name) => (token ? need(name) : String(process.env[name] || ''));

// A non-numeric or non-positive override falls back to the default instead
// of becoming NaN -- a NaN cut-off compares false to every date, and keep()
// (storage-keep.js) would then treat every non-current version and every
// event as older than it, deleting the whole history on the first run.
const days = (name, dflt) => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : dflt;
};

const cfg = {
  token,
  clientId: needBot('DISCORD_CLIENT_ID'),
  guildId: needBot('DISCORD_GUILD_ID'),
  parentChannelId: needBot('DISCORD_PARENT_CHANNEL_ID'),
  port: Number(process.env.BRIDGE_PORT || 8787),
  // Loopback by default: the DayZ server is the only party that talks here
  // and the secret rides in a plain-http body. 0.0.0.0 behind a terminator.
  host: process.env.BRIDGE_HOST || '127.0.0.1',
  secret: need('OZ_SHARED_SECRET'),
  // Under ten: see the note in http.js -- the game's request dies at 10 s.
  holdSeconds: Number(process.env.POLL_HOLD_SECONDS || 8),
  // The store (TZ-2 R6.1). Path from .env, never logged (R6.3); beside the
  // bridge by default; a relative BRIDGE_DB is still relative to the
  // current directory.
  dbPath: process.env.BRIDGE_DB || join(HOME, 'state', 'bridge.sqlite'),
  // Optional: the Discord roles whose holders count as bridge admins
  // alongside the Administrator permission (personas, /openzone) and, with
  // sign-in on, as admins of the storage web. One or more ids, separated by
  // commas or spaces.
  adminRoleIds: String(process.env.DISCORD_ADMIN_ROLE_ID || '').split(/[\s,]+/).filter(Boolean),
  // Storage boxes (design 2026-09-19). The exchange directory is the game
  // server's $profile:OpenZone/Storage/xchg; unset, the storage routes
  // refuse and boxes stay unavailable in the game.
  storageXchgDir: process.env.STORAGE_XCHG_DIR || '',
  storageKeepVersionsDays: days('STORAGE_KEEP_VERSIONS_DAYS', 14),
  storageKeepEventsDays: days('STORAGE_KEEP_EVENTS_DAYS', 90),
  // Research configs (design 2026-09-20). RESEARCH_DIR is the game server's
  // $profile:OpenZone; the exchange directory is research/xchg under it
  // unless RESEARCH_XCHG_DIR says otherwise. Unset, the research routes
  // refuse and the game keeps retrying its boot letter, quietly.
  researchDir: process.env.RESEARCH_DIR || '',
  // The game server's profiles/OpenZone directory: where the core writes
  // its class dump at every start. The research directory is the same one.
  profileDir: String(process.env.PROFILE_DIR || process.env.RESEARCH_DIR || '').trim(),
  researchXchgDir: process.env.RESEARCH_XCHG_DIR || '',
  researchKeepVersionsDays: days('RESEARCH_KEEP_VERSIONS_DAYS', 30),
  researchKeepEventsDays: days('RESEARCH_KEEP_EVENTS_DAYS', 90),
  // The folders the class index is built from on this host (';'-separated).
  // The storage admin web (design section 15): its own port on loopback,
  // 0 = off; ADMIN_URL is the page's outside address and turns Discord
  // sign-in on, which then needs the client secret.
  adminPort: Number(process.env.ADMIN_PORT ?? 8788) || 0,
  adminUrl: String(process.env.ADMIN_URL || '').trim().replace(/\/+$/, ''),
  // The map page of the admin site: the world's size in metres (the
  // coordinate grid) and, optionally, a map image to draw under it.
  adminMapImage: String(process.env.ADMIN_MAP_IMAGE || '').trim(),
  adminMapSize: Number(process.env.ADMIN_MAP_SIZE) || 15360,
  oauthSecret: String(process.env.DISCORD_CLIENT_SECRET || '').trim(),
};

const store = new Store(cfg.dbPath);
// The server's own facts (the kinds it booted, its class dump), apart from
// any mod's tables.
const core = new CoreStore(store);
const storage = new StorageStore(store);
// A BAD OR UNMOUNTED DIRECTORY MUST NOT STOP THE WHOLE BRIDGE. This used to
// let `new Xchg` and the boot sweep throw straight out of module load -- a
// typo'd path or a share not yet mounted killed chat, news and roles along
// with storage. Now storage alone refuses, and says why.
let xchg = null;
if (cfg.storageXchgDir) {
  try {
    xchg = new Xchg(cfg.storageXchgDir);
    const swept = xchg.sweep(storage.knownIds());
    console.log(`[storage] exchange directory ready${swept.length ? `, swept ${swept.length} file(s)` : ''}`);
  } catch (e) {
    xchg = null;
    console.error(`[storage] STORAGE_XCHG_DIR is not usable (${e.code || e.message}): storage routes refuse until it is`);
  }
} else {
  console.log('[storage] STORAGE_XCHG_DIR is not set: storage routes refuse, boxes stay unavailable in the game');
}

// A live command for the game's storage sink: queued for every server's
// next poll and the held poll woken at once.
const storagePush = (obj) => {
  queuePush(null, obj, 'storage');
  http?.wake();
};
// When each game server last polled, for the health page: the one sign
// that the engine side is alive that SQL cannot give.
const lastPoll = new Map();

// Which kinds each game server RUNS: a kind's boot letter after the
// server's start (its Fresh poll) says its mod is loaded; a server that
// started and never booted a kind does not have that mod, and the admin
// site blocks that kind's section. Kept in the database, because a bridge
// restart must not forget a storage mod that boots only with the server.
const serverKinds = new Map();
const SERVER_KINDS_KEY = 'servers';
function loadServerKinds() {
  const row = core.metaGet(SERVER_KINDS_KEY) || research.metaGet(SERVER_KINDS_KEY);
  if (!row) return;
  try {
    for (const [id, v] of Object.entries(JSON.parse(row.value))) serverKinds.set(id, { since: String(v.since || ''), kinds: { ...(v.kinds || {}) } });
  } catch {
    // a broken row is an empty memory, not a dead bridge
  }
}
function saveServerKinds() {
  core.metaSet(SERVER_KINDS_KEY, JSON.stringify(Object.fromEntries(serverKinds)));
}
// The core's class dump, read into the index the site checks against:
// once per server since the bridge started, again after the game restarts
// (the core writes the file before its bridge client's first poll).
const classesRead = new Set();
function readClassesOf(sid) {
  try {
    const r = storeClassDump(core, cfg.profileDir, sid);
    if (r) console.log(`[core] classes of ${sid}: ${r.count} from ${r.file}, written ${r.at}`);
    else if (cfg.profileDir) console.log(`[core] classes of ${sid}: no ${CLASSES_FILE} under ${cfg.profileDir} (the core writes it when its bridge is on)`);
  } catch (e) {
    console.warn(`[core] classes of ${sid}: ${e.message}`);
  }
}
function serverStarted(id) {
  serverKinds.set(id, { since: new Date().toISOString(), kinds: {} });
  saveServerKinds();
  console.log(`[bridge] ${id} started fresh: its kinds are forgotten until they boot`);
}
function serverBooted(id, kind, at = new Date()) {
  const entry = serverKinds.get(id) || { since: '', kinds: {} };
  const first = !entry.kinds[kind];
  entry.kinds[kind] = at.toISOString();
  serverKinds.set(id, entry);
  saveServerKinds();
  if (first) console.log(`[bridge] ${id} runs ${kind}`);
}
// What the site's server switch and the health pages show: every server the
// bridge REMEMBERS, not only the ones that have polled since it started.
// Listing only lastPoll threw away the very memory loadServerKinds had just
// read back: with the game server down, a restarted bridge reported no
// servers, so the boxes page could not name a boot to judge presence against
// and every box read "world unknown" (measured 2026-09-22). `at` empty is
// the honest way to say "remembered, but silent since the bridge started".
const serversInfo = () => {
  const ids = new Set([...lastPoll.keys(), ...serverKinds.keys()]);
  return [...ids].map((id) => ({
    id,
    at: lastPoll.get(id) || '',
    since: serverKinds.get(id)?.since || '',
    kinds: { ...(serverKinds.get(id)?.kinds || {}) },
  }));
};
// A boot route wrapped so an accepted boot marks the kind on its server.
// The time is taken before the letter is handled: whatever the handler
// stamps as seen (storage-store.js, boot) is then at or after it, and a
// box last seen earlier was not in the world at that boot.
const marksKind = (kind, fn) => async (body) => {
  const at = new Date();
  const out = await fn(body);
  if (out && out.ok) serverBooted(String(body.ServerId || ''), kind, at);
  return out;
};
const dbBytes = (path) => {
  let n = 0;
  for (const p of [path, `${path}-wal`]) {
    try {
      n += statSync(p).size;
    } catch {
      // not there yet
    }
  }
  return n;
};
// Whether sign-in actually turned on, not just whether ADMIN_URL was set --
// the admin block further down can still leave it off (a bad URL, a
// missing secret) and never flips this. Declared here, beside the function
// that reads it, because storageHealth only runs later at call time, by
// which point the admin block has had its chance to set it true.
let webAuth = false;
const storageHealth = () => ({
  xchg: !!xchg,
  auth: webAuth,
  dbBytes: dbBytes(cfg.dbPath),
  servers: serversInfo(),
  // COUNTED WHEN IT IS READ, and only the health page reads it: nearly every
  // page asks here for `servers` alone, and this walks the whole journal --
  // half a second at three million events, with the bridge answering nobody
  // (measured 2026-12-02).
  get keep() {
    return storage.keepPreview({ versionsDays: cfg.storageKeepVersionsDays, eventsDays: cfg.storageKeepEventsDays });
  },
  map: { size: cfg.adminMapSize, image: !!cfg.adminMapImage && existsSync(cfg.adminMapImage) },
});
const storageAdminOps = storageAdmin({ store: storage, xchg, push: storagePush, health: storageHealth, sizes: (sid) => classSizes(core, sid) });

// Research: the same shape as storage -- a bad or missing directory turns
// the kind off with one line and never the bridge.
const research = new ResearchStore(store);
let researchXchg = null;
if (cfg.researchDir) {
  try {
    researchXchg = new ResearchXchg(cfg.researchDir, cfg.researchXchgDir);
    const swept = researchXchg.sweep(research.keepTokens());
    console.log(`[research] ${cfg.researchDir} ready${swept.length ? `, swept ${swept.length} file(s)` : ''}`);
  } catch (e) {
    researchXchg = null;
    console.error(`[research] RESEARCH_DIR is not usable (${e.code || e.message}): research routes refuse until it is`);
  }
} else {
  console.log('[research] RESEARCH_DIR is not set: research routes refuse, the game keeps its configs to itself');
}
const researchPush = (obj) => {
  queuePush(null, obj, 'research');
  http?.wake();
};
const researchStatus = () => ({
  booted: researchRoutesSide.booted(),
  servers: serversInfo(),
  keep: research.keepPreview({ versionsDays: cfg.researchKeepVersionsDays, eventsDays: cfg.researchKeepEventsDays }),
});
const researchAdminOps = researchAdmin({ store: research, xchg: researchXchg, push: researchPush, status: researchStatus });
const researchRoutesSide = researchRoutes({ store: research, xchg: researchXchg, admin: researchAdminOps });
const coreAdminOps = coreAdmin({ store: core, servers: serversInfo, profileDir: cfg.profileDir });
if (cfg.profileDir) console.log(`[core] profile directory ${cfg.profileDir}: the class dump is read at each server's first poll`);
else console.log('[core] PROFILE_DIR (or RESEARCH_DIR) is not set: no class index, the editors check nothing');
loadServerKinds();

// OUR OWN ID FOR A RECORD, and it is deliberately not Discord's (TZ-2 R6.4).
//
// A Discord messageId is a MUTABLE POINTER, not an identity: any strategy
// that reposts a line -- a mirror switched on and backfilled, a thread
// rebuilt after deletion -- changes it, and everything keyed by it comes
// loose. A record needs a name that belongs to the record.
//
// Shape: "o" + milliseconds + counter. Sortable by time like a snowflake, so
// existing code that orders by id keeps working; the counter makes two lines
// in the same millisecond distinct. The prefix keeps ours visually apart from
// Discord's 19-digit numbers in any log or state file.
let ownSeq = 0;
function ownId() {
  ownSeq = (ownSeq + 1) % 100000;
  return `o${Date.now()}${String(ownSeq).padStart(5, '0')}`;
}

// The same trick for a group key, which is minted once and never changes.
let groupN = 0;
function groupSeq() {
  groupN = (groupN + 1) % 1296;
  return groupN.toString(36).padStart(2, '0');
}

let http;
// Same reason as http above: the news routes below close over this name,
// and main() only builds the instance once the store is ready to hand it.
let news;

const discord = new DiscordSide(cfg, store, (key, msg) => {
  const stored = store.addMessage(key, msg);
  // Already seen: the gateway hands our own webhook posts back to us, and
  // without this the same line would reach the game twice.
  if (!stored) return;
  http?.wake();
});

// The code table lives here and the Discord side redeems against it, so the
// bot never owns state the HTTP side cannot see.
const codes = new LinkCodes(store);
discord.useCodes(codes);

// THE ROLES HOME IS THE STORE (TZ-2 section 15). Empty tables are seeded
// from the defaults; after that the tables are the truth.
const roles = new Roles(store);
{
  const boot = roles.bootstrap();
  let said = `[roles] catalog: ${roles.factions().length} factions from ${boot.source}`;
  if (boot.grew.length) said += `; new in this version: ${boot.grew.join(', ')}`;
  console.log(said);
}

// Discord follows the tables when a server mirrors the kind `roles`.
// anyMirrored() is declared further down; it is only ever CALLED after the
// module has finished loading, so the reference is safe.
const rolesMirror = new RolesMirror(roles, store, { isOn: () => anyMirrored('roles') });
discord.useRoles(roles);
discord.useRolesMirror(rolesMirror);
// The store is their home.
const personas = new Personas(store);
discord.usePersonas(personas);

// Реєстр мусить уміти спитати, чи прив'язаний акаунт: без цього роль на
// комусь, хто ніколи не заходив у гру, рахувалась би як претензія на
// лідерство й знімала б його з живого лідера.
// A link is how a character first becomes somebody the bot knows: the row
// is made on the spot (a plain stalker of the lowest rank) and, when the
// roles mirror is on, the guild member gets the roles to match.
store.onLink = (steamId) => {
  roles.ensureMember(steamId);
  rolesMirror.projectMember(discord.guild, steamId, 'first link').catch((e) => {
    console.warn(`[roles] could not project the new link: ${e.message}`);
  });
};

// THE NOTEBOOK IS NOT HERE, AND MUST NOT BE BROUGHT HERE.
//
// This said "Discord is the truth for it, same doctrine as chat -- the
// owner's decision of 2026-08-28". That decision was written down and never
// built: there is no notes route, no notes storage and no notebook thread in
// this file or in discord.js. Notes have lived on the DEVICE the whole time,
// in OZ_PDA_Base.m_NotesJson, and the game's handler never once asks the
// bridge about them.
//
// The decision was then REVERSED (TZ-2 R1.2): the device is their home, and
// Discord may only ever be a mirror of it, off by default. The reason is the
// doctrine the whole device stands on -- steal the PDA and you get exactly
// what is written on it -- and R3.3 spells out the cost of the mirror:
// a private thread is visible to any moderator holding MANAGE_THREADS, so
// turning it on hands every player's notes to the guild staff.
//
// The comment is kept, rather than deleted, because it nearly cost a
// rewrite: read as a statement of fact it invites someone to "restore" a
// path the owner has since cancelled.

// Members of a conversation, as Discord ids, skipping whoever has not linked.
function discordIdsOf(members) {
  return members.map((uid) => store.linkOf(uid)?.discordId).filter(Boolean);
}

// WHAT TO CALL SOMEBODY THE GAME CANNOT NAME (review 2026-09-28).
//
// GAME-FACING ONLY -- Members and every line's Who, the fields the PDA
// itself renders. This used to fall all the way back to the raw Steam64
// when neither the game name nor a linked Discord name was known, on the
// theory that a nameless member is a hole on the screen with no way to fill
// it. True, and the wrong fix: the id it filled that hole with is another
// player's account, on screen for anybody who ever opened the list. Empty
// instead -- the PDA renders its own localized placeholder for a name it
// does not have, same as it already does for other unknowns.
//
// The only caller today (Members, ~line below) is exactly this game-facing
// case. If a Discord-facing need ever shows up -- a thread title, a log
// line -- it must NOT reuse this: build it from store.nameOf/linkOf directly
// at that call site, with the Steam64 fallback this function no longer has.
function nameFor(uid) {
  if (!uid) return '';
  return store.nameOf(uid) || store.linkOf(uid)?.discordName || '';
}

// THE ROW FIRST, AND THE THREAD ONLY IF THE GUILD IS MEANT TO SEE IT.
//
// A private thread used to be created for every conversation whether the
// server mirrored chat or not: its title ("<name> & <name>") and its member
// list went into the guild for talks the server had explicitly decided to
// keep out of it -- the failure this file calls unrecoverable a few hundred
// lines down. And when Discord refused, the whole route answered 500 and
// nothing was stored at all, so a scripted NPC's pager line could vanish
// over a rate limit.
//
// The conversation is ours; Discord is a surface. Turning the mirror on
// later builds the missing threads (mirror.js).
async function startConversation(key, kind, title, members, serverId, owner = '') {
  store.putConvo(key, {
    threadId: '',
    kind,
    title,
    members,
    // WHO FOUNDED IT, AS A FIELD (TZ-5 R-F4.4). Read out of the key before,
    // which made founding untransferable and left a permadeath's group
    // undeletable by anybody. Empty for kinds that have no founder.
    owner,
    createdAt: new Date().toISOString(),
  });
  await bindThread(key, serverId);
  return key;
}

// The Discord thread of a conversation, when chat is mirrored for the server
// that is asking. Best effort by design: a conversation with no thread reads
// and writes perfectly well in game.
async function bindThread(key, serverId) {
  const c = store.convo(key);
  if (!c || !mirrored(serverId, 'chat')) return null;
  // The zone is a CHANNEL, built by ensureZoneChannel at boot, never a
  // thread minted here. If that channel failed to come up (Discord down, no
  // Manage Channels) the zone convo has no threadId yet, and without this
  // guard the next zone line falls through to ensureThread, which reads the
  // key as not starting with `g:` and mints a PRIVATE thread for the town
  // square. Self-healing on the next boot, but a private thread should never
  // exist for a conversation everyone is a member of.
  if (c.kind === 'zone') return null;
  try {
    const th = await discord.ensureThread(key, c.title || key, discordIdsOf(c.members));
    // The id the call came back with, always: a thread rebuilt after a
    // deletion used to be created and then dropped on the floor, and say()
    // kept posting into the id that no longer existed.
    if (th && c.threadId !== th.id) {
      c.threadId = th.id;
      store.putConvo(key, c);
    }
    return th;
  } catch (err) {
    console.warn(`[chat] ${key} has no thread in the guild (${err.message}); the conversation lives in the store`);
    return null;
  }
}

// Shared map marks are couriers, not backups: five minutes on the wire,
// then the message is deleted -- from Discord first, then from the store,
// so neither reopening nor /older can resurrect it. Owner's decision
// 2026-08-29: without the TTL, chats turn into permanent marker vaults.
// One-shot pushes outside the message store: a toast the game shows once.
// Memory only -- a missed toast is a shrug, the invite itself persists in
// the store and shows up in the chat list anyway.
const pendingPushes = [];
let pushSeq = 0;
const pushSeen = new Map(); // ServerId -> last seq handed out
function queuePush(uid, line, kind = 'chat') {
  pushSeq += 1;
  // uid null -- розголос: конверт їде кожному серверу один раз, а вже гра
  // рознесе його всім своїм гравцям.
  pendingPushes.push({ seq: pushSeq, uid, kind, json: JSON.stringify(line) });
  if (pendingPushes.length > 200) pendingPushes.splice(0, pendingPushes.length - 200);
}

// THE PUSH ENVELOPE HAS THE SAME CEILING AS EVERY OTHER STRING VALUE (review
// 2026-09-28, contract 4b; see clip.js).
//
// A chat push's Json is not one string, it is Text wrapped in Uid/Id/At/Who/
// Mine/AUid/Kind/Title/Anon -- and Text alone is already byteClip'd to
// GAME_STR_MAX bytes by the time a line reaches here (send/npc-say). Wrap a
// 1000-byte Text in those other fields and the serialized object clears the
// engine's 1023-byte ceiling on a string VALUE, the same effect the roster
// split below measured for a different field: JsonFileLoader cuts it
// mid-character, and the game drops the line rather than showing it short.
//
// So the WHOLE object is measured, not Text alone, and only Text gives up
// the bytes: shrinking it is a truncated line with Clipped set, a broken
// object is nothing at all. The stored line this came from is untouched --
// open() and older() serve it whole, however long that is.
function fitChatPush(line, max = GAME_STR_MAX) {
  let json = JSON.stringify(line);
  if (Buffer.byteLength(json, 'utf8') <= max) return json;

  line.Clipped = true;
  // JSON escaping can grow a string past its own byte length (every " or \
  // costs one more byte once escaped), so each cut re-measures the WHOLE
  // serialized object instead of trusting arithmetic on Text alone. Text
  // only ever gets shorter here, so this converges.
  json = JSON.stringify(line);
  while (Buffer.byteLength(json, 'utf8') > max && line.Text) {
    const over = Buffer.byteLength(json, 'utf8') - max;
    const bytes = Buffer.byteLength(line.Text, 'utf8');
    line.Text = byteClip(line.Text, Math.max(0, bytes - over));
    json = JSON.stringify(line);
  }
  return json;
}

// How long a shared map mark lives in a conversation before the sweep
// deletes it (TZ-4 R-D6.1). A setting, not a constant: MARK_TTL_SECONDS in
// .env, 5 minutes when unset.
const MARK_TTL_MS = Math.max(30, Number(process.env.MARK_TTL_SECONDS) || 300) * 1000;
const markStale = (m) => typeof m.text === 'string' && m.text.startsWith('[MARK] ')
  && parseAt(m.at) > 0 && parseAt(m.at) < Date.now() - MARK_TTL_MS;

const selfGranted = new Set();
async function sweepMarks() {
  for (const gone of store.expiredMarks(Date.now() - MARK_TTL_MS, parseAt)) {
    // THE STORE ROW GOES EITHER WAY, and Discord is best effort.
    //
    // This used to hand Discord the bridge's OWN id for the message -- the
    // only id a line the game sent ever had here -- so the delete failed,
    // the row was never dropped, and the same mark was retried and logged
    // every thirty seconds for as long as the bridge ran. Now the delete
    // only happens when the echo told us which Discord message it became,
    // and the courier leaves the store regardless.
    if (gone.threadId && gone.discordId) {
      try {
        await discord.deleteMessage(gone.threadId, gone.discordId);
      } catch (err) {
        // Missing Permissions: the bot cannot delete webhook posts without
        // Manage Messages -- try to grant itself a channel overwrite once
        // (it owns these channels) and leave this mark for the next sweep,
        // which then has the permission. If Discord refuses that too, the
        // guild owner has to tick the box.
        if (err?.code === 50013 && !selfGranted.has(gone.threadId)) {
          selfGranted.add(gone.threadId);
          try {
            const ch = await discord.client.channels.fetch(gone.threadId);
            const target = ch.isThread() ? ch.parent : ch;
            await target.permissionOverwrites.edit(discord.client.user.id, { ManageMessages: true });
            console.log(`[marks] granted itself Manage Messages in #${target.name}`);
            continue;
          } catch (e2) {
            console.warn(`[marks] cannot self-grant Manage Messages (${e2.message}); ask the guild owner to enable it for the bot role`);
          }
        } else if (err?.code !== 10008 && err?.code !== 50013) {
          // 10008 Unknown Message: somebody beat us to it, which is fine.
          console.warn(`[marks] ttl delete failed: ${err.message}`);
        }
      }
    }
    store.dropMessage(gone.key, gone.id);
  }
}
setInterval(() => sweepMarks().catch((e) => console.warn(`[marks] sweep: ${e.message}`)), 30000);

// Invites past their lifetime go the same way marks do (TZ-4 R-D3.3).
setInterval(() => {
  try {
    const gone = store.sweepInvites();
    if (gone > 0) console.log(`[chat] ${gone} expired invite(s) swept`);
  } catch (e) {
    console.warn(`[chat] invite sweep: ${e.message}`);
  }
}, 60000);

// WHAT DISCORD CAN BE ASKED ABOUT, and it is never our own id.
//
// A line the game sent is stored under "o<ms><seq>" (R6.4); Discord cannot
// resolve that, so every attempt to page deeper than our tail failed silently
// for any conversation whose oldest stored line came from the game -- which is
// the ordinary case. The echo now writes the snowflake down (discord.js), and
// this is where it is read back. Empty means "we cannot ask", which is an
// honest "no more" rather than a broken request.
function anchorOf(key, id) {
  if (!id) return '';
  const m = store.messageOf(key, id);
  return String(m?.dId || '') || snowflake(id);
}

// WHOSE GROUP THIS IS (TZ-5 R-F4.4). The field when there is one; the key's
// prefix for a row written before the field existed and never touched since
// -- the store's migration fills those in at start, and this is the belt to
// that pair of braces. A conversation that is not a group has no founder.
function ownerOf(c, key) {
  if (!c || c.kind !== 'group') return '';
  if (c.owner) return c.owner;
  if (!key.startsWith('g:')) return '';
  const cut = key.indexOf(':', 2);
  return cut > 2 ? key.slice(2, cut) : '';
}

async function pairFreeze(a, b, frozen) {
  if (!a || !b) return { Error: 'no_chat' };
  // EVERY direct conversation the pair has, not the first one found. The key
  // is derived from CHARACTER keys, so one pair of accounts can hold several
  // -- a permadeath makes a new one -- and the rest stayed writable while the
  // contact was supposed to be broken.
  for (const c of store.convosAll()) {
    if (c.kind !== 'direct') continue;
    if (!c.members.includes(a) || !c.members.includes(b)) continue;

    c.pairFrozen = frozen;
    store.putConvo(c.key, c);
    // The freeze itself is ours and always answers; the guild's lock is the
    // surface, and with no bot there is no surface (R2.6).
    if (c.threadId && discord.configured) {
      try { await discord.lockThread(c.threadId, frozen); }
      catch (err) { console.warn(`[chat] thread lock failed: ${err.message}`); }
    }
  }
  // None yet -- nothing to freeze, and that is fine.
  return { ok: true };
}

const routes = {
  ...storageRoutes({ store: storage, xchg, admin: storageAdminOps }),
  // The server's own admin side: the kind `core` of the site and the CLI.
  '/v1/core/admin': async ({ Json }) => {
    const op = String(Json?.op || '');
    const fn = Object.prototype.hasOwnProperty.call(coreAdminOps, op) ? coreAdminOps[op] : null;
    if (typeof fn !== 'function') return { ok: false, why: `unknown op: ${op}` };
    try {
      return await fn({ ...Json, admin: String(Json?.admin || 'cli') });
    } catch (e) {
      console.warn(`[core] admin ${op}: ${e.message}`);
      return { ok: false, why: `${op} failed: ${e.message}` };
    }
  },
  ...researchRoutesSide.routes,

  // --- chat ---

  '/v1/chat/list': async ({ Json }) => {
    const { Uid: uid, Until: untilRaw } = Json;
    // A frozen device reads its owner's account AS OF the freeze stamp:
    // everything newer is invisible, and the flag tells the client the
    // whole page is a reading room. The cut is done here on every request
    // instead of being cached on the device -- a cache would burn with the
    // server restart, while Discord remembers everything.
    const until = untilRaw ? parseAt(untilRaw) : 0;
    // The zone pins itself on top: it is the one conversation everybody
    // has, and burying it under private ones would hide the town square.
    const items = store.convosOf(uid)
      // A conversation born AFTER the freeze does not exist for the
      // capsule -- not even as a title in the list. The zone is exempt:
      // its createdAt is the bridge's install date, not the town
      // square's founding.
      .filter((c) => !until || c.kind === 'zone' || !c.createdAt || parseAt(c.createdAt) <= until)
      .sort((a, b) => (a.kind === 'zone' ? -1 : 0) - (b.kind === 'zone' ? -1 : 0))
      .map((c) => {
      // One indexed row per conversation, freeze stamp included. This used
      // to read and parse up to a thousand lines of every conversation the
      // player is in, on every list, to show the last one.
      const tail = store.tailOf(c.key, 1, untilStamp(until))[0];
      return {
        Id: c.key,
        Kind: c.kind,
        Title: c.title,
        Desc: c.desc || '',
        LastAt: tail?.at || '',
        LastText: tail?.text || '',
      };
    });
    const invites = until ? [] : store.invitesOf(uid)
      .map((i) => {
        const ic = store.convo(i.key);
        return ic ? { Id: i.key, Title: ic.title, From: store.nameOf(i.from) || '' } : null;
      })
      .filter(Boolean);

    return { Items: items, Invites: invites, Frozen: !!until };
  },

  '/v1/chat/open': async ({ Json }) => {
    const { Uid: uid, Id: key, Limit: limit, Until: untilRaw } = Json;
    const c = store.convo(key);
    if (!c || !Store.memberOf(c, uid)) return { Error: 'no_chat' };
    const until = untilRaw ? parseAt(untilRaw) : 0;

    // A PAGE IS A COUNT OF LINES (TZ-4 R-D2.1): the newest ChatHistoryOpen
    // of them, and "more" is what the store knows, not a guess about a full
    // tail. When the store's whole tail fits on this page, Discord is asked
    // once whether anything lies deeper -- that is the only way the flag
    // stays a fact for a conversation older than our memory (R-D2.4).
    const page = openPage({ store, key, uid, limit, until });
    // A courier past its five minutes is not shown, whatever the sweep has
    // got round to (TZ-4 R-D6.1). Filtered BEFORE More/Before are settled:
    // a page can be nothing but expired marks, and answering More: false
    // off the unfiltered page then reads as an empty conversation with no
    // way to load older lines, when the store in fact has more beyond it.
    const shown = page.lines.filter((l) => !markStale({ text: l.Text, at: l.At }));
    let more = page.more || shown.length < page.lines.length;
    const anchor = anchorOf(key, page.before);
    if (!more && c.threadId && anchor) {
      try {
        more = await discord.hasOlder(c.threadId, anchor);
      } catch (err) {
        console.warn(`[chat] hasOlder failed: ${err.message}`);
      }
    }

    return {
      Id: key,
      Kind: c.kind,
      Title: c.title,
      Desc: c.desc || '',
      // GAME names first: the Zone knows one identity, and the Discord nick
      // is not it. The nick only fills in for people the game never saw.
      Members: c.kind === 'zone' ? [] : c.members.map(nameFor),
      More: more,
      Before: page.before,
      Owner: ownerOf(c, key) === uid,
      Frozen: !!until || (c.kind === 'direct' && !!c.pairFrozen),
      Lines: shown,
    };
  },

  // Older history, one page per call. Served from the store while it still
  // has older lines, then from the Discord thread itself -- Discord is the
  // truth and the only party that remembers past our tail.
  '/v1/chat/older': async ({ Json }) => {
    const { Uid: uid, Id: key, Before: before, Limit: limit, Until: untilRaw } = Json;
    const c = store.convo(key);
    if (!c || !Store.memberOf(c, uid)) return { Error: 'no_chat' };
    const until = untilRaw ? parseAt(untilRaw) : 0;

    const page = Math.min(Math.max(Number(limit) || 20, 1), 100);

    // 1) the store first: the page of lines before the current top
    // (TZ-4 R-D2.2). Whether more exist is read, not guessed; at the
    // store's edge Discord is asked, because it alone remembers deeper.
    const fromStore = olderFromStore({ store, key, uid, before, limit: page, until });
    if (fromStore) {
      let more = fromStore.more;
      const anchor = anchorOf(key, fromStore.before);
      if (!more && fromStore.atStoreEdge && c.threadId && anchor) {
        try {
          more = await discord.hasOlder(c.threadId, anchor);
        } catch (err) {
          console.warn(`[chat] hasOlder failed: ${err.message}`);
        }
      }
      return {
        Id: key,
        More: more,
        Before: fromStore.before,
        Lines: fromStore.lines,
      };
    }

    // 2) the thread itself
    const anchor = anchorOf(key, before);
    // No thread, or an anchor Discord cannot resolve: this is the bottom of
    // what anybody can show, and saying so beats a request that fails.
    if (!c.threadId || (before && !anchor)) return { Id: key, More: false, Before: before || '', Lines: [] };
    try {
      // One more than the page: the extra line, if it exists, is the fact
      // behind "more" (R-D2.4) and is not shown.
      let lines = await discord.fetchOlder(c.threadId, anchor, page + 1);
      const deeper = lines.length > page;
      if (deeper) lines = lines.slice(lines.length - page);

      // The store still knows the author of anything inside its tail, and
      // the Discord page overlaps the tail at its edge. Filling those in
      // from the tail costs one map lookup and recovers every game-relayed
      // line that has not aged out yet -- the ones Discord itself cannot
      // attribute, because a webhook post carries no author but a name.
      fillFromTail(lines, store.tailOf(key, 200));
      // The anchor id already sits below the freeze stamp, so Discord pages
      // are pre-freeze by construction -- the filter only guards the edge
      // where the anchor itself was the oldest stored line.
      if (until) lines = lines.filter((m) => parseAt(m.at) <= until);
      // Stale marks deeper than the store tail: the sweep only walks the
      // store, so history is the one place they could still leak through.
      lines = lines.filter((m) => !markStale(m));
      // MINE IS DECIDED BY UID, NEVER BY NAME.
      //
      // This compared the reader's CURRENT name to the name on the line, and
      // both halves of that were wrong: rename yourself and your own history
      // stops being yours, and a namesake inherits it along with the accent
      // stripe. Names are the player's to change and the admin's to reuse;
      // only the id is nobody's to take.
      //
      // Unknown author -> not mine, no colour. A line that renders neutral is
      // a line nobody is lying about; the tiers above recover every case
      // where the answer is actually knowable.
      return {
        Id: key,
        More: deeper,
        Before: lines[0]?.id || before || '',
        Lines: lines.map((m) => toLine(m, uid)),
      };
    } catch (err) {
      console.warn(`[chat] older fetch failed: ${err.message}`);
      return { Error: 'discord_down' };
    }
  },

  '/v1/chat/start': async ({ Json, ServerId }) => {
    const { Uid: uid, Name: name, OtherUid: otherUid, OtherName: otherName } = Json;
    store.rememberName(uid, name);
    store.rememberName(otherUid, otherName);

    // The id comes from the CHARACTER keys, not the SteamIDs: after a
    // permadeath the same account is a different person, and a key derived
    // from the pair of SteamIDs would drop that new character straight into
    // the dead one's conversation, history and all. Membership below stays
    // SteamIDs -- it is the account that reads and writes.
    const key = Store.directKey(Json.MyKey || uid, Json.OtherKey || otherUid);
    const c = store.convo(key);
    if (c) return { Id: key };
    await startConversation(key, 'direct', `${name} & ${otherName}`, [uid, otherUid], ServerId);
    return { Id: key };
  },

  '/v1/chat/group_new': async ({ Json, ServerId }) => {
    const { Uid: uid, Title: title, Desc: desc, Max: max } = Json;

    // HOW MANY GROUPS THIS DEVICE MAY FOUND (TZ-4 R-F1.6). The number comes
    // from the device's profile in the game; the count lives here, because
    // groups do. Zero or absent means no ceiling.
    const ceiling = Number(max) || 0;
    if (ceiling > 0) {
      // LIVE, AND CURRENTLY FOUNDED BY THIS UID (review 2026-09-28). The
      // key's prefix used to be the whole test, which over-counted two ways:
      // group_del never removes the row, only archives it (members: [],
      // archived: true, a few lines down), and a founder's group PASSES to
      // another member on permadeath (wipePlayer, below) while the key --
      // minted once -- keeps the old founder's prefix forever. create, then
      // delete, two groups (the usual ceiling) left `groups_full` for good.
      // ownerOf reads the CURRENT founder off the record, falling back to
      // the prefix only for a row written before that field existed.
      const mine = store.convosAll().filter((c) => c.kind === 'group' && !c.archived && ownerOf(c, c.key) === uid).length;
      if (mine >= ceiling) return { Error: 'groups_full' };
    }

    // Minted once and for good -- the founder's uid is in it forever -- so
    // two group_new calls in the same millisecond must not arrive at the
    // same key: the second used to overwrite the first's row and leave its
    // thread orphaned in the guild. Millisecond plus a counter, like ownId.
    const key = `g:${uid}:${Date.now().toString(36)}${groupSeq()}`;
    await startConversation(key, 'group', title || 'group', [uid], ServerId, uid);
    if (desc) {
      const c = store.convo(key);
      c.desc = byteClip(desc, 200);
      store.putConvo(key, c);
    }
    return { Id: key };
  },

  // Name and description of an existing group. Any member may edit: a group
  // small enough to fit a PDA screen runs on trust, not on ownership.
  '/v1/chat/group_edit': async ({ Json }) => {
    const { Uid: uid, Id: key, Title: title, Desc: desc } = Json;
    const c = store.convo(key);
    if (!c || !c.members.includes(uid)) return { Error: 'no_chat' };
    if (c.kind !== 'group') return { Error: 'not_group' };

    if (title && title !== c.title) {
      c.title = byteClip(title, 100);
      // The thread wears the same name people see in game. A rename that
      // fails in Discord is not fatal: the store is what the game lists.
      //
      // Guarded like every other guild door (R2.6): with no bot there is no
      // thread to rename and #needBot() throws, so every group rename logged
      // "thread rename failed: Discord is not configured" -- a warning that
      // reads as a fault and is not one.
      if (c.threadId && discord.configured) {
        try {
          await discord.renameThread(c.threadId, c.title);
        } catch (err) {
          console.warn(`[chat] thread rename failed: ${err.message}`);
        }
      }
    }
    if (desc !== undefined) c.desc = byteClip(desc, 200);

    store.putConvo(key, c);
    return { ok: true };
  },

  // A group ends when a member ends it: index entry and tail go at once,
  // and the thread follows -- the town square (zone) and direct talks have
  // no delete on purpose.
  '/v1/chat/group_del': async ({ Json }) => {
    const { Uid: uid, Id: key } = Json;
    const c = store.convo(key);
    if (!c || !c.members.includes(uid)) return { Error: 'no_chat' };
    if (c.kind !== 'group') return { Error: 'not_group' };
    // Deleting is the FOUNDER's act alone (owner's decision 2026-08-29), and
    // the founder is now the RECORD's, not the key's: founding passes on a
    // permadeath (R-F4.4), and a key cannot be rewritten.
    if (ownerOf(c, key) !== uid) return { Error: 'not_owner' };

    // ARCHIVED, NOT DESTROYED (TZ-4 R-D4.2). Deleting used to take the
    // thread and every member's copy of the talk with it. Now the group
    // simply has nobody in it: it leaves every list, its lines stay home,
    // its invites go, and the Discord thread is locked and archived.
    c.archived = true;
    c.members = [];
    store.putConvo(key, c);
    store.dropInvitesOf(key);

    if (c.threadId) {
      try {
        await discord.archiveThread(c.threadId, `group deleted by ${uid}`);
      } catch (err) {
        console.warn(`[chat] group thread archive failed: ${err.message}`);
      }
    }
    return { ok: true };
  },

  // The PAGER: a one-way line from a scripted NPC to one player. The game
  // server is the only caller (it holds the shared secret); the thread is
  // the usual Discord truth, the webhook wears the NPC's name, and the
  // conversation kind 'npc' makes every reader treat it as receive-only.
  '/v1/npc/say': async ({ Json, ServerId }) => {
    const { NpcId: npcId, Name: npcName, Uid: uid, Text: text } = Json;
    if (!npcId || !uid) return { Error: 'no_chat' };

    const key = `npc:${npcId}:${uid}`;
    let c = store.convo(key);
    if (!c) {
      await startConversation(key, 'npc', npcName || npcId, [uid], ServerId);
      c = store.convo(key);
    }
    // The NPC may be renamed between mod versions; the pager follows.
    if (npcName && c.title !== npcName) {
      c.title = npcName;
      store.putConvo(key, c);
    }

    // HOME FIRST, exactly like an ordinary line (TZ-2 R1.1: chat lives in
    // the bot). The pager used to depend on the Discord echo to exist at
    // all, so with the mirror off a scripted NPC would speak into nothing
    // and the player's device would never show the line.
    //
    // uid stays null and the game shows the NPC's name in the Who column --
    // the same mechanics the anonymous zone shout uses.
    const npcMirrored = mirrored(ServerId, 'chat');

    const line = store.addMessage(key, {
      id: ownId(),
      at: stamp(),
      uid: null,
      who: npcName || npcId,
      text: byteClip(text),
      fromDiscord: false,
      inDiscord: npcMirrored,
    });
    if (line) http?.wake();

    if (npcMirrored) {
      try {
        // The thread may not exist yet: the mirror can have been turned on
        // after this pager conversation was born.
        if (!c.threadId) await bindThread(key, ServerId);
        const threadId = store.convo(key)?.threadId || '';
        if (!threadId) throw new Error('no thread in the guild');
        await discord.say(threadId, npcName || npcId, byteClip(text), null, line?.id);
      } catch (err) {
        if (line) store.setInDiscord(key, line.id, false);
        console.warn(`[npc] stored but not mirrored: ${err.message}`);
      }
    }

    return { ok: true };
  },

  // A broken contact freezes the DIRECT conversation between the two:
  // readable, but mute -- in the game and in the Discord thread alike.
  // A fresh handshake thaws it. Groups are untouched (owner's decision
  // 2026-08-29).
  '/v1/chat/pair_freeze': async ({ Json }) => pairFreeze(Json.A, Json.B, true),
  '/v1/chat/pair_thaw': async ({ Json }) => pairFreeze(Json.A, Json.B, false),

  '/v1/chat/group_add': async ({ Json }) => {
    const { Uid: uid, Id: key, OtherUid: otherUid, Max: max } = Json;
    const c = store.convo(key);
    if (!c || !c.members.includes(uid)) return { Error: 'no_chat' };
    if (c.kind !== 'group') return { Error: 'not_group' };
    if (c.members.includes(otherUid)) return { Error: 'already_in' };

    // The ceiling comes from the game's Tuning.json with every invite; the
    // bridge only holds the roster. Zero (or absent) means no ceiling.
    // SEATS PROMISED COUNT (TZ-4 R-D3.1): members plus the invites still
    // standing, or a full group could be over-invited and the last ones to
    // click would find no room.
    const ceiling = Number.isInteger(max) ? max : 0;
    if (ceiling > 0 && c.members.length + store.inviteCount(key) >= ceiling) {
      return { Error: 'group_full' };
    }
    // Remembered on the conversation so the check can be repeated when the
    // invite is accepted (R-D3.2): the roster may have changed in between.
    if (ceiling !== (c.max || 0)) {
      c.max = ceiling;
      store.putConvo(key, c);
    }

    // Nobody lands in a group unasked (owner's decision 2026-08-29): the
    // add files an INVITE, membership waits for the invitee's own click.
    // The toast rides the ordinary chat-push pipe -- the HUD already knows
    // how to ring about a line. The invite lives TtlS seconds (R-D3.3), a
    // number the game takes from its tuning; zero keeps it forever.
    store.addInvite(key, otherUid, uid, Number(Json.TtlS) || 0);
    queuePush(otherUid, {
      Uid: otherUid,
      Id: '',
      At: stamp(),
      Who: store.nameOf(uid) || '',
      Text: `Запрошення до групи «${c.title}»`,
      Mine: false,
      // ADDITIVE (review 2026-09-28, contract 4c): Text alone is what every
      // client up to now has shown, and stays exactly as it was. Kind and
      // Title let a newer PDA render the toast as an invite in its own right
      // -- the same way Kind already tells an ordinary chat push which
      // conversation kind a line belongs to (below, in the poll drain).
      Kind: 'invite',
      Title: c.title,
    });
    return { ok: true };
  },

  '/v1/chat/invite_accept': async ({ Json, ServerId }) => {
    const { Uid: uid, Id: key } = Json;
    if (!store.hasInvite(key, uid)) return { Error: 'no_chat' };
    const c = store.convo(key);
    if (!c) {
      store.dropInvite(key, uid);
      return { Error: 'no_chat' };
    }

    // CHECKED AGAIN AT ACCEPTANCE (TZ-4 R-D3.2): the roster may have filled
    // up since the invite was written. The invite stays, so a seat that
    // frees up later can still be taken.
    if ((c.max || 0) > 0 && !c.members.includes(uid) && c.members.length >= c.max) {
      return { Error: 'group_full' };
    }
    store.dropInvite(key, uid);

    if (!c.members.includes(uid)) {
      c.members.push(uid);
      store.putConvo(key, c);
    }
    // The new member joins the thread, and whatever thread id comes back is
    // written down -- the result used to be discarded, so a thread rebuilt
    // here was never spoken into again.
    await bindThread(key, ServerId);
    return { ok: true };
  },

  '/v1/chat/invite_decline': async ({ Json }) => {
    store.dropInvite(Json.Id, Json.Uid);
    return { ok: true };
  },

  '/v1/chat/group_leave': async ({ Json }) => {
    const { Uid: uid, Id: key } = Json;
    const c = store.convo(key);
    if (!c || !c.members.includes(uid)) return { Error: 'no_chat' };
    if (c.kind !== 'group') return { Error: 'not_group' };
    // The founder does not leave -- he deletes.
    if (ownerOf(c, key) === uid) return { Error: 'not_owner' };

    c.members = c.members.filter((m) => m !== uid);
    store.putConvo(key, c);

    // Out of the game's group means out of its thread (TZ-4 R-D4.1). A
    // failure here is logged, not fatal: the roster is already right, and
    // the next ensureThread would not re-add a non-member anyway.
    const left = store.linkOf(uid);
    if (c.threadId && left && discord.configured) {
      try {
        await discord.removeFromThread(c.threadId, left.discordId);
      } catch (err) {
        console.warn(`[chat] could not remove ${uid} from the thread: ${err.message}`);
      }
    }
    return { ok: true };
  },

  '/v1/chat/send': async ({ Json, ServerId }) => {
    const { Uid: uid, Name: name, Id: key, Text: text, Anon: anon } = Json;
    store.rememberName(uid, name);
    const c = store.convo(key);
    if (!c || !Store.memberOf(c, uid)) return { Error: 'no_chat' };

    // A frozen pair reads its history and says nothing new.
    if (c.kind === 'direct' && c.pairFrozen) return { Error: 'read_only' };

    // The pager is one-way by design: NPC lines come in, nothing goes out.
    // The game hides the input, and this is the fence for a client that
    // did not.
    if (c.kind === 'npc') return { Error: 'read_only' };

    // ANONYMOUS is a zone-chat right, not a general one: in a private
    // conversation the other side chose WHO they talk to, and stripping
    // the name there would break that choice. In the zone anyone may
    // shout into the dark -- the owner asked for exactly this.
    //
    // Anonymity means the echo is claimed by nobody: no expect is filed,
    // the stored line keeps uid null, and even the sender's own device
    // shows it as not-theirs. Deniability is the point. The real sender
    // is in the game server's log, nowhere else.
    // STORED FIRST, MIRRORED SECOND. The order is the whole point.
    //
    // This used to read "sent, not stored: it becomes part of the
    // conversation when Discord hands it back over the gateway". That made
    // Discord the HOME of the chat, not its surface -- and it is why turning
    // Discord off used to mean losing chat rather than moving it (TZ-2 §2).
    // With the mirror off, a line sent that way went nowhere and was kept
    // nowhere: the player watched his own words disappear.
    //
    // Now the record is ours from the moment it exists, and Discord is one
    // more place it may also appear.
    const anonLine = !!(anon && c.kind === 'zone');
    const who = anonLine ? 'Невідомий сталкер' : name;

    // Anonymity means the line is claimed by nobody: uid stays null, and even
    // the sender's own device shows it as not-theirs. Deniability is the
    // point. The real sender is in the game server's log, nowhere else.
    const author = anonLine ? null : uid;

    // Whether this line will also exist in Discord decides whether the store
    // is allowed to drop it later. Read BEFORE the post, because the answer
    // is about the configuration, not about whether the post succeeded: a
    // guild that refused us is not a guild that has the line.
    const alsoInDiscord = mirrored(ServerId, 'chat');

    const stored = store.addMessage(key, {
      id: ownId(),
      at: stamp(),
      uid: author,
      who,
      text: byteClip(text),
      fromDiscord: false,
      inDiscord: alsoInDiscord,
      // Contract 4a (review 2026-09-28): a field of its own, so a client can
      // tell an anonymous line from an ordinary one without pattern-matching
      // Who against the placeholder name. isAnon() (history.js) still treats
      // the placeholder as anonymous too, for every line stored before this
      // field existed.
      anon: anonLine,
    });
    if (stored) http?.wake();

    // MIRROR IS A SURFACE, AND FAILING TO REACH IT IS NOT LOSING THE LINE.
    //
    // The line is already home. If the guild refuses -- rate limit, missing
    // permission, deleted thread -- we say so in the log and still answer ok,
    // because from the player's side the message WAS delivered: it is in his
    // conversation and every other member will read it.
    if (alsoInDiscord) {
      try {
        // A conversation born while the mirror was off has no thread yet.
        if (!c.threadId) await bindThread(key, ServerId);
        const threadId = store.convo(key)?.threadId || '';
        if (!threadId) throw new Error('no thread in the guild');
        await discord.say(threadId, who, text, author, stored?.id);
      } catch (err) {
        // The guild refused, so the line is NOT there -- say so in the
        // record, or the store would later drop it believing Discord has a
        // copy that does not exist.
        if (stored) store.setInDiscord(key, stored.id, false);
        console.warn(`[chat] stored but not mirrored: ${err.message}`);
      }
    }

    return { ok: true };
  },

  // Permadeath: the game asks, the bridge executes its half. Faction
  // lifecycle deliberately has NO route -- factions are born and die only
  // through the bot commands (owner's decision 2026-08-30).
  '/v1/player/wipe': async ({ Json, ServerId }) => {
    const r = await wipePlayer(Json.Uid, ServerId);

    // WHO STARTED IT decides who still has work to do. From the game's own
    // admin console (FromGame) the game has already frozen the character
    // and sealed his devices, and a push back would do it a second time.
    // From anywhere else — the bot command, an admin tool — the game has
    // heard nothing yet, and without this line a wipe reset the Discord
    // roles while every PDA of the dead character kept working.
    if (r.ok && !Json.FromGame) queuePush(null, { Uid: Json.Uid }, 'wipe');

    return { Ok: !!r.ok, Why: r.why || '' };
  },

  // --- news ---
  //
  // A PAGE, NOT THE FEED (TZ-5 R-D1.1/R-D1.2). The feed keeps every post now,
  // so the whole of it can no longer ride in one answer: the game asks with
  // the Cursor it was last given and gets the next Next back, empty at the
  // bottom. A game that sends neither field gets the newest page, which is
  // what it used to get when fifty was the whole feed.
  '/v1/news/list': async ({ Json }) => news.list(Json?.Cursor || '', Json?.Limit || 0),
  '/v1/news/open': async ({ Json }) => news.open(Json.Id),

  // WHICH NAMES THIS PERSON MAY SIGN WITH (TZ-6 R2.1).
  //
  // Both surfaces ask before they draw: the PDA to fill a leader's chooser,
  // the VPP console to fill the admin's. The CLIENT never invents this list
  // and never decides rights from it -- it draws what it is given, and the
  // write route checks again anyway. Two checks, because a list is a hint
  // and a grant is a fact.
  '/v1/news/voices': async ({ Json, ServerId }) => {
    const c = caller(Json && Json.Uid, ServerId);
    return {
      // The name he signs with when he picks nobody. Empty for someone the
      // bridge cannot name at all, and the page says so rather than offering
      // an author it made up.
      Self: c.self,
      Admin: c.admin,
      Leader: c.leader,
      Org: c.org,
      Voices: personas.allowedFor(c.resolved, c.admin),
    };
  },

  // WRITING a news post from the game (TZ-6 R3.1).
  //
  // TWO CALLERS, ONE ROUTE: the admin console in VPP and a faction leader's
  // PDA. The game checks its own side -- IsAdmin for the console, a device
  // and a session for the page -- and this checks the other: who may write
  // at all, and whose voice a persona is.
  //
  // Both checks are needed and neither replaces the other. The server decides
  // who may reach a surface; only the bridge knows who leads what, because
  // leadership lives in the guild's roles. A server trusted about the second
  // would let a compromised console speak as anyone.
  '/v1/news/post': async ({ Json, ServerId }) => {
    const { Uid: uid, Who: asName, Title: title, Body: body } = Json || {};

    if (!title || !String(title).trim()) return { Error: 'no_title' };
    if (!body || !String(body).trim()) return { Error: 'no_body' };

    // THE CEILING LIVES HERE (discrepancy #96). Both surfaces measure the
    // body before they send and both refuse over the same number, but a
    // courtesy check is not a rule: the PDA's is an admin-editable Tuning
    // value and either of them can be an older build. The refusal carries
    // the number so the surface can say what the limit actually was rather
    // than repeat its own.
    //
    // Bytes, not characters, and the game measures the same way -- Enforce's
    // string.Length() is a byte count.
    const bodyBytes = Buffer.byteLength(String(body), 'utf8');
    if (bodyBytes > BODY_MAX) return { Error: 'body_too_long', Max: BODY_MAX };

    const { resolved, admin, leader, self } = caller(uid, ServerId);

    // WHO MAY WRITE AT ALL (TZ-6 §2). Admins and faction leaders, nobody
    // else -- not a member of an organisation, not a linked stalker, not an
    // unlinked one. Checked before the voice, because "you may not write"
    // and "that is not your name" are different refusals and the first one
    // has to come first.
    if (!admin && !leader) return { Error: 'not_allowed' };

    // Under his own game name unless he names a voice.
    let who = self;

    // ONE RULE FOR BOTH SURFACES AND BOTH KINDS OF CALLER (TZ-6 R1.2/R1.4).
    //
    // allowedFor() is the whole answer: every persona for an admin, the ones
    // granted to his organisation for a leader, nothing for anyone else. The
    // leader picks among his own -- an organisation may hold several names,
    // and choosing between them is his.
    //
    // The refusal carries the list, because "not your voice" without saying
    // which are is the kind of answer that sends someone reading source.
    const wanted = String(asName || '').trim();
    if (wanted) {
      const allowed = personas.allowedFor(resolved, admin);
      // THE LIST RIDES WITH THE REFUSAL (TZ-6 R1.3, acceptance 5.3). It was
      // dropped in phase D because no game type declared the field; the fix
      // for that is to declare it, which OZ_NewsFail and OZ_NewsAdminAnswer
      // now do -- "that name is not yours" without saying which names are is
      // the kind of answer that sends a leader reading source.
      if (!allowed.includes(wanted)) return { Error: 'not_your_voice', Allowed: allowed };
      who = wanted;
    } else if (!admin && !who) {
      // Nobody we can name: an unlinked non-admin has no author at all.
      return { Error: 'no_author' };
    }

    if (!who) return { Error: 'no_author' };

    try {
      await news.post(who, String(title).trim(), String(body));
      return { ok: true, Who: who };
    } catch (err) {
      // Words, not a code: the admin whose post did not appear will go
      // looking for a fault otherwise (R3.3).
      console.warn(`[news] post from the game failed: ${err.message}`);
      return { Error: 'post_failed', Why: err.message };
    }
  },

  // --- account link ---

  // A short code, not a URL. The player reads it off the PDA screen and runs
  // /link <code> in Discord; the bot knows who they are from the interaction.
  //
  // The OAuth door that used to stand beside this one is gone: the game never
  // read the Url this returned (OZ_LinkGrant has two fields, Code and
  // ExpiresInSec), so the whole flow was unreachable from the PDA -- while
  // its callback, an unauthenticated GET, would re-link a SteamID that was
  // already taken, which the code path refuses.
  '/v1/link/begin': async ({ Json }) => {
    // A code is redeemed with /link IN DISCORD. With no bot there is nobody
    // to type it at, and handing out a code that can never be spent is the
    // silent failure R2.6 exists to remove: refuse, and name the reason.
    if (!discord.configured) return { Error: 'discord_off' };
    const c = codes.mint(Json.Uid);
    return { Code: c.code, ExpiresInSec: c.expiresInSec };
  },

  // DiscordId comes back too. The game stores it as the fact of the link --
  // without it the server had nothing true to write and would have had to
  // invent something, which is how a field ends up holding a SteamID under a
  // name that says Discord.
  '/v1/link/status': async ({ Json }) => {
    const l = store.linkOf(Json.Uid);
    return {
      Linked: !!l,
      DiscordId: l?.discordId || '',
      DiscordName: l?.discordName || '',
    };
  },

  // Turning a mirror on from the game's admin console (TZ-2 R5.2): push the
  // history of the kind from the base into the guild, report counts, and
  // only then does the game write Mirror: true. Idempotent -- see mirror.js.
  '/v1/mirror/fill': async ({ Json }) => {
    // Two different refusals, and the admin needs to tell them apart: a bot
    // that is configured but not connected is worth waiting for, one that is
    // not configured at all is worth a decision (R2.6).
    if (!discord.configured) return { Ok: false, Why: 'Discord is not configured on this bridge', Pushed: 0, Skipped: 0, Failed: 0, Note: '' };
    if (!discord.guild) return { Ok: false, Why: 'the bot is not connected', Pushed: 0, Skipped: 0, Failed: 0, Note: '' };
    const kind = String(Json.Kind || '');
    // The roles kind is a different fill: not lines into threads but the
    // catalog into roles and every known member onto his roles (R7.6).
    let r;
    if (kind === 'roles') r = await rolesMirror.fillAll(discord.guild);
    else r = await fillMirror({ store, discord, kind });
    return { Ok: r.ok, Why: r.why, Pushed: r.pushed, Skipped: r.skipped, Failed: r.failed, Note: r.note };
  },

  // The faction editor -- the VPP FACTIONS pane (R7.8). Admin only: the game
  // sends Admin for its console, and the bot's own commands are the other
  // door into the same rows.
  '/v1/factions/upsert': async ({ Json }) => {
    if (!Json || !Json.Admin) return { Ok: false, Why: 'admins only' };
    const r = roles.upsertFaction({
      slug: Json.Slug,
      label: Json.Label,
      limit: Json.Limit === undefined ? undefined : Number(Json.Limit) || 0,
      hasLeader: Json.HasLeader === undefined ? undefined : !!Json.HasLeader,
    });
    if (!r.ok) return { Ok: false, Why: r.why };
    console.log(`[roles] admin ${r.created ? 'created' : 'changed'} faction ${r.slug}`);
    // Created/Moved are not sent back: OZ_BridgeAck declares Ok and Why.
    rolesMirror.afterCatalog(discord.guild, r, 'faction edited in the game').catch((e) => {
      console.warn(`[roles] mirror did not follow the faction edit: ${e.message}`);
    });
    return { Ok: true, Why: '' };
  },

  '/v1/factions/remove': async ({ Json }) => {
    if (!Json || !Json.Admin) return { Ok: false, Why: 'admins only' };
    const r = roles.removeFaction(Json.Slug);
    if (!r.ok) return { Ok: false, Why: r.why };
    console.log(`[roles] admin removed faction ${r.slug}`);
    rolesMirror.afterCatalog(discord.guild, r, 'faction removed in the game').catch((e) => {
      console.warn(`[roles] mirror did not follow the removal: ${e.message}`);
    });
    return { Ok: true, Why: '' };
  },

  // Everybody the bot knows -- members of the tables and linked accounts
  // alike -- for the admin console (TZ-4 R-C4.2). No guild needed: the
  // tables are the home.
  //
  // The game's own admin roster listed only who was online, because the
  // projections it keeps live only while a player is connected -- so an
  // offline player could be neither wiped nor assigned. This base is the one
  // place that knows everybody; the game adds the online players the bot has
  // never heard of itself.
  '/v1/roles/roster': async () => {
    const rows = [];
    const seen = new Set();
    for (const m of roles.membersAll()) {
      const v = rolesFor(m.steamId);
      if (!v) continue;
      rows.push({ Uid: m.steamId, ...v });
      seen.add(m.steamId);
    }
    for (const l of store.linksAll()) {
      if (seen.has(l.steamId)) continue;
      // Linked before the move and never assigned anything: the bot still
      // knows the name, and the console should list him.
      const member = discord.memberOf(l.discordId);
      rows.push({ Uid: l.steamId, Base: roles.base()?.slug || '', Org: '', Conflict: [], Posts: [], Rank: '', FRank: '', Traits: [], DName: member?.displayName || l.discordName || '' });
    }
    return { Ok: true, Why: '', Rows: rows };
  },

  // The game asking for somebody's roles to be CHANGED.
  //
  // The only inbound write there is, and deliberately the only one. The game
  // holds no faction of its own: it asks here, the row changes, and the
  // change reaches the game as an ordinary projection on the next poll. One
  // home for the fact and one direction of travel -- so a refusal here means
  // nothing changed anywhere, which is what makes it safe to report the
  // refusal honestly instead of papering over it.
  //
  // AUTHORITY IS RE-CHECKED HERE. The game holds the shared secret and is
  // trusted, and it does its own check first; that does not make it the only
  // thing between a player and a role. Admin is the exception: whether a
  // SteamID is a server admin is knowledge only the game has, so that claim
  // is taken on the secret alone.
  //
  // The row is written first and the answer comes from the row; the guild
  // follows afterwards when the roles mirror is on, and a Discord failure
  // never turns this into a refusal (R7.4). A Discord link is not required
  // of anybody (R7.5).
  '/v1/roles/apply': async ({ Json }) => {
    const target = String(Json.TargetUid || '').trim();
    if (!target) return { Ok: false, Why: 'no target' };
    const actor = String(Json.ActorUid || '').trim();

    if (!Json.Admin) {
      const gate = leaderMay(actor, Json.Op, Json.Arg, target);
      if (!gate.ok) return { Ok: false, Why: gate.why };
    }

    const r = roles.apply(actor, target, Json.Op, Json.Arg, Number(Json.Max) || 0);
    if (!r.ok) return { Ok: false, Why: r.why };

    console.log(`[roles] ${Json.Admin ? 'admin' : actor} ${Json.Op} ${Json.Arg || ''} -> ${target}`);
    rolesMirror.afterApply(discord.guild, r.touched).catch((e) => {
      console.warn(`[roles] mirror did not follow ${Json.Op}: ${e.message}`);
    });
    return { Ok: true, Why: '' };
  },
};
for (const [kind, path] of [['storage', '/v1/storage/boot'], ['research', '/v1/research/boot']]) {
  if (routes[path]) routes[path] = marksKind(kind, routes[path]);
}

// The five things every news route asks about the person calling it, worked
// out once: both routes spelled this out identically.
//
// `serverId` is the authenticated caller -- the DayZ server that holds the
// shared secret -- not a claim from a client.
function caller(uid, serverId = '') {
  const link = uid ? store.linkOf(uid) : null;
  const member = link ? discord.memberOf(link.discordId) : null;
  const resolved = uid ? roles.viewOf(uid) : null;
  // THE ADMIN BIT MAY COME FROM THE GUILD OR FROM THE SERVER (TZ-6 R3.2).
  //
  // It used to come from the guild alone, so with no bot there was no guild
  // and therefore no administrator: an admin who was not also a faction
  // leader could not post news on a bridge with an empty token, which is the
  // one thing R2.6 leaves broken.
  //
  // R3.2 forbids trusting anybody's word about WHOSE PERSONA A NAME IS, and
  // that half is untouched: the persona list is still minted here and
  // allowedFor() still decides. Who a server's administrators are is the
  // game's own boundary -- the owner's Settings.json, the same file
  // OZ_Perm.IsAdminUid reads -- and the server asserts it over the shared
  // secret on its poll, not per request from a player.
  const admin = (member ? discord.isAdminMember(member) : false) || adminAsserted(serverId, uid);
  return {
    resolved,
    admin,
    leader: !!(resolved && resolved.Posts && resolved.Posts.includes('leader')),
    org: (resolved && resolved.Org) || '',
    // The game name first, the Discord nick next, the Steam64 last: without
    // a bot a leader still signs his own posts (R2.6), and "no author at
    // all" is not an answer the news page can draw.
    self: uid ? (store.nameOf(uid) || member?.displayName || uid) : '',
  };
}

// What a leader is allowed to do, and only inside his own faction.
//
// Separate from roles.apply on purpose: apply answers "can this role change
// be made", this answers "is this person allowed to ask for it". Mixing them
// is how an authority check ends up depending on whether a role happens to
// exist.
function leaderMay(actor, op, arg, target) {
  if (!actor) return { ok: false, why: 'only a faction leader can do that' };

  // LEAVING IS NOBODY'S PERMISSION BUT YOUR OWN. Joining takes an
  // invitation you accepted, and the way out has to be symmetrical. The
  // leader may leave too; the post passes down on the same change.
  if (op === 'faction.clear' && actor === target) return { ok: true };

  // The ORG axis, not the base one: leadership, membership and expulsion
  // only exist inside an organisation. Everybody is a stalker, and being a
  // stalker gives authority over nobody (TZ-1 R8.1).
  const view = roles.viewOf(actor);
  if (!view || !view.Org) return { ok: false, why: 'you are not in a faction' };
  if (!view.Posts.includes('leader')) return { ok: false, why: 'only the leader of a faction can do that' };

  const mine = view.Org;

  // Taking somebody INTO the faction is the one case where the target is not
  // yet a member, so it is checked against the faction being joined.
  if (op === 'faction.set') {
    if (arg !== mine) return { ok: false, why: 'you can only take players into your own faction' };
    return { ok: true };
  }

  // Everything else acts on somebody who must already be one of his.
  const theirs = roles.viewOf(target);
  if (!theirs || theirs.Org !== mine) return { ok: false, why: 'that player is not in your faction' };

  if (op === 'faction.clear') return { ok: true };
  if (op === 'leader.transfer') return { ok: true };

  // Promote and demote INSIDE his own faction -- the faction rank ladder is
  // the leader's to run (owner's decision 2026-08-30). The arg is a bare
  // slug and apply() resolves it against the TARGET's faction, which this
  // gate just proved is his own. The stalker ranks stay admin-only: they
  // never pass through here, being a different op.
  if (op === 'frank.set') return { ok: true };

  if (op === 'post.add' || op === 'post.remove') {
    if (!arg || !arg.startsWith(mine + ':')) return { ok: false, why: 'that post does not belong to your faction' };
    // Leadership is handed over, never handed out: a leader who can grant the
    // leader post can mint a second leader, and then neither of them is one.
    if (arg === mine + ':leader') return { ok: false, why: 'use hand over leadership for that' };
    return { ok: true };
  }

  return { ok: false, why: 'only an administrator can do that' };
}

// What a polling server has not seen yet. The cursor is per server, and it
// only moves once we have handed the batch over.
// What roster stamp each polling server has already been handed.
// Memory only: a bridge restart re-sends it once, which is right --
// the game may have restarted too and we cannot know.
const rosterSeen = new Map();

// What role projection each polling server has already been handed, per
// player: ServerId -> Map(uid -> the exact JSON we sent).
const rolesSeen = new Map();

// WHICH KINDS THIS SERVER SHOWS IN THE GUILD, per server id.
//
// The game asserts it on every poll rather than announcing it once: the list
// is a handful of short strings, and the alternative would have the bot
// remembering state across its own restarts and disagreeing with the server's
// file exactly when that file was edited while the bot was down.
//
// Absent entry means "we have not heard from that server yet", and that is
// deliberately NOT the same as "nothing is mirrored" -- see mirrored().
const mirrors = new Map();

// Off unless the server said otherwise. A bot that has not yet heard the
// server's configuration must not post to the guild on a guess: the quiet
// failure (a missing thread) is recoverable, the loud one (private chat
// spilled into Discord) is not.
function mirrored(serverId, kind) {
  // NO BOT, NO MIRROR, whatever the server's file says (TZ-2 R2.6). The
  // server asserts its mirror list on every poll and cannot know whether
  // this bridge has a Discord application; answering "yes" here would send
  // every chat line down a path that ends in a thrown "Discord is not
  // configured" and a warning per message.
  if (!discord.configured) return false;
  const list = mirrors.get(serverId);
  if (!list) return false;
  return list.has(kind);
}

// WHO EACH SERVER SAYS ITS ADMINISTRATORS ARE, by ServerId.
//
// The same discipline as `mirrors` above and for the same reason: the roster
// rides every poll, authenticated by the shared secret, and is cheap to
// re-assert. It widens exactly one thing -- the `admin` bit in caller() --
// and nothing here ever reaches personas.allowedFor as anything but that bit.
const adminIds = new Map();

function adminAsserted(serverId, uid) {
  if (!serverId || !uid) return false;
  const list = adminIds.get(serverId);
  if (!list) return false;
  return list.has(uid);
}

// The same question with no server to ask it for -- a wipe started by the
// bot command. Any server that mirrors the kind makes the answer yes.
function anyMirrored(kind) {
  if (!discord.configured) return false;
  for (const list of mirrors.values()) {
    if (list.has(kind)) return true;
  }
  return false;
}

function drain({ ServerId, Cursor, Uids, Fresh, Mirrors, AdminIds }) {
  lastPoll.set(String(ServerId || ''), new Date().toISOString());
  if (Array.isArray(AdminIds)) {
    // Said only when it CHANGES, like the mirror list beside it: the roster
    // rides seven polls a minute. The COUNT and not the ids -- who they are
    // is the owner's file, and a wall of Steam64 every restart helps nobody.
    const wasAdmins = adminIds.get(ServerId);
    const nowAdmins = new Set(AdminIds.filter((u) => typeof u === 'string' && u !== ''));
    const sameAdmins = wasAdmins
      && wasAdmins.size === nowAdmins.size
      && [...nowAdmins].every((u) => wasAdmins.has(u));
    if (!sameAdmins) console.log(`[admins] ${ServerId} asserts ${nowAdmins.size} administrator(s)`);
    adminIds.set(ServerId, nowAdmins);
  }

  if (Array.isArray(Mirrors)) {
    // Said only when it CHANGES. The list rides every poll -- seven times a
    // minute per server -- and a line each time would bury the one moment
    // that matters. Silence here means "still the same".
    const was = mirrors.get(ServerId);
    const now = new Set(Mirrors);
    const same = was && was.size === now.size && [...now].every((k) => was.has(k));
    if (!same) {
      let what = Mirrors.length ? Mirrors.join(', ') : 'nothing - the guild stays quiet';
      // A server that asks for mirrors on a bridge with no bot is not wrong,
      // it is uninformed: say once which side is missing, so nobody goes
      // looking for the threads that will never appear (R2.6).
      if (Mirrors.length && !discord.configured) what += ' - but Discord is not configured, so nothing is mirrored';
      console.log(`[mirror] ${ServerId} shows: ${what}`);
    }
    mirrors.set(ServerId, now);

    // The roles mirror just came on for this server -- a restart of the bot
    // with the setting already on, or the game recording it after a fill.
    // Make the guild match once; warm() is idempotent and guarded.
    if (now.has('roles') && !(was && was.has('roles'))) {
      rolesMirror.warm(discord.guild).catch((e) => console.warn(`[roles] warm failed: ${e.message}`));
    }
  }
  // The game's Cursor is a plain int and always arrives (OZ_BridgeTypes.c).
  const from = Number(Cursor) || 0;

  // The game says so itself when it has just started and remembers nothing.
  // Everything this server was told before that is void.
  if (Fresh) {
    rosterSeen.delete(ServerId);
    rolesSeen.delete(ServerId);
    serverStarted(String(ServerId || ''));
  }
  if (Fresh || !classesRead.has(String(ServerId || ''))) {
    classesRead.add(String(ServerId || ''));
    setImmediate(() => readClassesOf(String(ServerId || '')));
  }

  // A SERVER THAT REMEMBERS NOTHING GETS THE CURSOR, NOT THE HISTORY.
  //
  // The game's cursor starts at 0 and does not survive a restart, so every
  // restart used to ask for "everything" -- and the bridge honestly packed
  // the whole stored history of every online player, zone included, into one
  // batch of RPCs, at the exact moment a single-core game server is busiest
  // booting. Thirty players made it thousands of envelopes in one poll
  // callback.
  //
  // Nothing is lost by skipping it: a pushed line is a live notification for
  // a device that is already on, and every conversation is read from
  // /v1/chat/open, which serves the same store. What the game needs from this
  // first poll is where the stream is now.
  const replay = !Fresh && from > 0;

  const uids = Array.isArray(Uids) ? Uids : [];
  const here = new Set(uids);
  const items = [];

  // ONE PASS OVER THE NEW LINES, NOT ONE PER PLAYER.
  //
  // This asked the store for "everything since the cursor that this uid may
  // see" once per online player -- each call a full read of the message tail
  // AND a full read of the conversation table with a JSON.parse per row. On
  // forty players and three hundred conversations that was tens of thousands
  // of parses per empty poll. Now: one query for the lines, one for the
  // conversations, and membership answered once per conversation.
  const fresh = replay ? store.messagesSince(from) : [];
  if (fresh.length) {
    const convos = new Map();
    for (const c of store.convosAll()) convos.set(c.key, c);

    const readers = new Map(); // conversation key -> the polled uids in it
    for (const m of fresh) {
      let to = readers.get(m.key);
      if (!to) {
        const c = convos.get(m.key);
        to = c ? uids.filter((uid) => Store.memberOf(c, uid)) : [];
        readers.set(m.key, to);
      }
      if (!to.length) continue;

      const c = convos.get(m.key);
      for (const uid of to) {
        items.push({
          Kind: 'chat',
          Json: fitChatPush({
            Uid: uid,
            Id: m.key,
            At: m.at,
            Who: m.who,
            Text: m.text,
            Mine: m.uid === uid,
            AUid: m.uid || '',
            Kind: c ? c.kind : '',
            Title: c ? c.title : '',
            // Contract 4a (review 2026-09-28): additive, same rule as open/older.
            Anon: isAnon(m),
          }),
        });
      }
    }
  }

  // Queued one-shot pushes (invite toasts). A server we have not met yet
  // starts from "now": stale toasts are not worth replaying.
  const seenSeq = pushSeen.has(ServerId) ? pushSeen.get(ServerId) : pushSeq;
  for (const p of pendingPushes) {
    if (p.seq <= seenSeq) continue;
    if (p.uid && !here.has(p.uid)) continue;
    items.push({ Kind: p.kind || 'chat', Json: p.json });
  }
  pushSeen.set(ServerId, pushSeq);

  // Research mail that must reach THIS server outside the shared queue: a
  // server's first poll skips the queue, so unanswered commands and the
  // boot request ride here (research-routes.js, poll).
  for (const it of researchRoutesSide.poll(String(ServerId || ''), !!Fresh)) items.push(it);

  // The roster, but ONLY when it changed for this server.
  //
  // Two kilobytes seven times a minute for data that changes once a month
  // would be silly. Per-ServerId because one bridge serves several stands
  // and they restart independently -- a server that just came back needs
  // it again even though nothing changed.
  const stamp = roles.stamp();
  if (rosterSeen.get(ServerId) !== stamp) {
    // Several items, one roster. A single big one does not survive the wire:
    // the game gets the Json field TRUNCATED and says "Missing a closing
    // quotation mark". Measured -- 805 bytes arrives, ~1200 does not.
    //
    // The pieces need no reassembly on the far side: ApplyRoster adds and
    // updates and never deletes, so a roster in three parts is the roster.
    for (const part of roles.rosterParts()) {
      items.push({ Kind: 'roster', Json: JSON.stringify(part) });
    }
    rosterSeen.set(ServerId, stamp);
  }

  // Roles, for the linked players this server is asking about -- ONLY when
  // the projection actually changed for this server.
  //
  // This used to be sent every poll, because the bridge cannot tell a server
  // that has run for an hour from one that restarted a second ago. That was
  // the wrong answer to a real problem, and it cost the whole long poll: an
  // item on every poll means the batch is never empty, a batch that is never
  // empty means the hold never engages, and the game re-asks on the next
  // FRAME. Measured on the stand -- 5020 polls in five minutes, seventeen a
  // second, against 0.12 a second before anybody linked. On a game server
  // with exactly one core.
  //
  // The right answer is to let the game say so. It sets Fresh on its first
  // poll after start-up, which voids everything remembered here.
  //
  // UNLINKED PLAYERS ARE OMITTED, not sent empty. Absent means "we know
  // nothing about him"; an empty projection would mean "Discord says he has
  // no faction", and the game treats those two very differently -- one falls
  // back to the account file, the other overrides it.
  let seen = rolesSeen.get(ServerId);
  if (!seen) {
    seen = new Map();
    rolesSeen.set(ServerId, seen);
  }

  for (const uid of uids) {
    const view = rolesFor(uid);
    if (!view) {
      // Cannot answer for him now. Drop what we remember, so the projection
      // is sent again the moment we can -- otherwise a player whose link is
      // being repaired would stay on a stale faction until he next changes
      // a Discord role.
      seen.delete(uid);
      continue;
    }

    const json = JSON.stringify({ Uid: uid, ...view });
    if (seen.get(uid) === json) continue;

    items.push({ Kind: 'roles', Json: json });
    seen.set(uid, json);
  }

  // Forget whoever left. He may come back to a server that restarted while
  // he was away, and the projection has to reach him again.
  for (const uid of [...seen.keys()]) {
    if (!here.has(uid)) seen.delete(uid);
  }

  return { Cursor: store.cursor, Items: items };
}

// PERMADEATH, the bridge half. The character is dead, the PLAYER stays:
// the Discord link survives, the news he posted survive, the zone channel
// is public anyway.
//
// WHAT THE SURVIVORS KEEP, and this is the whole rule (owner's decision
// 2026-08-30): everything. The conversation, the group, the contact, the
// history — all of it stays exactly where it was. Deleting a thread or a
// contact would ANNOUNCE THE DEATH: a line that disappears says only one
// thing, and the PDA never tells anybody that somebody died.
//
// What actually happens is that the dead man's ACCOUNT stops being in the
// room. He is removed from every private thread on the Discord side, so he
// reads and writes nothing there any more, while the record of the
// conversation — and every message in it — stays for the people who were
// in it with him.
//
// His next character is a different person: the game addresses contacts by
// character key, so a new life starts unknown to everyone and its threads
// are new threads.
async function wipePlayer(uid, serverId = '') {
  if (!uid) return { ok: false, why: 'no uid' };

  const link = store.linkOf(uid);
  const discordId = link?.discordId || '';

  // ARCHIVING IS THE DISCORD SIDE'S BUSINESS (TZ-4 R-D5.3), and only when
  // chat is mirrored at all: with the mirror off there is nothing in the
  // guild to archive. The PDA side hears nothing of it (R-D5.1/R-D5.5) --
  // to the other party the wiped character simply went quiet, exactly like
  // somebody who stopped playing.
  const chatMirrored = serverId ? mirrored(serverId, 'chat') : anyMirrored('chat');

  // EVERY INVITE ADDRESSED TO HIM GOES TOO (review 2026-09-28).
  //
  // Invites are keyed by Steam64, same as everything else in chat, and the
  // account survives a permadeath even though the character does not. Left
  // standing, an invite filed for the dead man was still sitting there for
  // his next character to accept -- a group he was never invited to, from
  // an invite nobody who is still alive remembers sending.
  store.dropInvitesTo(uid);

  // З приватних тредiв -- геть, але самi треди лишаються жити.
  for (const c of store.convosAll()) {
    const key = c.key;
    if (!c.members || !c.members.includes(uid)) continue;

    // THE PAGER DIES WITH THE CHARACTER (review 2026-09-28).
    //
    // An npc thread has exactly one member -- the player -- so unlike a
    // group or a direct talk there is no second party whose copy has to
    // survive him. Its key is `npc:<id>:<uid>`, computed fresh from the npc
    // id and the Steam64 alone, and a permadeath changes neither: left
    // standing, the row was still there under that same key for the next
    // character to read AND to have his own /v1/npc/say lines appended onto
    // a dead man's quest dialogue. Dropping the whole conversation (its
    // messages go with it, dropConvo) means the key resolves to nothing, so
    // the next say() for this npc and uid mints a fresh one -- exactly like
    // a pager contact nobody has met yet. The thread is handled the same way
    // a direct conversation's is a few lines down: locked and archived in
    // the guild when chat is mirrored, because this too is a private thread
    // of a dead character and there is nobody left in it to read it back.
    if (c.kind === 'npc') {
      if (chatMirrored && c.threadId) {
        try {
          await discord.archiveThread(c.threadId, 'OpenZone: permadeath');
        } catch {
          // The thread may already be gone; the store drop below is what matters.
        }
      }
      store.dropConvo(key);
      console.log(`[wipe] npc thread ${key} was dropped`);
      continue;
    }

    if (c.kind !== 'group' && c.kind !== 'direct') continue;

    if (discordId && c.threadId && discord.configured) {
      try {
        await discord.removeFromThread(c.threadId, discordId);
      } catch {
        // Тред мiг зникнути, або учасника там уже немає -- склад у сторi
        // все одно виправляється нижче.
      }
    }

    // Зi складу розмови його прибираємо: iнакше наступний ensureThread
    // запросив би той самий акаунт назад.
    c.members = c.members.filter((m) => m !== uid);

    // FOUNDING PASSES ON, OR THE GROUP GOES (TZ-5 R-F4.4/R-F4.5, H36).
    //
    // The founder's uid used to be readable only out of the key, minted once
    // and never changed -- so a permadeath left a group whose founder is not
    // in it: undeletable, unleavable-as-owner, and the code admitted as much
    // in its own comment. It passes to the LONGEST-STANDING member left, the
    // same way faction leadership does; the roster is in join order, because
    // invite_accept pushes onto the end of it. Nobody left means there is no
    // group to manage, and it goes with its thread.
    if (c.kind === 'group' && ownerOf(c, key) === uid) {
      if (c.members.length === 0) {
        if (c.threadId && discord.configured) {
          try {
            await discord.deleteThread(c.threadId, 'OpenZone: the last member of the group is gone');
          } catch {
            // Already deleted, or no permission: the row goes either way.
          }
        }
        store.dropConvo(key);
        console.log(`[wipe] group ${key} had nobody left and was deleted`);
        continue;
      }
      c.owner = c.members[0];
      console.log(`[wipe] group ${key} founded by ${uid} passes to ${c.owner}`);
    }

    store.putConvo(key, c);

    // A private thread of a dead character is over: locked and archived in
    // the guild. Groups are NOT archived -- for the others this is an
    // ordinary member leaving (R-D5.4), and the group goes on without him.
    if (c.kind === 'direct' && chatMirrored && c.threadId) {
      try {
        await discord.archiveThread(c.threadId, 'OpenZone: permadeath');
      } catch {
        // The thread may already be gone; the store above is what matters.
      }
    }
  }

  // Roles: everything off, novice back -- a new life starts from zero. The
  // rows are the home; the guild follows when the roles mirror is on, and
  // a Discord failure does not undo the wipe (R7.11).
  {
    const w = roles.wipe(uid);
    rolesMirror.afterApply(discord.guild, w.touched, 'permadeath, a new life begins').catch((e) => {
      console.warn(`[roles] mirror did not follow the wipe: ${e.message}`);
    });
  }

  console.log(`[wipe] ${uid} started over`);
  return { ok: true };
}

// One player's roles, or null when the bot has never heard of him.
//
// From the tables, never the guild (R7.3). The Discord display name rides
// along when there is a link: the admin console shows it next to the
// in-game name.
function rolesFor(uid) {
  const view = roles.viewOf(uid);
  if (!view) return null;
  const link = store.linkOf(uid);
  const member = link ? discord.memberOf(link.discordId) : null;
  return { ...view, DName: member?.displayName || link?.discordName || '' };
}

// The bootstrap. One async function rather than top-level await, so the
// same file can be bundled into CommonJS for the single executable.
async function main() {
  http = new HttpSide(cfg, { routes, drain, discordOn: () => discord.configured });

  // The admin web (design section 15). Loopback, its own port; Discord
  // sign-in when ADMIN_URL gives the page an outside address, and then
  // the rest of the sign-in must be there too, or the web stays down and
  // says which key -- the bridge itself goes on, as it does over a bad
  // exchange directory.
  let web = null;
  if (process.env.ADMIN_PORT !== undefined && process.env.ADMIN_PORT !== '' && !Number.isFinite(Number(process.env.ADMIN_PORT))) {
    console.error('[admin] ADMIN_PORT is not a number: the admin web is off');
  } else if (process.env.ADMIN_PORT !== undefined && process.env.ADMIN_PORT !== '' && Number(process.env.ADMIN_PORT) < 0) {
    console.error('[admin] ADMIN_PORT is not a port: the admin web is off');
  }
  if (cfg.adminPort > 0) {
    let auth = null;
    let webUp = true;
    let hostOfUrl = '';
    if (cfg.adminUrl) {
      try {
        hostOfUrl = new URL(cfg.adminUrl).host;
      } catch {
        webUp = false;
        console.error('[admin] ADMIN_URL is not a URL: the admin web stays down');
      }
    }
    if (webUp && cfg.adminUrl) {
      const missing = [
        ['DISCORD_CLIENT_SECRET', cfg.oauthSecret],
        ['DISCORD_CLIENT_ID', cfg.clientId],
        ['DISCORD_GUILD_ID', cfg.guildId],
        ['DISCORD_ADMIN_ROLE_ID', cfg.adminRoleIds.length ? 'set' : ''],
      ].filter(([, v]) => !v).map(([k]) => k);
      if (missing.length) {
        webUp = false;
        console.error(`[admin] ADMIN_URL is set but ${missing.join(', ')} is not: the admin web stays down`);
      } else {
        auth = storageAuth({ clientId: cfg.clientId, clientSecret: cfg.oauthSecret, guildId: cfg.guildId, roleIds: cfg.adminRoleIds, adminUrl: cfg.adminUrl });
        webAuth = true;
      }
    }
    if (webUp) {
      try {
        web = adminWeb({
          kinds: { storage: storageAdminOps, research: researchAdminOps, core: coreAdminOps },
          dir: join(HOME, 'web', 'dist'),
          mapImage: cfg.adminMapImage,
          allowedHosts: hostOfUrl ? [hostOfUrl] : [],
          auth,
        });
        await web.listen(cfg.adminPort);
      } catch (e) {
        web = null;
        console.error(`[admin] the admin web could not listen on 127.0.0.1:${cfg.adminPort} (${e.code || e.message}): it stays down, the bridge goes on`);
      }
    }
  }

  // A THROW IN A TIMER CALLBACK IS AN UNCAUGHT EXCEPTION, which for Node is
  // fatal: an unguarded keep() would take the whole bridge down with it on
  // whatever hour it first hit a bad row instead of just skipping that run.
  const keep = () => {
    try {
      runKeep(storage, cfg);
    } catch (e) {
      console.warn(`[storage] keep failed: ${e.message}`);
    }
    try {
      const r = research.keep({ versionsDays: cfg.researchKeepVersionsDays, eventsDays: cfg.researchKeepEventsDays });
      if (r.versions || r.blobs || r.events || r.commands) {
        console.log(`[research] keep: ${r.versions} version(s), ${r.blobs} blob(s), ${r.events} event(s), ${r.commands} command(s) removed`);
      }
    } catch (e) {
      console.warn(`[research] keep failed: ${e.message}`);
    }
  };
  keep();
  setInterval(keep, 60 * 60 * 1000).unref();

  // The bot command is a wipe started OUTSIDE the game, so the game has to be
  // told: it freezes the character's record and seals his devices on the push.
  discord.onWipe = async (uid) => {
    const r = await wipePlayer(uid);
    if (r.ok) queuePush(null, { Uid: uid }, 'wipe');
    return r;
  };

  await discord.start();

  if (discord.configured) {
    // Manual edits in the guild are put back on the member update event; the
    // sweep catches whatever the gateway did not deliver (R7.6).
    setInterval(() => {
      rolesMirror.reconcileAll(discord.guild, 'sweep').catch((e) => console.warn(`[roles] sweep failed: ${e.message}`));
    }, 10 * 60 * 1000).unref();
  }

  // The store is the home for news too (owner, 2026-09-01). Passing it here
  // is the whole wiring: News reads what it already owns at construction and
  // writes through on every change.
  news = new News(store);

  // EVERY change to the feed rides, not only a new post. The game caches
  // v1/news/list and v1/news/open for a minute and drops them when an envelope
  // of this kind arrives, so an edited or deleted post used to survive in every
  // PDA for the full TTL. Fresh tells a new post (worth a toast) from a change
  // (worth forgetting the cache).
  news.onNews = (p, fresh) => queuePush(null, {
    Id: p.Id, Title: p.Title, Who: p.Who, At: p.At, Fresh: fresh,
  }, 'news');

  // THE FURNITURE IS BUILT BEST EFFORT, AND A MISSING PIECE IS NOT A DEAD BOT.
  //
  // None of this used to be caught. A bot without Manage Channels, a guild at
  // its 500-channel cap or a Discord hiccup at the wrong second killed the
  // process at start-up -- and the game was then left with no chat, no roster
  // and no roles at all, over a channel the bridge can perfectly well run
  // without: homeOf() falls back to the parent, a conversation with no thread
  // lives in the store, and the news feed serves what it already holds.
  async function furnish(what, make) {
    try {
      return await make();
    } catch (e) {
      console.warn(`[bridge] ${what} is not available (${e.message}); running without it`);
      return null;
    }
  }

  // THE TOWN SQUARE EXISTS WITHOUT A GUILD (TZ-2 R2.6). Its row used to be
  // written only when Discord handed back a channel for it, so a bridge with
  // no bot had no zone conversation at all and every PDA opened an empty chat
  // list. The conversation is ours; the channel is a surface it may also have.
  if (!store.convo('zone')) {
    store.putConvo('zone', {
      threadId: '',
      kind: 'zone',
      title: 'Зона',
      members: ['*'],
      createdAt: new Date().toISOString(),
    });
  }

  // Everything below builds or adopts furniture IN THE GUILD, and there is no
  // guild to build in without a bot. Skipped rather than attempted and caught:
  // four warnings about a Discord that was never configured read as four
  // faults (R2.6).
  if (discord.configured) {

  // Typed homes for threads: direct talks and groups each get their own
  // channel; the ids live in the bridge state so a rename survives.
  {
    const d = await furnish('the direct-conversation channel', () => discord.ensureTypedChannel(
      'пда-розмови',
      'Особисті розмови з КПК. Пишіть у своїх тредах — сам канал порожній.',
      store.guildRef('directChannelId'),
    ));
    discord.directChannel = d;
    if (d) store.setGuildRef('directChannelId', d.id);

    const g = await furnish('the group-conversation channel', () => discord.ensureTypedChannel(
      'пда-групи',
      'Групові розмови з КПК. Пишіть у своїх тредах — сам канал порожній.',
      store.guildRef('groupChannelId'),
    ));
    discord.groupChannel = g;
    if (g) store.setGuildRef('groupChannelId', g.id);
  }

  // The zone exists from the first boot: one conversation for everyone,
  // members ['*'] -- the wildcard Store.memberOf understands.
  {
    const known = store.convo('zone');
    const ch = await furnish('the zone channel', () => discord.ensureZoneChannel(known?.threadId));
    if (ch && (!known || known.threadId !== ch.id)) {
      // The first cut of the zone was a public thread; a stray one is
      // deleted rather than left as a second town square. Only a THREAD is
      // ever deleted here (see deleteThread): ensureZoneChannel refuses to
      // answer at all when it cannot tell "deleted" from "Discord is down",
      // and the town square with its whole history is not something to lose
      // over a hiccup.
      if (known?.threadId) {
        await discord.deleteThread(known.threadId, 'the zone moved to its own channel').catch(() => {});
      }
      store.putConvo('zone', {
        threadId: ch.id, // the channel id rides in the thread field: convoByThread keeps working
        kind: 'zone',
        title: 'Зона',
        members: ['*'],
        createdAt: known?.createdAt || new Date().toISOString(),
      });
    }
  }

  discord.useNews(news);
  {
    const ch = await furnish('the news forum', () => news.start(discord, store.guildRef('newsChannelId')));
    if (ch) store.setGuildRef('newsChannelId', ch.id);
  }

  } // end: furniture in the guild

  await http.listen();
  console.log('[bridge] ready');

}

main().catch((e) => {
  console.error(`[bridge] failed to start: ${e.stack || e.message}`);
  process.exit(1);
});
