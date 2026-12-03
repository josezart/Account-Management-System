// Estado da aplicação, persistência criptografada (localStorage + GitHub) e CRUD.
import { encryptVault, decryptWithPassword, decryptWithKey, deriveKeyCtx } from './crypto.js';
import { uid, today, norm } from './util.js';
import * as gh from './github.js';

const LS_VAULT = 'caeacc.vault';
const LS_SYNC = 'caeacc.sync'; // { pendingSince, lastPush, lastPull }
const SS_KEY = 'caeacc.session';
export const COLLECTIONS = ['accounts', 'units', 'contacts', 'licenses', 'mrp', 'sales', 'prospects', 'interactions', 'techActivities', 'techPool', 'trainings', 'engagements', 'tasks', 'quotas', 'plans'];

export const store = {
  db: null,
  keyCtx: null,
  listeners: new Set(),
  syncState: JSON.parse(localStorage.getItem(LS_SYNC) || '{}'),
  syncing: false,
  syncError: null,
};

export function defaultSettings() {
  return {
    userName: 'José',
    fyEndMonth: 10,
    weeklyCapacityHours: 30,
    prospectingHoursWeek: 5,
    lockMinutes: 240,
    cadence: {
      'Estratégica': { contact: 14, tech: 45 },
      'Chave': { contact: 30, tech: 90 },
      'SMB': { contact: 45, tech: 120 },
    },
    team: [],
    github: { owner: '', repo: '', branch: 'main', path: 'data/vault.json', token: '', autoSync: true },
    dismissed: {},
  };
}

export function emptyDb() {
  const db = { meta: { version: 1, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }, settings: defaultSettings(), weekReviews: {} };
  COLLECTIONS.forEach((c) => (db[c] = []));
  return db;
}

export function normalizeDb(db) {
  const base = emptyDb();
  db = { ...base, ...db };
  db.meta = { ...base.meta, ...(db.meta || {}) };
  const ds = defaultSettings();
  db.settings = { ...ds, ...(db.settings || {}) };
  db.settings.github = { ...ds.github, ...(db.settings.github || {}) };
  db.settings.cadence = { ...ds.cadence, ...(db.settings.cadence || {}) };
  db.weekReviews = db.weekReviews || {};
  db.meta.deleted = db.meta.deleted || {};
  // Bloqueio automático: o padrão antigo (30 min) passa para 4 h uma única vez.
  if (!db.meta.lockV2) {
    if (!db.settings.lockMinutes || db.settings.lockMinutes <= 30) db.settings.lockMinutes = 240;
    db.meta.lockV2 = true;
  }
  COLLECTIONS.forEach((c) => (db[c] = Array.isArray(db[c]) ? db[c] : []));
  return db;
}

// ---------- Mesclagem registro a registro (várias abas / dispositivos) ----------
// Cada registro vale pela data de alteração (updatedAt); exclusões ficam em meta.deleted (id → data).
// Mescla `other` dentro de `target` (no lugar, para não quebrar referências abertas).
// Retorna { changedTarget, changedOther }: se o alvo mudou e se o resultado tem algo que `other` não tinha.
export function mergeInto(target, other) {
  other = normalizeDb(other);
  let changedTarget = false;
  let changedOther = false;
  const del = { ...(target.meta.deleted || {}) };
  for (const [id, at] of Object.entries(other.meta.deleted || {})) if (!del[id] || at > del[id]) del[id] = at;
  for (const id of Object.keys(target.meta.deleted || {})) if (!other.meta.deleted?.[id]) changedOther = true;
  const dead = (r) => del[r.id] && del[r.id] >= (r.updatedAt || '');
  for (const c of COLLECTIONS) {
    const map = new Map();
    target[c].forEach((r) => map.set(r.id, r));
    const otherIds = new Set();
    for (const r of other[c]) {
      otherIds.add(r.id);
      const cur = map.get(r.id);
      if (!cur) { if (!dead(r)) { map.set(r.id, r); changedTarget = true; } }
      else if ((r.updatedAt || '') > (cur.updatedAt || '')) { map.set(r.id, r); changedTarget = true; }
      else if ((cur.updatedAt || '') > (r.updatedAt || '')) changedOther = true;
    }
    const out = [];
    for (const r of map.values()) {
      if (dead(r)) { if (target[c].includes(r)) changedTarget = true; continue; }
      if (!otherIds.has(r.id)) changedOther = true;
      out.push(r);
    }
    target[c] = out;
  }
  target.meta.deleted = del;
  // Configurações: vale a versão alterada por último.
  const sa = target.meta.settingsAt || '';
  const sb = other.meta.settingsAt || '';
  if (sb > sa) {
    const keepToken = target.settings.github?.token;
    target.settings = { ...other.settings, github: { ...other.settings.github, token: other.settings.github?.token || keepToken } };
    target.meta.settingsAt = sb;
    changedTarget = true;
  } else if (sa > sb) changedOther = true;
  // Revisões semanais: por semana, vale a mais recente.
  for (const [k, v] of Object.entries(other.weekReviews || {})) {
    const cur = target.weekReviews[k];
    if (!cur || (v.at || '') > (cur.at || '')) { target.weekReviews[k] = v; changedTarget = true; }
    else if ((cur.at || '') > (v.at || '')) changedOther = true;
  }
  for (const k of Object.keys(target.weekReviews)) if (!other.weekReviews?.[k]) changedOther = true;
  const ua = target.meta.updatedAt || '';
  const ub = other.meta.updatedAt || '';
  if (ub > ua) target.meta.updatedAt = ub;
  return { changedTarget, changedOther };
}

// ---------- Cofre ----------
export function localVault() {
  try {
    return JSON.parse(localStorage.getItem(LS_VAULT) || 'null');
  } catch {
    return null;
  }
}
export async function remoteVault() {
  try {
    const r = await fetch('data/vault.json?t=' + Date.now(), { cache: 'no-store' });
    if (!r.ok) return null;
    return await r.json();
  } catch {
    return null;
  }
}
export async function hasAnyVault() {
  return !!(localVault() || (await remoteVault()));
}

function setSession(keyCtx) {
  store.keyCtx = keyCtx;
  sessionStorage.setItem(SS_KEY, JSON.stringify({ ...keyCtx, at: Date.now() }));
}
export async function lock() {
  await flush();
  sessionStorage.removeItem(SS_KEY);
  store.db = null;
  store.keyCtx = null;
}
// Bloqueio leve (inatividade): grava tudo e esquece a sessão, mas mantém a tela e formulários abertos.
export async function softLock() {
  await flush();
  sessionStorage.removeItem(SS_KEY);
  store.locked = true;
}
export async function softUnlock(password) {
  const v = localVault() || (await remoteVault());
  let res;
  try {
    res = await decryptWithPassword(v, password);
  } catch {
    throw new Error('Senha incorreta');
  }
  store.keyCtx = res.keyCtx;
  setSession(res.keyCtx);
  store.locked = false;
  if (store.db && res.data) mergeInto(store.db, res.data);
  emit();
  await persistLocal(true);
  pullIfNewer();
}

// Abre o cofre local e o publicado no site e mescla os dois (nada se perde se um estiver atrasado).
async function openBest(candidates, opener) {
  let best = null;
  let lastErr = null;
  for (const v of candidates.filter(Boolean)) {
    try {
      const res = await opener(v);
      if (!best) best = { ...res, data: normalizeDb(res.data) };
      else if (res.keyCtx?.salt === best.keyCtx?.salt) mergeInto(best.data, res.data);
      else if ((res.data.meta?.updatedAt || '') > (best.data.meta?.updatedAt || '')) best = { ...res, data: normalizeDb(res.data) };
    } catch (e) {
      lastErr = e;
    }
  }
  if (!best) throw lastErr || new Error('Nenhum dado encontrado');
  return best;
}

export async function unlock(password) {
  const cands = [localVault(), await remoteVault()];
  const best = await openBest(cands, (v) => decryptWithPassword(v, password)).catch(() => {
    throw new Error('Senha incorreta');
  });
  store.db = normalizeDb(best.data);
  setSession(best.keyCtx);
  store.locked = false;
  await persistLocal();
  pullIfNewer();
  return store.db;
}

export async function resume() {
  const s = JSON.parse(sessionStorage.getItem(SS_KEY) || 'null');
  if (!s) return false;
  try {
    const keyCtx = { raw: s.raw, salt: s.salt, iterations: s.iterations };
    const best = await openBest([localVault(), await remoteVault()], async (v) => ({ data: await decryptWithKey(v, keyCtx), keyCtx }));
    store.db = normalizeDb(best.data);
    setSession(keyCtx);
    pullIfNewer();
    return true;
  } catch {
    sessionStorage.removeItem(SS_KEY);
    return false;
  }
}

export async function setup(password, initial) {
  const keyCtx = await deriveKeyCtx(password);
  store.db = normalizeDb(initial || emptyDb());
  store.db.meta.updatedAt = new Date().toISOString();
  setSession(keyCtx);
  await persistLocal(true);
}

export async function changePassword(newPassword) {
  const keyCtx = await deriveKeyCtx(newPassword);
  setSession(keyCtx);
  touch();
  await persistLocal(true);
}

// ---------- Persistência ----------
let saveTimer = null;
let syncTimer = null;
function touch() {
  store.db.meta.updatedAt = new Date().toISOString();
}
export function save() {
  touch();
  emit();
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => { saveTimer = null; persistLocal(true); }, 300);
}
// Grava imediatamente o que estiver pendente (antes de bloquear ou fechar).
export async function flush() {
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; await persistLocal(true); }
}
// Uma aba por vez grava o cofre local (Web Locks); antes de gravar, mescla o que outra aba tenha salvo.
const withLock = (fn) => (navigator.locks?.request ? navigator.locks.request('ams-vault', fn) : fn());
let lastIv = null; // iv do último cofre que esta aba gravou ou já mesclou
async function absorbLocal(raw) {
  if (!raw || !store.db || !store.keyCtx) return false;
  let v;
  try { v = JSON.parse(raw); } catch { return false; }
  if (!v || v.iv === lastIv) return false;
  try {
    const data = await decryptWithKey(v, store.keyCtx);
    const r = mergeInto(store.db, data);
    lastIv = v.iv;
    return r;
  } catch {
    return false; // outra senha (troca de senha em outra aba): mantém os dados desta aba
  }
}
async function persistLocal(markPending = false) {
  if (!store.db || !store.keyCtx) return;
  return withLock(async () => {
    const r = await absorbLocal(localStorage.getItem(LS_VAULT));
    if (r && r.changedTarget) emit(false, true);
    const vault = await encryptVault(store.db, store.keyCtx);
    localStorage.setItem(LS_VAULT, JSON.stringify(vault));
    lastIv = vault.iv;
    if (markPending) {
      store.syncState.pendingSince = store.syncState.pendingSince || new Date().toISOString();
      saveSync();
      scheduleSync();
    }
    return vault;
  });
}
// Outra aba gravou: mescla na hora e atualiza a tela.
window.addEventListener('storage', async (e) => {
  if (e.key === LS_SYNC) {
    try { store.syncState = JSON.parse(e.newValue || '{}'); } catch {}
    emit(true);
    return;
  }
  if (e.key !== LS_VAULT || !store.db || store.locked) return;
  const r = await absorbLocal(e.newValue);
  if (r && r.changedTarget) emit(false, true);
});
function saveSync() {
  localStorage.setItem(LS_SYNC, JSON.stringify(store.syncState));
}
function scheduleSync() {
  const g = store.db?.settings?.github;
  if (!g || !g.autoSync || !gh.configured(g)) return;
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => pushNow().catch(() => {}), 4000);
}

export async function pushNow() {
  const g = store.db.settings.github;
  if (!gh.configured(g)) throw new Error('Configure a sincronização com o GitHub em Configurações');
  store.syncing = true;
  store.syncError = null;
  emit(true);
  try {
    let vault;
    for (let attempt = 0; ; attempt++) {
      await absorbRemote(g, true); // traz o que outro dispositivo/aba enviou antes de sobrescrever
      vault = await persistLocal(false);
      try {
        await gh.pushVault(g, vault);
        break;
      } catch (e) {
        if (attempt < 2 && /Conflito|409|422/.test(e.message)) continue;
        throw e;
      }
    }
    store.syncState.pendingSince = null;
    store.syncState.lastPush = new Date().toISOString();
    saveSync();
  } catch (e) {
    store.syncError = e.message;
    throw e;
  } finally {
    store.syncing = false;
    emit(true);
  }
}

let lastRemoteIv = null;
async function absorbRemote(g, forPush = false) {
  const v = await gh.pullVault(g);
  if (!v || v.iv === lastRemoteIv) return false;
  // Ao enviar depois de trocar a senha, a versão do GitHub ainda usa a senha antiga: esta prevalece.
  if (forPush && v.kdf?.salt !== store.keyCtx.salt) return false;
  try {
    const data = await decryptWithKey(v, store.keyCtx);
    const r = mergeInto(store.db, data);
    lastRemoteIv = v.iv;
    if (r.changedTarget) emit(false, true);
    return r;
  } catch {
    throw new Error('A versão do GitHub usa outra senha. Entre com ela ou envie esta versão.');
  }
}

// Ao abrir (e ao voltar para a aba), traz do GitHub o que outro dispositivo enviou, mesclando registro a registro.
// force = substituir tudo pela versão do GitHub (botão em Configurações).
export async function pullIfNewer(force = false) {
  const g = store.db?.settings?.github;
  if (!gh.configured(g)) return false;
  if (!force) {
    try {
      const r = await absorbRemote(g);
      if (!r) return false;
      await persistLocal(r.changedOther);
      store.syncState.lastPull = new Date().toISOString();
      saveSync();
      return r.changedTarget;
    } catch (e) {
      store.syncError = e.message;
      emit(true);
      return false;
    }
  }
  try {
    const v = await gh.pullVault(g);
    if (!v) return false;
    let data;
    try {
      data = await decryptWithKey(v, store.keyCtx);
    } catch {
      store.syncError = 'A versão do GitHub usa outra senha. Entre com ela ou envie esta versão.';
      emit(true);
      return false;
    }
    store.db = normalizeDb(data);
    lastRemoteIv = v.iv;
    lastIv = localVault()?.iv || null; // substituição explícita: não mescla de volta a cópia local
    await persistLocal(false);
    store.syncState.pendingSince = null;
    store.syncState.lastPull = new Date().toISOString();
    saveSync();
    emit();
    return true;
  } catch (e) {
    store.syncError = e.message;
    emit(true);
    return false;
  }
}

// ---------- Eventos ----------
export function subscribe(fn) {
  store.listeners.add(fn);
  return () => store.listeners.delete(fn);
}
function emit(statusOnly = false, external = false) {
  store.listeners.forEach((fn) => fn(statusOnly, external));
}

// ---------- CRUD ----------
export const all = (c) => store.db[c];
export const get = (c, id) => store.db[c].find((r) => r.id === id);
export function upsert(c, rec) {
  const now = new Date().toISOString();
  if (c === 'prospects' && rec.stage === '✓ No Salesforce' && !rec.sfAt) rec = { ...rec, sfAt: now.slice(0, 10) };
  if (!rec.id) {
    rec = { id: uid(c.slice(0, 2)), createdAt: now, ...rec };
    rec.updatedAt = now;
    store.db[c].push(rec);
  } else {
    const i = store.db[c].findIndex((r) => r.id === rec.id);
    rec = { ...rec, updatedAt: now };
    if (i >= 0) store.db[c][i] = rec;
    else store.db[c].push(rec);
  }
  save();
  return rec;
}
export function patch(c, id, changes) {
  const r = get(c, id);
  if (!r) return;
  return upsert(c, { ...r, ...changes });
}
export function remove(c, id) {
  const now = new Date().toISOString();
  const del = (store.db.meta.deleted = store.db.meta.deleted || {});
  const bury = (r) => (del[r.id] = now);
  const touchRec = (r, k) => { r[k] = ''; r.updatedAt = now; };
  store.db[c] = store.db[c].filter((r) => (r.id === id ? (bury(r), false) : true));
  if (c === 'accounts') {
    COLLECTIONS.forEach((k) => {
      if (!['accounts', 'plans', 'quotas'].includes(k)) store.db[k] = store.db[k].filter((r) => (r.accountId === id ? (bury(r), false) : true));
    });
    store.db.accounts.forEach((a) => a.parentId === id && touchRec(a, 'parentId'));
  }
  if (c === 'units') {
    store.db.units.forEach((u) => u.parentUnitId === id && touchRec(u, 'parentUnitId'));
    ['contacts', 'licenses', 'prospects', 'interactions', 'techActivities', 'techPool', 'trainings', 'engagements'].forEach((k) => store.db[k].forEach((r) => r.unitId === id && touchRec(r, 'unitId')));
  }
  save();
}
export function setSettings(changes) {
  store.db.settings = { ...store.db.settings, ...changes };
  store.db.meta.settingsAt = new Date().toISOString();
  save();
}

// ---------- Importação / exportação ----------
export function exportJson() {
  const copy = JSON.parse(JSON.stringify(store.db));
  copy.settings.github = { ...copy.settings.github, token: '' }; // nunca exporta o token
  return JSON.stringify(copy, null, 2);
}
export function importJson(obj, mode = 'merge') {
  const incoming = normalizeDb(obj);
  if (mode === 'replace') {
    const keepGh = store.db.settings.github;
    const now = new Date().toISOString();
    const keep = new Set(COLLECTIONS.flatMap((c) => incoming[c].map((r) => r.id)));
    const deleted = { ...(store.db.meta.deleted || {}), ...(incoming.meta.deleted || {}) };
    COLLECTIONS.forEach((c) => store.db[c].forEach((r) => !keep.has(r.id) && (deleted[r.id] = now)));
    COLLECTIONS.forEach((c) => incoming[c].forEach((r) => (r.updatedAt = now)));
    incoming.meta.deleted = deleted;
    incoming.meta.settingsAt = now;
    store.db = incoming;
    if (!incoming.settings.github.token) store.db.settings.github = keepGh;
    lastIv = localVault()?.iv || null;
  } else {
    COLLECTIONS.forEach((c) => {
      for (const rec of incoming[c]) {
        const i = store.db[c].findIndex((r) => r.id === rec.id);
        const stamped = { ...rec, updatedAt: new Date().toISOString() };
        if (i >= 0) store.db[c][i] = { ...store.db[c][i], ...stamped };
        else store.db[c].push(stamped);
      }
    });
    if (obj.weekReviews) Object.entries(obj.weekReviews).forEach(([k, v]) => (store.db.weekReviews[k] = { ...v, at: new Date().toISOString() }));
  }
  save();
}

// ---------- Pacote de mapa da conta (casamento por nome, não por id) ----------
// Formato: { kind: 'ams-map', account: { match: ['WEG'] }, accountFill: {...},
//   contacts: [{ key, name, email, title, role, level, unit, notes }],
//   units: [{ key, match: ['nome', 'apelido'], parent: 'key-da-mae' | null, set: {...}, soft: {...}, fill: {...}, leader: 'key-contato', whitespace: {...} }] }
// set = sempre aplica (estrutura); soft = só se vazio ou valor padrão; fill = só se vazio (seu texto nunca é sobrescrito).
const SOFT_DEFAULTS = { priority: ['Média'], penetration: ['Desconhecido'], type: ['Departamento'] };
const keyName = (x) => norm(x).replace(/\(.*?\)/g, ' ').replace(/^(dep|sec|weg)\s+/g, '').replace(/[^a-z0-9&]+/g, ' ').trim();
export function applyMapPackage(pkg, { dryRun = false } = {}) {
  const db = dryRun ? JSON.parse(JSON.stringify(store.db)) : store.db;
  const now = new Date().toISOString();
  const rep = { unitsCreated: [], unitsUpdated: [], contactsCreated: [], contactsLinked: [], kept: [] };
  const terms = (pkg.account?.match || []).map(keyName);
  const acc = db.accounts.find((a) => terms.includes(keyName(a.name)) || (a.sfName && terms.includes(keyName(a.sfName))));
  if (!acc) throw new Error('Conta não encontrada: ' + (pkg.account?.match || []).join(' / '));
  const fill = (rec, obj, label) => Object.entries(obj || {}).forEach(([k, v]) => {
    if (v === undefined || v === null || v === '') return;
    const cur = rec[k];
    if (cur === undefined || cur === null || String(cur).trim() === '') rec[k] = v;
    else if (String(cur).trim() !== String(v).trim()) rep.kept.push(`${label} · ${k}`);
  });
  if (pkg.accountFill) fill(acc, pkg.accountFill, acc.name);
  // contatos
  const cmap = {};
  (pkg.contacts || []).forEach((c) => {
    let rec = db.contacts.find((x) => x.accountId === acc.id && ((c.email && x.email && norm(x.email) === norm(c.email)) || keyName(x.name) === keyName(c.name)));
    if (!rec) {
      rec = { id: uid('co'), createdAt: now, updatedAt: now, accountId: acc.id, engagement: 3, name: c.name };
      db.contacts.push(rec);
      rep.contactsCreated.push(c.name);
    }
    const { key, unit, ...fields } = c;
    fill(rec, fields, c.name);
    rec.updatedAt = now;
    cmap[key] = { rec, unit };
  });
  // unidades (na ordem do arquivo: mães antes das filhas)
  const umap = {};
  (pkg.units || []).forEach((u) => {
    const parentId = u.parent ? umap[u.parent]?.id : '';
    const names = [u.set?.name || u.fill?.name, ...(u.match || [])].filter(Boolean).map(keyName);
    const cands = db.units.filter((x) => x.accountId === acc.id && !Object.values(umap).includes(x) && names.includes(keyName(x.name)));
    let rec = cands.find((x) => (x.parentUnitId || '') === (parentId || '')) || cands[0];
    const label = u.set?.name || u.match?.[0];
    if (!rec) {
      rec = { id: uid('un'), createdAt: now, accountId: acc.id, name: label };
      db.units.push(rec);
      rep.unitsCreated.push(label);
    } else rep.unitsUpdated.push(rec.name);
    Object.assign(rec, u.set || {});
    rec.parentUnitId = parentId || '';
    Object.entries(u.soft || {}).forEach(([k, v]) => { if (!rec[k] || (SOFT_DEFAULTS[k] || []).includes(rec[k])) rec[k] = v; });
    fill(rec, u.fill, rec.name);
    if (u.leader && cmap[u.leader] && !rec.leaderId) rec.leaderId = cmap[u.leader].rec.id;
    if (u.whitespace) rec.whitespace = { ...u.whitespace, ...(rec.whitespace || {}) };
    rec.updatedAt = now;
    umap[u.key] = rec;
  });
  Object.values(cmap).forEach(({ rec, unit }) => {
    if (unit && umap[unit] && !rec.unitId) { rec.unitId = umap[unit].id; rep.contactsLinked.push(rec.name); }
  });
  if (!dryRun) save();
  return { account: acc.name, ...rep };
}
export const syncPending = () => !!store.syncState.pendingSince;
export { today };
