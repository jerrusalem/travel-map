{
'use strict';
{ const fc = document.getElementById('fontcss'); if(fc){ const on = () => { fc.media = 'all'; }; if(fc.sheet) on(); else fc.addEventListener('load', on); } }
/* ========== 基础 ========== */
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const uid = p => p + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const PALETTE = ['#c8553d','#3f6fb5','#5f9e6e','#e0a526','#b0436f','#7a5ba8','#2f8c8c','#e07b39','#8a6a3a','#d7708f','#4f5f8f','#9aa83a'];
const PALNAME = ['朱砂','群青','石绿','藤黄','胭脂','青莲','石青','橘红','赭石','桃红','黛蓝','草绿'];
let toastT;
function toast(msg, ms = 2600){ const t = $('#toast'); t.textContent = msg; t.hidden = false; clearTimeout(toastT); toastT = setTimeout(() => t.hidden = true, ms); }

/* ========== 地理数据 ========== */
const T = window.MAPTOPO;
const counties = topojson.feature(T, T.objects.county).features;
const prefs = topojson.feature(T, T.objects.pref).features;
const outline = topojson.feature(T, T.objects.outline);
const rivers = topojson.feature(T, T.objects.rivers).features;
const lakes = topojson.feature(T, T.objects.lakes).features;
const nine = topojson.feature(T, T.objects.nine);
const countyById = new Map(counties.map(f => [f.properties.id, f]));
const prefById = new Map(prefs.map(f => [f.properties.pref, f]));
const countiesByPref = d3.group(counties, f => f.properties.pref);
const BASE = window.SPOTS.map(r => ({id:r[0], n:r[1], lon:r[2], lat:r[3], lv:r[4], cat:r[5], c:r[6] || null, p:r[7], d:r[8]}));
const ALIAS = window.SPOT_ALIAS || {};
const sid = id => ALIAS[id] || id;
const LVORD = {'5A':0, '4A':1, '3A':2};
const lvo = s => LVORD[s.lv] ?? 3;

/* ========== 状态与存储 ========== */
const S = {people:{}, visits:{}, cspots:{}, trips:{}};
/* Firebase 后端：把 Firestore 包装成和 Claude db 相同的接口，下面的 Store 代码两边通用 */
async function firebaseBackend(cfg){
  const V = '10.12.2', base = `https://www.gstatic.com/firebasejs/${V}/`;
  const [app, fs, au] = await Promise.all([import(base + 'firebase-app.js'), import(base + 'firebase-firestore.js'), import(base + 'firebase-auth.js')]);
  const a = app.initializeApp(cfg);
  const store = fs.initializeFirestore(a, {localCache: fs.persistentLocalCache()});
  const auth = au.getAuth(a);
  // 先等浏览器里保存的登录状态恢复；没有才新建匿名身份（否则每次刷新都会变成新用户）
  await auth.authStateReady();
  const user = auth.currentUser || (await au.signInAnonymously(auth)).user;
  const snap = d => ({id: d.id, exists: d.exists(), data: () => d.data(), metadata: d.metadata});
  const qsnap = q => ({docs: q.docs.map(snap), size: q.size, empty: q.empty, metadata: q.metadata});
  const docRef = path => { const r = fs.doc(store, path); return {
    id: r.id, path,
    get: async () => snap(await fs.getDoc(r)),
    set: v => fs.setDoc(r, v), update: v => fs.updateDoc(r, v), delete: () => fs.deleteDoc(r),
    onSnapshot: (n, e) => fs.onSnapshot(r, d => n(snap(d)), e)
  }; };
  const colRef = (path, lim) => { const c = fs.collection(store, path), q = lim ? fs.query(c, fs.limit(lim)) : c; return {
    path, doc: id => docRef(path + '/' + id), limit: n => colRef(path, n),
    get: async () => qsnap(await fs.getDocs(q)),
    onSnapshot: (n, e) => fs.onSnapshot(q, {includeMetadataChanges: false}, d => n(qsnap(d)), e)
  }; };
  return {db: {doc: docRef, collection: colRef}, uid: user.uid};
}
/* 腾讯云开发后端（国内可用，PostgreSQL 环境）：浏览器用匿名身份直接读写数据库，
   权限由数据库行级安全（RLS）保证：只有加入了某张地图的人才能读写它的记录。
   为了让下面的 Store 两边通用，这里把数据库包装成和 Claude db 相同的接口（按路径分派）。 */
function loadScript(src){ return new Promise((ok, no) => { const el = document.createElement('script'); el.src = src; el.onload = ok; el.onerror = () => no(new Error('load ' + src)); document.head.appendChild(el); }); }
async function cloudbaseBackend(cfg){
  if(!window.cloudbase) await loadScript('https://static.cloudbase.net/cloudbase-js-sdk/3.11.2/cloudbase.full.js');
  const app = window.cloudbase.init({env: cfg.env, region: cfg.region || 'ap-shanghai', accessKey: cfg.accessKey});
  const auth = app.auth;
  let sess = (await auth.getSession()).data?.session;
  if(!sess){
    const r = await auth.signInAnonymously();
    if(r.error) throw r.error;
    sess = (await auth.getSession()).data?.session || r.data?.session;
  }
  const uid = sess && sess.user && (sess.user.id || sess.user.sub || sess.user.uid);
  if(!uid) throw new Error('no session');
  const db = app.rdb();
  const chk = (r, what) => {
    if(r && r.error){
      const e = new Error((r.error.message || what) + '');
      e.code = r.error.code === '42501' ? 'permission-denied' : r.error.code === '23503' ? 'not-found' : 'unavailable';
      e.pg = r.error.code;
      throw e;
    }
    return r ? r.data : null;
  };
  // 轮询：每张地图一个，页面可见时每 15 秒取一次增量，写入后 0.8 秒内补取一次
  const pollers = new Map();
  async function fetchItems(space, since){
    const out = [];
    for(let from = 0; ; from += 1000){
      let q = db.from('tm_items').select('kind,id,data,u,deleted').eq('space_id', space);
      q = since ? q.gte('u', since - 2000) : q.eq('deleted', false);
      const rows = chk(await q.order('u', {ascending: true}).range(from, from + 999), 'list') || [];
      out.push(...rows);
      if(rows.length < 1000) break;
    }
    return out;
  }
  function poller(space){
    if(pollers.has(space)) return pollers.get(space);
    const P = {since: 0, cache: {}, subs: {}, timer: 0, busy: false, again: false};
    KINDS.forEach(k => { P.cache[k] = new Map(); P.subs[k] = new Set(); });
    const emit = () => KINDS.forEach(k => {
      const docs = [...P.cache[k].values()].map(it => ({id: it.id, exists: true, data: () => it.data, metadata: {fromCache: false}}));
      P.subs[k].forEach(f => f.next({docs, size: docs.length, empty: !docs.length, metadata: {fromCache: false, hasPendingWrites: false}}));
    });
    P.tick = async () => {
      if(P.busy){ P.again = true; return; }
      P.busy = true;
      try{
        for(const it of await fetchItems(space, P.since)){
          if(!P.cache[it.kind]) continue;
          if(it.deleted) P.cache[it.kind].delete(it.id); else P.cache[it.kind].set(it.id, it);
          if(it.u > P.since) P.since = it.u;
        }
        emit();
      }catch(e){ console.error(e); }
      P.busy = false;
      if(P.again){ P.again = false; P.tick(); }
    };
    P.soon = () => { clearTimeout(P.st); P.st = setTimeout(P.tick, 800); };
    P.start = () => { if(P.timer) return; P.tick(); P.timer = setInterval(() => { if(document.visibilityState === 'visible') P.tick(); }, 15000); };
    P.stopIfIdle = () => { if(KINDS.every(k => !P.subs[k].size)){ clearInterval(P.timer); pollers.delete(space); } };
    pollers.set(space, P);
    return P;
  }
  document.addEventListener('visibilitychange', () => { if(document.visibilityState === 'visible') pollers.forEach(P => P.tick()); });
  const snapOf = (exists, data) => ({exists, data: () => data, metadata: {fromCache: false}});
  const readMeta = async sp => (chk(await db.from('tm_spaces').select('name,t').eq('id', sp), 'meta') || [])[0];
  const parse = path => path.split('/');
  function docRef(path){
    const p = parse(path);
    if(p[0] === 'data' && p[1] === 'users') {
      const save = async v => { chk(await db.from('tm_profiles').upsert({uid, spaces: v.spaces || [], cur: v.cur || null}, {onConflict: 'uid'}), 'profile'); };
      return {
        path, id: p[3],
        get: async () => { const r = (chk(await db.from('tm_profiles').select('spaces,cur').eq('uid', uid), 'profile') || [])[0]; return snapOf(!!r, r ? {spaces: r.spaces || [], cur: r.cur || ''} : undefined); },
        set: save, update: save, delete: async () => {}
      };
    }
    if(p[0] === 's' && p[2] === 'meta') {
      const sp = p[1];
      return {
        path, id: 'info',
        // 读名称；还不是成员时，凭邀请码加入（地图不存在则数据库外键拒绝 → 视为不存在）
        get: async () => {
          let m = await readMeta(sp);
          if(!m){
            const r = await db.from('tm_members').insert({space_id: sp, uid});
            if(r.error){ if(r.error.code === '23503') return snapOf(false); if(r.error.code !== '23505') chk(r, 'join'); }
            m = await readMeta(sp);
          }
          return snapOf(!!m, m ? {name: m.name, t: m.t} : undefined);
        },
        set: async v => {
          chk(await db.from('tm_spaces').insert({id: sp, name: String(v.name || '').slice(0, 40), t: v.t || Date.now(), created_by: uid}), 'create');
          chk(await db.from('tm_members').insert({space_id: sp, uid}), 'member');
        },
        update: async v => { chk(await db.from('tm_spaces').update({name: String(v.name || '').slice(0, 40)}).eq('id', sp), 'rename'); },
        delete: async () => {}
      };
    }
    if(p[0] === 's' && p.length === 4) {
      const [, sp, kind, id] = p;
      const write = async (data, deleted) => {
        chk(await db.from('tm_items').upsert({space_id: sp, kind, id, data, deleted}, {onConflict: 'space_id,kind,id'}), 'save');
        const P = pollers.get(sp); if(P) P.soon();
      };
      return {
        path, id,
        set: v => write(v, false), delete: () => write({}, true),
        get: async () => snapOf(false), update: async () => { throw Object.assign(new Error('unsupported'), {code: 'invalid_argument'}); }
      };
    }
    throw new TypeError('unsupported path ' + path);
  }
  function colRef(path){
    const p = parse(path);
    return {
      path, doc: id => docRef(path + '/' + id), limit: () => colRef(path),
      get: async () => ({docs: [], size: 0, empty: true, metadata: {fromCache: false}}),
      onSnapshot(next, error){
        if(!(p[0] === 's' && p.length === 3)) return () => {};
        const P = poller(p[1]), sub = {next, error};
        P.subs[p[2]].add(sub); P.start();
        if(P.since || P.cache[p[2]].size) setTimeout(() => P.tick(), 0);
        return () => { P.subs[p[2]].delete(sub); P.stopIfIdle(); };
      }
    };
  }
  const leaveSpace = async sp => { chk(await db.from('tm_members').delete().eq('space_id', sp).eq('uid', uid), 'leave'); };
  return {db: {doc: docRef, collection: colRef, leaveSpace}, uid};
}
const KINDS = ['people', 'visits', 'cspots', 'trips'];
const LEGACY = {people:'tm_people', visits:'tm_visits', cspots:'tm_spots', trips:'tm_trips'};
const newCode = () => { const a = new Uint8Array(15); crypto.getRandomValues(a); return 'm' + [...a].map(x => (x % 36).toString(36)).join(''); };
const Store = {
  mode:'local', db:null, readOnly:false, uid:null, profile:null, space:null, spaceName:'', unsubs:[], legacy:0, ready:false,
  loadLocal(){ try{ const d = JSON.parse(localStorage.getItem('tm-v1') || '{}'); for(const k in S) S[k] = d[k] || {}; }catch(e){} },
  saveLocal(){ try{ localStorage.setItem('tm-v1', JSON.stringify(S)); }catch(e){ toast('浏览器不允许本地保存，记得用“数据 → 备份”'); } },
  col(kind){ return this.db.collection(`s/${this.space}/${kind}`); },
  async put(kind, obj){
    if(this.readOnly){ toast('你目前只有查看权限'); return; }
    if(this.mode === 'shared' && !this.space){ toast('地图还在加载，稍等一下'); return; }
    S[kind][obj.id] = obj; render();
    if(this.mode === 'local'){ this.saveLocal(); return; }
    const body = {...obj}; delete body.id;
    try{ await this.col(kind).doc(obj.id).set(body); }catch(e){ this.fail(e); }
  },
  async del(kind, id){
    if(this.readOnly){ toast('你目前只有查看权限'); return; }
    delete S[kind][id]; render();
    if(this.mode === 'local'){ this.saveLocal(); return; }
    try{ await this.col(kind).doc(id).delete(); }catch(e){ this.fail(e); }
  },
  fail(e){
    if(e && e.code === 'permission-denied' && Store.backend === 'cloudbase'){ toast('没有权限：你还没有加入这张地图'); return; }
    if(e && (e.code === 'invalid_argument' || e.code === 'permission-denied')){ this.readOnly = true; renderMode(); toast('没能保存：你只有查看权限，请让分享人把你的权限改为 Editor'); }
    else if(e && e.code === 'quota_exceeded') toast('存储空间已满，删掉一些旧记录再试');
    else toast('保存失败，请稍后再试');
  },
  async saveProfile(){ await this.db.collection('data/users/' + this.uid).doc('profile').set(this.profile); },
  async initShared(){
    let db = null;
    if(window.CLOUDBASE_CONFIG && window.CLOUDBASE_CONFIG.env){
      try{ const cb = await cloudbaseBackend(window.CLOUDBASE_CONFIG); db = cb.db; this.uid = cb.uid; this.backend = 'cloudbase'; }
      catch(e){ console.error(e); toast('连不上腾讯云开发，暂时用本机保存', 5000); return; }
    } else if(window.FIREBASE_CONFIG){
      try{ const fb = await firebaseBackend(window.FIREBASE_CONFIG); db = fb.db; this.uid = fb.uid; this.backend = 'firebase'; }
      catch(e){ console.error(e); toast('连不上 Firebase，暂时用本机保存', 5000); return; }
    } else {
      if(!(window.claude && typeof window.claude.use === 'function')) return;
      try{ db = await window.claude.use('db'); }catch(e){ db = null; }
      if(!db) return;
      this.backend = 'claude';
    }
    this.mode = 'shared'; this.db = db;
    for(const k in S) S[k] = {};
    render();
    if(this.backend === 'claude'){
      let u = null;
      try{ u = await window.claude.use('user'); }catch(e){}
      try{ if(u){ this.uid = await u.id(); const can = await u.can('data.write'); if(can === false) this.readOnly = true; } }catch(e){}
    }
    if(!this.uid){ this.readOnly = true; renderMode(); toast('需要登录 Claude 才能保存自己的地图', 5000); return; }
    try{
      const snap = await db.collection('data/users/' + this.uid).doc('profile').get();
      this.profile = snap.exists ? {...snap.data()} : null;
    }catch(e){ this.profile = null; }
    if(!this.profile || !(this.profile.spaces || []).length){
      if(this.readOnly){ renderMode(); toast('你目前只有查看权限：请让分享人把你的权限改为 Editor，再刷新页面', 8000); return; }
      const id = newCode();
      this.profile = {spaces:[{id, name:'我的地图'}], cur:id};
      try{ await db.doc(`s/${id}/meta/info`).set({name:'我的地图', t:Date.now()}); await this.saveProfile(); }
      catch(e){ this.fail(e); return; }
    }
    this.ready = true;
    await this.switchTo(this.profile.cur || this.profile.spaces[0].id, true);
    if(this.backend === 'claude'){ try{ const lg = await db.collection(LEGACY.visits).limit(1).get(); this.legacy = lg.size; }catch(e){} }
    const m = location.hash.match(/^#join-([a-z0-9]{8,40})$/);
    if(m) openSpaceMenu('join', m[1]);
  },
  async switchTo(id, initial){
    this.unsubs.forEach(f => f()); this.unsubs = [];
    this.space = id; this.spaceName = (this.profile.spaces.find(x => x.id === id) || {}).name || '地图';
    for(const k in S) S[k] = {};
    if(!initial && this.profile.cur !== id){ this.profile.cur = id; this.saveProfile().catch(e => this.fail(e)); }
    renderMode(); render(); home(600);
    let pending = KINDS.length;
    const timer = setTimeout(() => toast('数据暂时连不上，显示的可能不是最新', 4000), 10000);
    for(const kind of KINDS){
      let first = true;
      this.unsubs.push(this.col(kind).onSnapshot(snap => {
        if(this.space !== id) return;
        const m = {};
        snap.docs.forEach(d => { if(d.exists) m[d.id] = {...d.data(), id:d.id}; });
        S[kind] = m;
        if(first && !snap.metadata.fromCache){ first = false; if(--pending === 0) clearTimeout(timer); }
        scheduleRender();
      }, err => { clearTimeout(timer); toast('数据读取出错：' + (err && err.code || '')); }));
    }
    // 同步地图名称（别人可能改过）
    this.db.doc(`s/${id}/meta/info`).get().then(sn => { const nm = sn.exists && sn.data().name; if(nm && this.space === id && !this.profile.spaces.some(x => x.id !== id && x.name === nm)){ this.spaceName = nm; renderMode(); } }).catch(() => {});
  },
  async createSpace(name){
    const id = newCode();
    await this.db.doc(`s/${id}/meta/info`).set({name, t:Date.now()});
    this.profile.spaces.push({id, name}); this.profile.cur = id; await this.saveProfile();
    await this.switchTo(id, true);
  },
  async joinSpace(code){
    if(this.profile.spaces.some(x => x.id === code)){ await this.switchTo(code); return '你已经在这张地图里了'; }
    const sn = await this.db.doc(`s/${code}/meta/info`).get();
    if(!sn.exists) throw new Error('nf');
    let name = String(sn.data().name || '共享地图').slice(0, 24);
    if(this.profile.spaces.some(x => x.name === name)) name += '（共享）';
    this.profile.spaces.push({id:code, name}); this.profile.cur = code; await this.saveProfile();
    await this.switchTo(code, true);
    return `已加入「${name}」`;
  },
  async leaveSpace(id){
    if(this.profile.spaces.length < 2) return;
    if(this.db.leaveSpace){ try{ await this.db.leaveSpace(id); }catch(e){ console.error(e); } }
    this.profile.spaces = this.profile.spaces.filter(x => x.id !== id);
    if(this.profile.cur === id) this.profile.cur = this.profile.spaces[0].id;
    await this.saveProfile(); await this.switchTo(this.profile.cur, true);
  },
  async renameSpace(name){
    await this.db.doc(`s/${this.space}/meta/info`).update({name});
    const sp = this.profile.spaces.find(x => x.id === this.space); if(sp) sp.name = name;
    this.spaceName = name; await this.saveProfile(); renderMode();
  },
  async importLegacy(){
    let n = 0;
    for(const kind of KINDS){
      const snap = await this.db.collection(LEGACY[kind]).get();
      for(const d of snap.docs){ if(!S[kind][d.id]){ await this.put(kind, {...d.data(), id:d.id}); n++; } }
    }
    return n;
  }
};
let rq = 0;
function scheduleRender(){ if(rq) return; rq = requestAnimationFrame(() => { rq = 0; render(); }); }

/* ========== 景点（含自定义） ========== */
function allSpots(){ return BASE.concat(Object.values(S.cspots).map(c => ({...c, custom:true}))); }
let spotIndex = new Map();
function rebuildSpots(){ spotIndex = new Map(allSpots().map(s => [s.id, s])); }
const cxy = new Map();
function spotXY(s, v){
  if(s.lon != null) return proj([s.lon, s.lat]);
  const c = s.c || (v && v.c), k = c || s.p;
  if(!cxy.has(k)){ const f = c ? countyById.get(c) : prefById.get(s.p); cxy.set(k, f ? path.centroid(f) : [0, 0]); }
  return cxy.get(k);
}

/* ========== 地图 ========== */
const svg = d3.select('#map');
const W0 = 1000, H0 = 800;
const frame = {type:'Feature', geometry:{type:'MultiPoint', coordinates:[[73.5,18],[135,53.6],[73.5,40],[135,30],[105,18],[105,53.6],[124,52],[87,49]]}};
const proj = d3.geoConicEqualArea().parallels([25, 47]).rotate([-105, 0]).fitSize([W0, H0], frame);
const path = d3.geoPath(proj);

const defs = svg.append('defs');
defs.html(`
 <filter id="wash" x="-2%" y="-2%" width="104%" height="104%">
  <feTurbulence type="fractalNoise" baseFrequency="0.06" numOctaves="3" seed="4" result="n"/>
  <feDisplacementMap in="SourceGraphic" in2="n" scale="2.4" xChannelSelector="R" yChannelSelector="G" result="d"/>
  <feTurbulence type="fractalNoise" baseFrequency="0.5" numOctaves="2" seed="9" result="g"/>
  <feColorMatrix in="g" type="matrix" values="0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 -0.9 1.15" result="ga"/>
  <feComposite in="d" in2="ga" operator="in"/>
 </filter>
 <filter id="rough" x="-2%" y="-2%" width="104%" height="104%">
  <feTurbulence type="fractalNoise" baseFrequency="0.4" numOctaves="2" seed="2" result="n"/>
  <feDisplacementMap in="SourceGraphic" in2="n" scale="0.9" xChannelSelector="R" yChannelSelector="G"/>
 </filter>
 <filter id="soft"><feGaussianBlur stdDeviation="2.2"/></filter>
 <symbol id="g-S" viewBox="-24 -36 48 38" overflow="visible">
  <path d="M-22 0 L-6 -30 Q-3 -34 0 -30 L7 -19 L11 -23 Q12 -24 13 -23 L23 0Z" fill="#aab6b9" opacity=".8"/>
  <path d="M-1 -31 Q1 -30 7 -19 L12 -23 L23 0 L5 0 Q6 -14 -1 -31Z" fill="#6f7f88" opacity=".55"/>
  <path d="M-10 -23 L-6 -30 Q-3 -34 0 -30 L4 -23.5 L1.5 -25 L-1.5 -22 L-4.5 -25.5 L-7 -22.5Z" fill="#fbfbf6"/>
  <path d="M-22 0 L-6 -30 Q-3 -34 0 -30 L7 -19 M9 -21 L11 -23 Q12 -24 13 -23 L23 0" fill="none" stroke="#4e4a46" stroke-width="1.1" stroke-linecap="round" stroke-linejoin="round"/>
  <path d="M-13 -5 l3 -5 M-16 -1 l2 -4 M-9 -9 l2 -3" stroke="#4e4a46" stroke-width=".6" stroke-linecap="round"/>
 </symbol>
 <symbol id="g-m" viewBox="-18 -24 36 25" overflow="visible">
  <path d="M-17 0 Q-10 -12 -4 -20 Q-1 -23 2 -19 Q9 -10 16 0Z" fill="#b6b58b" opacity=".78"/>
  <path d="M0 -21 Q3 -20 7 -13 Q12 -6 16 0 L4 0 Q6 -10 0 -21Z" fill="#7d7a52" opacity=".5"/>
  <path d="M-17 0 Q-10 -12 -4 -20 Q-1 -23 2 -19 Q9 -10 16 0" fill="none" stroke="#54462f" stroke-width="1" stroke-linecap="round"/>
  <path d="M-9 -6 l2.5 -4 M-12 -2 l2 -3" stroke="#54462f" stroke-width=".6" stroke-linecap="round"/>
 </symbol>
 <symbol id="g-t" viewBox="-14 -18 28 19" overflow="visible">
  <ellipse cx="-5" cy="-9" rx="5.2" ry="7.5" fill="#6f9a5e" opacity=".72"/>
  <ellipse cx="5" cy="-7" rx="4.4" ry="6.2" fill="#5b8a52" opacity=".72"/>
  <path d="M-3 -12 q2 3 0 7 M7 -9 q1.5 2 0 5" stroke="#3f6340" stroke-width=".7" fill="none"/>
  <path d="M-5 -2 V1 M5 -1 V1" stroke="#5b4a36" stroke-width="1.1" stroke-linecap="round"/>
 </symbol>
 <symbol id="g-d" viewBox="-14 -6 28 7" overflow="visible">
  <path d="M-13 0 Q-7 -6 -1 0 M1 0 Q6 -5 12 0" fill="none" stroke="#c09a55" stroke-width="1.1" stroke-linecap="round"/>
  <circle cx="-4" cy="-2.2" r=".6" fill="#b48b46"/><circle cx="7" cy="-1.8" r=".6" fill="#b48b46"/><circle cx="2" cy="-4" r=".5" fill="#b48b46"/>
 </symbol>
 <symbol id="g-g" viewBox="-8 -7 16 8" overflow="visible">
  <path d="M-6 0 q1 -4 -1 -6 M-3 0 q0 -5 2 -7 M0 0 q1 -4 4 -5 M3 0 q2 -3 5 -3" fill="none" stroke="#8a9a5b" stroke-width=".9" stroke-linecap="round"/>
 </symbol>
 <marker id="arrow" viewBox="0 -5 10 10" refX="6" markerWidth="6" markerHeight="6" orient="auto"><path d="M0 -4 L8 0 L0 4" fill="none" stroke="#b8492f" stroke-width="1.6"/></marker>
`);
const patDefs = defs.append('g');

const world = svg.append('g').attr('class', 'world');
const gSea = world.append('g');
const gLand = world.append('g');
const gFill = world.append('g').attr('class', 'fills');
const gPrefTint = world.append('g').attr('class', 'tints');
const gTerrain = world.append('g').attr('class', 'terrain');
const gWater = world.append('g').attr('class', 'water');
const gBorders = world.append('g').attr('class', 'borders');
const gSel = world.append('g').attr('class', 'sel');
const gHit = world.append('g').attr('class', 'hit');
const gSpots = world.append('g').attr('class', 'spots');
const gRoute = world.append('g').attr('class', 'route');
const gLabels = world.append('g').attr('class', 'labels');
const gCart = world.append('g').attr('id', 'cartouche').attr('class', 'cart');

// 海岸涟漪 + 陆地
[[16,.10],[9,.16],[4,.26]].forEach(([w,o]) => gSea.append('path').datum(outline).attr('d', path).attr('fill','none').attr('stroke','#7fb0c2').attr('stroke-width', w).attr('stroke-opacity', o).attr('stroke-linejoin','round').attr('class','ripple'));
gLand.append('path').datum(outline).attr('d', path).attr('class', 'land');
gLand.append('path').datum(outline).attr('d', path).attr('class', 'landwash');

// 轻量模式（手机/触屏）：去掉最贵的滤镜，地形图标减半
const LITE = matchMedia('(pointer:coarse)').matches || innerWidth <= 760;
document.documentElement.classList.toggle('lite', LITE);
// 地形
const glyphs = gTerrain.selectAll('use').data(window.TERRAIN.filter((d, i) => !LITE || d[2] === 'S' || i % 2 === 0).map(d => {
  const [x, y] = proj([d[0], d[1]]);
  const base = {S:12, m:8, t:7, d:7, g:4.5}[d[2]] * d[3];
  const asp = {S:38/48, m:25/36, t:19/28, d:7/28, g:8/16}[d[2]];
  return {x, y, w: base, h: base * asp, t: d[2]};
})).join('use').attr('href', d => '#g-' + d.t);
function sizeGlyphs(gs){
  glyphs.each(function(d){
    const w = d.w * gs, h = d.h * gs;
    this.setAttribute('x', (d.x - w / 2).toFixed(2)); this.setAttribute('y', (d.y - h).toFixed(2));
    this.setAttribute('width', w.toFixed(2)); this.setAttribute('height', h.toFixed(2));
  });
}
sizeGlyphs(1);

// 水系
gWater.selectAll('path.lake').data(lakes).join('path').attr('class','lake').attr('d', path);
gWater.selectAll('path.river').data(rivers).join('path').attr('class','river').attr('d', path)
  .style('--rw', d => Math.max(0.3, (9 - (d.properties.r ?? 8)) * 0.28).toFixed(2));

// 边界
gBorders.append('path').attr('class','b-pref').attr('d', path(topojson.mesh(T, T.objects.pref, (a,b) => a !== b && a.properties.prov === b.properties.prov)));
gBorders.append('path').attr('class','b-prov').attr('d', path(topojson.mesh(T, T.objects.pref, (a,b) => a !== b && a.properties.prov !== b.properties.prov)));
gBorders.append('path').attr('class','b-country').attr('d', path(outline));

// 点击层
let hovered = null;
gHit.selectAll('path').data(prefs).join('path').attr('d', path)
  .on('pointermove', (ev, d) => {
    if(picking) return;
    const t = $('#tip'); t.hidden = false;
    const prov = d.properties.prov, pn = d.properties.pn;
    t.textContent = prov === pn ? pn : prov + ' · ' + pn;
    t.style.left = (ev.clientX + 14) + 'px'; t.style.top = (ev.clientY + 12) + 'px';
    if(hovered !== ev.currentTarget){ d3.select(hovered).classed('hov', false); hovered = ev.currentTarget; d3.select(hovered).classed('hov', true); }
  })
  .on('pointerleave', ev => { $('#tip').hidden = true; d3.select(ev.currentTarget).classed('hov', false); hovered = null; })
  .on('click', (ev, d) => { if(picking) return; openPref(d.properties.pref); });

// 地名
const provGroups = d3.group(prefs, f => f.properties.prov);
const PROVFIX = {'内蒙古自治区':[112,43.6],'河北省':[115.6,38.6],'甘肃省':[103.6,36.3],'广东省':[113.4,23.6],'香港':[114.6,22.0],'澳门':[113.2,21.8],'天津市':[117.9,39.2],'北京市':[116.3,40.4],'上海市':[121.9,31.0],'海南省':[109.8,19.2],'江苏省':[119.6,33.2],'陕西省':[108.9,35.4],'辽宁省':[122.6,41.4],'黑龙江省':[128,47.6],'台湾省':[121,23.7]};
const shortProv = n => n.replace(/(壮族|回族|维吾尔)?自治区|省|市$/g, '').replace('特别行政区','');
const provLabels = [...provGroups].map(([prov, fs]) => {
  let xy = PROVFIX[prov] ? proj(PROVFIX[prov]) : path.centroid(topojson.merge(T, T.objects.pref.geometries.filter(g => g.properties.prov === prov)));
  return {prov, xy, name: shortProv(prov)};
});
gLabels.selectAll('text.lp').data(provLabels).join('text').attr('class', d => 'lp' + (['香港','澳门','天津市','北京市','上海市'].includes(d.prov) ? ' small' : ''))
  .attr('x', d => d.xy[0]).attr('y', d => d.xy[1]).text(d => d.name);
gLabels.selectAll('text.lc').data(prefs.filter(f => f.properties.pn !== f.properties.prov || f.properties.pref.length===6)).join('text').attr('class','lc')
  .each(function(d){ const c = path.centroid(d); this.setAttribute('x', c[0]); this.setAttribute('y', c[1]); })
  .text(d => d.properties.pn.replace(/(市|地区|自治州|盟)$/,'').replace(/(藏族|彝族|蒙古族|哈萨克|回族|朝鲜族|土家族苗族|苗族侗族|布依族苗族|壮族苗族|傣族景颇族|傈僳族|白族|哈尼族彝族|傣族|景颇族|柯尔克孜|藏族羌族|蒙古族藏族|土家族)$/,''));
[['长江',[112.2,29.9]],['黄河',[108.4,40.6]],['东海',[124.4,29.4]],['南海',[115.5,19.5]],['黄海',[122.8,35.2]],['渤海',[120.2,39.1]],['青藏高原',[88,33.4]],['塔克拉玛干沙漠',[83,39.3]],['四川盆地',[105.6,30.4]],['东北平原',[124.8,45.2]]]
  .forEach(([n, ll], i) => gLabels.append('text').attr('class', i < 6 ? 'lw' : 'lg').attr('x', proj(ll)[0]).attr('y', proj(ll)[1]).text(n));

// 南海诸岛小图
{
  const ins = d3.select('#inset'); const iw = 118, ih = 160;
  const ip = d3.geoConicEqualArea().parallels([25,47]).rotate([-105,0]).fitExtent([[6,6],[iw-6,ih-14]], {type:'Feature',geometry:{type:'MultiPoint',coordinates:[[106,3],[123,25]]}});
  const ipath = d3.geoPath(ip);
  ins.append('path').datum(outline).attr('d', ipath).attr('fill','#efe2c3').attr('stroke','#5b4a36').attr('stroke-width',.6);
  ins.append('path').datum(nine).attr('d', ipath).attr('fill','none').attr('stroke','#5b4a36').attr('stroke-width',1);
  ins.append('text').attr('x', iw/2).attr('y', ih-4).attr('text-anchor','middle').attr('class','cps').style('font-size','13px').text('南海诸岛');
}

// 题签：画在地图左上角的空白处，随地图一起缩放
{

  gCart.append('rect').attr('class', 'cbox2');
  gCart.append('rect').attr('class', 'cbox');
  gCart.append('text').attr('class', 'ct').attr('x', 14).attr('y', 34).text('山河行迹');
  gCart.append('text').attr('class', 'sub').attr('x', 15).attr('y', 52).text('中国地级市旅行地图');
  gCart.append('text').attr('id', 'stats').attr('class', 'cs').attr('x', 15).attr('y', 68);
}
function placeCart(){
  const b = path.bounds(outline), sc = innerWidth <= 760 ? 2 : 1;
  gCart.attr('transform', `translate(${(b[0][0] - (sc > 1 ? 10 : 0)).toFixed(1)},${(b[0][1] - (sc > 1 ? 105 * sc - 80 : 0)).toFixed(1)}) scale(${sc})`);
}
placeCart();
function fitCart(){
  let w = 150;
  gCart.selectAll('text').each(function(){ try{ w = Math.max(w, this.getComputedTextLength() + 30); }catch(e){} });
  gCart.select('.cbox').attr('width', w).attr('height', 80);
  gCart.select('.cbox2').attr('x', -3).attr('y', -3).attr('width', w + 6).attr('height', 86);
}

/* ========== 缩放 ==========
   手势进行中只用 CSS transform 平移/缩放已经画好的 SVG（GPU 合成，不重绘），
   松手后再把真正的变换写进地图并重绘一次。SVG 比屏幕大一圈，拖动时边缘不露白。 */
const stage = d3.select('#stage');
const OVER = 0.2;                       // 每边多画 20%
let K = 1, applied = d3.zoomIdentity, OX = 0, OY = 0;
function layoutOver(){ OX = innerWidth * OVER; OY = innerHeight * OVER; }
layoutOver();
function applyWorld(t){
  applied = t; K = t.k;
  svg.style('transform', null);
  world.attr('transform', `translate(${OX},${OY}) ${t}`);
  world.style('--k', K).style('--ks', Math.pow(K, 0.6).toFixed(3)).style('--fs', innerWidth <= 760 ? .72 : 1);
  svg.classed('z2', K >= 2.2).classed('z5', K >= 5).classed('z9', K >= 9);
  const gs = 1 / Math.pow(Math.max(K, 1), 0.55);
  if(Math.abs(gs - lastGs) > .01){ lastGs = gs; sizeGlyphs(gs); }
  declutter();
}
let lastGs = 1;
const zoom = d3.zoom().scaleExtent([0.7, 40])
  .on('start', () => { $('#tip').hidden = true; })
  .on('zoom', ev => {
    const t = ev.transform, dk = t.k / applied.k;
    const tx = t.x - applied.x * dk, ty = t.y - applied.y * dk;
    // SVG 的原点在 (-OX,-OY)，把缩放中心换算到 SVG 自己的坐标
    svg.style('transform', `translate(${tx}px,${ty}px) scale(${dk})`)
       .style('transform-origin', `${OX}px ${OY}px`);
  })
  .on('end', ev => applyWorld(ev.transform));
stage.call(zoom).on('dblclick.zoom', null);
function viewBoxArea(){
  const w = innerWidth, h = innerHeight, mobile = w <= 760;
  const panelOpen = !$('#panel').hidden;
  return {x0: mobile ? 0 : 0, y0: mobile ? 60 : 70, x1: (!mobile && panelOpen) ? w - 420 : w, y1: (mobile && panelOpen) ? h * .34 : h};
}
function fitBounds(b, pad = 0.82, maxK = 24, dur = 750){
  const a = viewBoxArea();
  const dx = b[1][0] - b[0][0], dy = b[1][1] - b[0][1];
  const k = Math.min(maxK, pad / Math.max(dx / (a.x1 - a.x0), dy / (a.y1 - a.y0)));
  const cx = (b[0][0] + b[1][0]) / 2, cy = (b[0][1] + b[1][1]) / 2;
  const t = d3.zoomIdentity.translate((a.x0 + a.x1) / 2 - k * cx, (a.y0 + a.y1) / 2 - k * cy).scale(k);
  if(dur) stage.transition().duration(dur).call(zoom.transform, t); else stage.call(zoom.transform, t);
}
const homeB = (() => { const b = path.bounds(outline); return [[b[0][0], b[0][1]], [b[1][0], Math.min(b[1][1], proj([110, 17.6])[1])]]; })();
function home(dur = 0){ fitBounds(homeB, 0.94, 3, dur); }

/* ========== 渲染 ========== */
let hidden = new Set();      // 隐藏的旅伴
let selPref = null, openSpot = null, panelMode = null, pq = '', pqAll = false, plv = '';
const lvKey = s => s.lv || 'o';
const personColor = id => (S.people[id] && S.people[id].color) || '#9b8f80';
function patternFor(colors){
  if(colors.length === 1) return colors[0];
  const key = 'st' + colors.map(c => c.replace('#','')).join('');
  if(patDefs.select('#' + key).empty()){
    const w = 1.4, p = patDefs.append('pattern').attr('id', key).attr('patternUnits','userSpaceOnUse')
      .attr('width', w * colors.length).attr('height', 10).attr('patternTransform','rotate(38)');
    colors.forEach((c, i) => p.append('rect').attr('x', i * w).attr('y', 0).attr('width', w + .05).attr('height', 10).attr('fill', c));
  }
  return `url(#${key})`;
}
function derived(){
  const bySpot = new Map(), byCounty = new Map(), byPref = new Map();
  for(const v of Object.values(S.visits)){
    const s = spotIndex.get(sid(v.s)); if(!s) continue;
    const who = (v.who || []).filter(p => !hidden.has(p));
    if(!who.length && (v.who || []).length) continue;
    if(!bySpot.has(s.id)) bySpot.set(s.id, []); bySpot.get(s.id).push(v);
    const cc = s.c || v.c;
    for(const [m, key] of (cc ? [[byCounty, cc], [byPref, s.p]] : [[byPref, s.p]])){
      if(!m.has(key)) m.set(key, new Set());
      who.forEach(p => m.get(key).add(p));
    }
  }
  return {bySpot, byCounty, byPref};
}
const ordered = set => [...set].sort((a, b) => (S.people[a]?.order ?? 0) - (S.people[b]?.order ?? 0) || a.localeCompare(b));
let D = {bySpot:new Map(), byCounty:new Map(), byPref:new Map()};

function render(){
  rebuildSpots();
  D = derived();
  // 区县填色
  const filled = [...D.byCounty].map(([id, set]) => ({f: countyById.get(id), colors: ordered(set).map(personColor)})).filter(d => d.f);
  gFill.selectAll('path').data(filled, d => d.f.properties.id).join('path')
    .attr('d', d => path(d.f)).attr('fill', d => d.colors.length ? patternFor(d.colors) : '#9b8f80')
    .attr('stroke', d => d.colors[0] || '#9b8f80');
  // 地级市淡染
  const tints = [...D.byPref].map(([id, set]) => ({f: prefById.get(id), c: personColor(ordered(set)[0])})).filter(d => d.f);
  gPrefTint.selectAll('path').data(tints, d => d.f.properties.pref).join('path').attr('d', d => path(d.f)).attr('fill', d => d.c);
  gLabels.selectAll('text.lc').classed('lit', d => D.byPref.has(d.properties.pref));
  renderSpots(); renderPeople(); renderStats(); declutter();
  if(panelMode === 'pref') renderPanelPref(true); else if(panelMode === 'route') renderRoutePanel(true);
}
function renderSpots(){
  const list = [];
  for(const [id, vs] of D.bySpot){ const s = spotIndex.get(id); if(s) list.push({s, vs, colors: ordered(new Set(vs.flatMap(v => v.who || []).filter(p => !hidden.has(p)))).map(personColor), v:true}); }
  if(selPref) for(const s of spotIndex.values()) if(s.p === selPref && s.lon != null && !D.bySpot.has(s.id) && (!plv || lvKey(s) === plv)) list.push({s, colors:[], v:false});
  const g = gSpots.selectAll('g.sp').data(list, d => d.s.id).join(enter => {
    const g = enter.append('g').attr('class','sp');
    g.on('click', (ev, d) => { ev.stopPropagation(); openPref(d.s.p, d.s.id); });
    return g;
  });
  g.attr('transform', d => { const [x, y] = spotXY(d.s, d.vs && d.vs[0]); return `translate(${x.toFixed(2)},${y.toFixed(2)})`; })
    .classed('visited', d => d.v).classed('in', d => d.s.p === selPref).classed('a5', d => d.s.lv === '5A').classed('a4', d => d.s.lv === '4A');
  g.each(function(d){
    const el = d3.select(this);
    el.selectAll('*').remove();
    const inner = el.append('g').attr('class','sc');
    if(d.v){
      const n = d.colors.length || 1;
      (d.colors.length ? d.colors : ['#9b8f80']).forEach((c, i) => inner.append('circle').attr('r', 4.2 * (1 - i / (n + 1))).attr('fill', c).attr('stroke', i ? 'none' : '#3e2f20').attr('stroke-width', .7));
    } else {
      inner.append('circle').attr('r', d.s.lv === '5A' ? 2.8 : d.s.lv === '4A' ? 2.4 : 1.9).attr('class','dot');
    }
    el.append('text').attr('class','ls').attr('x', 0).attr('y', 0).text(d.s.n.replace(/（.*?）|\(.*?\)/g,'').replace(/(旅游景区|景区|旅游区|风景名胜区|风景区)$/,''));
  });
}
function renderStats(){
  if(Store.mode === 'shared' && !Store.space && Store.readOnly) return;
  const c = D.byCounty.size, p = D.byPref.size, s = D.bySpot.size;
  $('#stats').textContent = s ? `已点亮 ${p} 个地级市 · ${c} 个区县 · ${s} 处景点` : '点击任意地级市，开始记录旅程';
  fitCart();
}
function renderMode(){
  const sh = Store.mode === 'shared';
  $('#modeline').textContent = sh && (Store.backend === 'firebase' || Store.backend === 'cloudbase') ? '这张地图只有拿到邀请码的人能看到。换浏览器或清除浏览数据前，记得先复制自己地图的邀请码备用。' : sh ? (Store.readOnly ? '你目前只有查看权限，无法建立自己的地图。请让分享人在分享设置里把你的权限改为 Editor（组织外的人必须是 Editor 才能保存），然后刷新页面。' : '只有加入这张地图的人能看到里面的记录') : '本机保存 · 记录只存在这个浏览器里';
  $('#btnMore').textContent = sh && Store.space ? Store.spaceName : (sh && Store.readOnly ? '只读模式' : '数据');
  if(sh && !Store.space && Store.readOnly) $('#stats').textContent = '只能查看：请让分享人在分享设置里把你的权限改为 Editor（可编辑），再刷新页面';
  $('#cartouche .sub').textContent = sh && Store.space ? '地图 · ' + Store.spaceName : '中国地级市旅行地图';
  fitCart();
  renderSpaceBox();
}
let spForm = null, spArg = '';
function renderSpaceBox(){
  const box = $('#spacebox');
  if(Store.mode !== 'shared' || !Store.ready){ box.innerHTML = ''; return; }
  const sps = Store.profile.spaces;
  let h = `<p class="sbt">我的地图</p><div class="spaces">${sps.map(x => `<button data-sp="${esc(x.id)}" class="${x.id === Store.space ? 'on' : ''}">${esc(x.id === Store.space ? Store.spaceName : x.name)}</button>`).join('')}</div>
    <div class="sprow"><button data-f="invite">邀请别人</button><button data-f="join">加入地图</button><button data-f="new">新建</button><button data-f="more">更多</button></div>`;
  if(spForm === 'invite') h += `<div class="spf"><p>把这个邀请码发给对方。对方打开同一个链接，点右上角「${esc(Store.spaceName)}」→「加入地图」，输入邀请码，就能和你一起看、一起记这张地图。</p>
    <div class="sprow"><input id="spCode" readonly value="${esc(Store.space)}"><button id="spCopy">复制</button></div>
    ${Store.backend !== 'claude'
      ? `<p class="muted">或者直接把这个链接发给对方，打开就会提示加入：</p><div class="sprow"><input id="spLink" readonly value="${esc(location.origin + location.pathname + '#join-' + Store.space)}"><button id="spCopyL">复制链接</button></div>`
      : `<p class="muted">也可以在链接末尾加上 <b>#join-${esc(Store.space)}</b> 发给对方，打开后会直接提示加入。对方还需要在分享设置里被设为 Editor（可编辑）才能记录。</p>`}</div>`;
  if(spForm === 'join') h += `<form class="spf" id="spJoinF"><p>输入别人发给你的邀请码：</p><div class="sprow"><input id="spIn" value="${esc(spArg)}" placeholder="邀请码" autocomplete="off"><button class="primary" type="submit">加入</button></div></form>`;
  if(spForm === 'new') h += `<form class="spf" id="spNewF"><p>新建一张空白地图（例如和家人、和某个朋友各一张）：</p><div class="sprow"><input id="spName" maxlength="20" placeholder="地图名称" required><button class="primary" type="submit">新建</button></div></form>`;
  if(spForm === 'more') h += `<form class="spf" id="spRenF"><p>给当前地图改名（所有成员都会看到）：</p><div class="sprow"><input id="spRen" maxlength="20" value="${esc(Store.spaceName)}"><button type="submit">改名</button></div>
    ${sps.length > 1 ? `<button type="button" id="spLeave" class="danger">退出「${esc(Store.spaceName)}」</button><p class="muted">退出后地图里的记录不会删除，其他成员还能看到；你凭邀请码可以重新加入。</p>` : ''}
    ${Store.legacy ? `<button type="button" id="spLegacy">导入旧版共享数据到这张地图</button>` : ''}</form>`;
  box.innerHTML = h;
}
function openSpaceMenu(form, arg){ spForm = form; spArg = arg || ''; renderMode(); $('#moremenu').hidden = false; }
$('#moremenu').addEventListener('click', async e => {
  e.stopPropagation();
  const t = e.target;
  const sp = t.closest('[data-sp]'); if(sp){ if(sp.dataset.sp !== Store.space){ closePanelSoft(); await Store.switchTo(sp.dataset.sp); } return; }
  const f = t.closest('[data-f]'); if(f){ spForm = spForm === f.dataset.f ? null : f.dataset.f; spArg = ''; renderSpaceBox(); return; }
  if(t.id === 'spCopyL'){ try{ await navigator.clipboard.writeText($('#spLink').value); toast('链接已复制'); }catch(err){ $('#spLink').select(); toast('请手动复制链接'); } }
  if(t.id === 'spCopy'){ try{ await navigator.clipboard.writeText(Store.space); toast('邀请码已复制'); }catch(err){ $('#spCode').select(); toast('请手动复制邀请码'); } }
  if(t.id === 'spLeave'){ closePanelSoft(); await Store.leaveSpace(Store.space); spForm = null; renderSpaceBox(); toast('已退出'); }
  if(t.id === 'spLegacy'){ const n = await Store.importLegacy(); Store.legacy = 0; spForm = null; renderSpaceBox(); toast(`导入了 ${n} 条`); }
});
$('#moremenu').addEventListener('submit', async e => {
  e.preventDefault(); e.stopPropagation();
  try{
    if(e.target.id === 'spJoinF'){ const code = $('#spIn').value.trim().replace(/^#?join-/, '').toLowerCase(); if(!/^[a-z0-9]{8,40}$/.test(code)){ toast('邀请码格式不对'); return; } closePanelSoft(); toast(await Store.joinSpace(code)); }
    if(e.target.id === 'spNewF'){ const n = $('#spName').value.trim(); if(!n) return; closePanelSoft(); await Store.createSpace(n); toast(`已新建「${n}」`); }
    if(e.target.id === 'spRenF'){ const n = $('#spRen').value.trim(); if(!n) return; await Store.renameSpace(n); toast('已改名'); }
    spForm = null; renderSpaceBox();
  }catch(err){ if(err && err.message === 'nf') toast('没找到这个邀请码对应的地图'); else Store.fail(err); }
});
function closePanelSoft(){ if(!$('#panel').hidden) closePanel(); hidden = new Set(); R.who = new Set(); R.order = null; R.tripId = null; }

/* ========== 标签避让 ========== */
let dcT = 0;
function declutter(){
  cancelAnimationFrame(dcT);
  dcT = requestAnimationFrame(() => {
    
    const els = [...document.querySelectorAll('#map .sp .ls, #map .lc, #map .lco, #map .lp, #map .lw, #map .lg')];
    els.forEach(e => e.classList.remove('hid'));
    const pri = e => e.classList.contains('lp') ? 0 : (e.classList.contains('lw') || e.classList.contains('lg')) ? 7 : e.classList.contains('ls') ? (e.parentNode.classList.contains('visited') ? 1 : e.parentNode.classList.contains('a5') ? 2 : e.parentNode.classList.contains('a4') ? 4 : 6) : e.classList.contains('lc') ? 3 : 5;
    const vis = els.filter(e => getComputedStyle(e).display !== 'none').map(e => ({e, p: pri(e), r: e.getBoundingClientRect()})).filter(o => o.r.width > 0);
    vis.sort((a, b) => a.p - b.p);
    const kept = [];
    for(const o of vis){
      const r = o.r, hit = kept.some(k => r.left < k.right + 3 && r.right > k.left - 3 && r.top < k.bottom + 1 && r.bottom > k.top - 1);
      if(hit) o.e.classList.add('hid'); else kept.push(r);
    }
  });
}

/* ========== 旅伴 ========== */
let managing = false, pickColor = PALETTE[0];
function renderPeople(){
  const ps = Object.values(S.people).sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  const counts = d3.rollup(Object.values(S.visits).flatMap(v => v.who || []), v => v.length, d => d);
  $('#chips').innerHTML = ps.length ? ps.map(p => `<span class="chip ${hidden.has(p.id) ? 'off' : ''}" data-id="${esc(p.id)}" role="button" tabindex="0" title="点击显示/隐藏">
    <i style="background:${esc(p.color)}"></i>${esc(p.name)}<span class="muted">${counts.get(p.id) || 0}</span>
    ${managing ? `<button class="del" data-del="${esc(p.id)}" aria-label="删除">×</button>` : ''}</span>`).join('')
    : '<span class="muted">先添加一位旅伴，每人一种颜色</span>';
  const used = new Set(ps.map(p => p.color));
  if(!$('#addPerson').hidden && used.has(pickColor)) pickColor = PALETTE.find(c => !used.has(c)) || pickColor;
  $('#swatches').innerHTML = PALETTE.map((c, i) => `<button type="button" data-c="${c}" class="${c === pickColor ? 'on' : ''}" style="background:${c}" title="${PALNAME[i]}" aria-label="${PALNAME[i]}"></button>`).join('');
}
$('#chips').addEventListener('click', e => {
  const del = e.target.closest('[data-del]');
  if(del){
    const id = del.dataset.del, n = Object.values(S.visits).filter(v => (v.who || []).includes(id)).length;
    if(n){ toast(`TA 还有 ${n} 条记录，先在景点里删掉这些记录`); return; }
    Store.del('people', id); return;
  }
  const chip = e.target.closest('.chip'); if(!chip) return;
  const id = chip.dataset.id; hidden.has(id) ? hidden.delete(id) : hidden.add(id); render();
});
$('#btnManage').onclick = () => { managing = !managing; $('#btnManage').textContent = managing ? '完成' : '管理'; renderPeople(); };
$('#btnAddPerson').onclick = () => { $('#addPerson').hidden = false; $('#btnAddPerson').hidden = true; renderPeople(); $('#pname').focus(); };
$('#swatches').addEventListener('click', e => { const b = e.target.closest('[data-c]'); if(b){ pickColor = b.dataset.c; renderPeople(); } });
$('#addPerson').addEventListener('submit', e => {
  e.preventDefault();
  const name = $('#pname').value.trim(); if(!name) return;
  const order = Object.keys(S.people).length;
  Store.put('people', {id: uid('p'), name, color: pickColor, order});
  $('#pname').value = ''; $('#addPerson').hidden = true; $('#btnAddPerson').hidden = false;
});

/* ========== 地级市面板 ========== */
function openPanel(){ $('#panel').hidden = false; }
function closePanel(){
  $('#panel').hidden = true; panelMode = null; selPref = null; openSpot = null; gSel.selectAll('*').remove(); gRoute.selectAll('*').remove();
  $('#btnRoute').classList.remove('on'); render();
}
$('#panelClose').onclick = closePanel;
addEventListener('keydown', e => { if(e.key === 'Escape'){ if(picking) stopPick(); else if(!$('#panel').hidden) closePanel(); } });

function openPref(id, spotId = null){
  const f = prefById.get(id); if(!f) return;
  const changed = selPref !== id;
  selPref = id; panelMode = 'pref'; openSpot = spotId; if(changed){ pq = ''; pqAll = false; plv = ''; }
  $('#btnRoute').classList.remove('on'); gRoute.selectAll('*').remove();
  openPanel();
  gSel.selectAll('*').remove();
  gSel.append('path').attr('class','sel-c').attr('d', path(topojson.mesh(T, {type:'GeometryCollection', geometries: T.objects.county.geometries.filter(g => g.properties.pref === id)}, (a, b) => a !== b)));
  gSel.append('path').attr('class','sel-p').attr('d', path(f));
  gSel.selectAll('text').data(countiesByPref.get(id) || []).join('text').attr('class','lco')
    .each(function(d){ const c = path.centroid(d); this.setAttribute('x', c[0]); this.setAttribute('y', c[1]); }).text(d => d.properties.name);
  if(changed || spotId) fitBounds(path.bounds(f), 0.8, 26);
  render();
  if(spotId) setTimeout(() => { const el = document.querySelector(`.spot[data-id="${CSS.escape(spotId)}"]`); if(el) el.scrollIntoView({block:'center', behavior:'smooth'}); }, 60);
}
const fmtWho = who => (who || []).map(p => `<span class="tag"><i style="background:${esc(personColor(p))}"></i>${esc(S.people[p]?.name || '?')}</span>`).join('');
let formWho = new Set();
function dispName(s){
  if(pqAll || !s.c) return s.n;
  const cn = countyById.get(s.c)?.properties.name || '';
  return cn && s.n.startsWith(cn) && s.n.length - cn.length >= 3 ? s.n.slice(cn.length) : s.n;
}
function spotRow(s){
  const vs = (D.bySpot.get(s.id) || []).slice().sort((a, b) => (a.d || '').localeCompare(b.d || ''));
  const allVs = Object.values(S.visits).filter(v => sid(v.s) === s.id).sort((a, b) => (a.d || '').localeCompare(b.d || ''));
  const colors = ordered(new Set(vs.flatMap(v => v.who || []))).map(personColor);
  const open = openSpot === s.id;
  const cname = pqAll ? `${prefById.get(s.p)?.properties.pn || ''}${s.c ? ' · ' + (countyById.get(s.c)?.properties.name || '') : ''}` : '';
  let h = `<div class="spot ${open ? 'open' : ''}" data-id="${esc(s.id)}">
    <div class="sn"><span><b>${esc(dispName(s))}</b>${s.lv ? `<span class="lv">${esc(s.lv)}</span>` : ''}${s.custom ? '<span class="cu">自定义</span>' : ''}${s.lon == null ? '<span class="cu" title="没有精确坐标，地图上标在区县中心">约略位置</span>' : ''}</span>
    <span class="vdots">${colors.map(c => `<i style="background:${esc(c)}"></i>`).join('')}</span></div>
    ${cname ? `<div class="sd">${esc(cname)}</div>` : ''}
    ${s.d && (open || !pqAll) ? `<div class="sd">${esc(s.d)}</div>` : ''}`;
  if(open){
    h += `<ul class="vlist">${allVs.map(v => `<li><span>${esc(v.d || '日期未填')}</span><span class="who">${fmtWho(v.who)}</span>${v.note ? `<span class="muted">${esc(v.note)}</span>` : ''}<button class="rm" data-rmv="${esc(v.id)}">删除</button></li>`).join('')}</ul>`;
    const ps = Object.values(S.people).sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    h += `<form class="vform" data-spot="${esc(s.id)}">
      <div class="row"><input type="date" name="d" aria-label="日期"><span class="muted">什么时候去的</span></div>
      ${s.c ? '' : `<div class="row"><select name="c" aria-label="所在区县"><option value="">在哪个区县？（选了才能点亮区县）</option>${(countiesByPref.get(s.p) || []).map(c => `<option value="${esc(c.properties.id)}">${esc(c.properties.name)}</option>`).join('')}</select></div>`}
      <div class="pick">${ps.length ? ps.map(p => `<button type="button" data-who="${esc(p.id)}" class="${formWho.has(p.id) ? 'on' : ''}"><i style="background:${esc(p.color)}"></i>${esc(p.name)}</button>`).join('') : '<span class="muted">左下角先添加旅伴</span>'}</div>
      <div class="row"><input type="text" name="note" maxlength="60" placeholder="备注（可选）"><button class="primary" type="submit">记一笔</button></div>
      ${s.custom ? `<button type="button" class="ghost" data-rmspot="${esc(s.id)}">删除这个自定义景点</button>` : ''}
    </form>`;
  }
  return h + '</div>';
}
function renderPanelPref(keep){
  const f = prefById.get(selPref); if(!f) return;
  const body = $('#panelBody');
  const st = keep ? body.scrollTop : 0;
  const focusSearch = document.activeElement && document.activeElement.classList.contains('psearch');
  const draft = keep ? body.querySelector('.vform') : null;
  const draftD = draft?.elements.d.value, draftN = draft?.elements.note.value;
  const cs = countiesByPref.get(selPref) || [];
  const q = pq.trim();
  let spots = [...spotIndex.values()].filter(s => pqAll ? (q && s.n.includes(q)) : s.p === selPref && (!q || s.n.includes(q) || (countyById.get(s.c)?.properties.name || '').includes(q)));
  const litC = cs.filter(c => D.byCounty.has(c.properties.id)).length;
  let nSpots = 0; for(const s of spotIndex.values()) if(s.p === selPref) nSpots++;
  let h = `<p class="pv">${esc(f.properties.prov === f.properties.pn ? '' : f.properties.prov)}</p><h2>${esc(f.properties.pn)}</h2>
    <p class="meta">${cs.length} 个区县 · 已点亮 ${litC} · 收录景点 ${nSpots}</p>
    <input class="psearch" type="search" placeholder="${pqAll ? '在全国搜索景点…' : '搜索本市景点或区县…'}" value="${esc(pq)}">
    <label class="scope"><input type="checkbox" id="scopeAll" ${pqAll ? 'checked' : ''}> 搜全国</label>`;
  if(pqAll){
    spots = spots.slice(0, 80);
    h += spots.length ? spots.map(spotRow).join('') : `<p class="empty">${q ? '没有找到，可以在地图上添加自定义景点' : '输入景点名称'}</p>`;
  } else {
    const cnt = d3.rollup(spots, v => v.length, lvKey);
    h += `<div class="lvf">${[['', '全部', spots.length], ['5A', '5A', cnt.get('5A') || 0], ['4A', '4A', cnt.get('4A') || 0], ['3A', '3A', cnt.get('3A') || 0], ['o', '其他', cnt.get('o') || 0]].filter(x => x[0] === '' || x[2]).map(([k, t, n]) => `<button data-lv="${k}" class="${plv === k ? 'on' : ''}">${t} <small>${n}</small></button>`).join('')}</div>`;
    if(plv) spots = spots.filter(s => lvKey(s) === plv);
    const byC = d3.group(spots, s => s.c || '');
    const order = cs.map(c => c.properties.id).filter(id => byC.has(id));
    if(byC.has('')) order.push('');
    for(const id of order){
      const cf = countyById.get(id), set = D.byCounty.get(id);
      h += `<div class="cty">${id ? esc(cf.properties.name) : '区县待定 <small class="muted">名录只给到城市</small>'}<span class="dots">${set ? ordered(set).map(p => `<i style="background:${esc(personColor(p))}"></i>`).join('') : ''}</span></div>`;
      h += byC.get(id).sort((a, b) => lvo(a) - lvo(b) || (D.bySpot.has(b.id) - D.bySpot.has(a.id))).map(spotRow).join('');
    }
    if(!order.length) h += `<p class="empty">${q ? '没有找到匹配的景点' : '这里还没有收录景点'}</p>`;
    h += `<div class="addcustom"><button class="ghost" id="btnPick">＋ 在地图上点选，添加自定义景点</button>
      <p class="muted">没收录的小众地方，也可以自己标在地图上。</p></div>`;
  }
  body.innerHTML = h;
  body.scrollTop = st;
  const fm = body.querySelector('.vform');
  if(fm && draft){ fm.elements.d.value = draftD || ''; fm.elements.note.value = draftN || ''; }
  if(focusSearch){ const i = body.querySelector('.psearch'); i.focus(); i.setSelectionRange(i.value.length, i.value.length); }
}
$('#panelBody').addEventListener('input', e => {
  if(e.target.classList.contains('psearch')){ pq = e.target.value; renderPanelPref(); }
});
$('#panelBody').addEventListener('change', e => { if(e.target.id === 'scopeAll'){ pqAll = e.target.checked; renderPanelPref(); } });
$('#panelBody').addEventListener('click', e => {
  if(panelMode !== 'pref') return;
  const t = e.target;
  if(t.id === 'btnPick'){ startPick(); return; }
  const lvb = t.closest('[data-lv]'); if(lvb){ plv = lvb.dataset.lv; renderPanelPref(); renderSpots(); declutter(); return; }
  const who = t.closest('[data-who]');
  if(who){ const id = who.dataset.who; formWho.has(id) ? formWho.delete(id) : formWho.add(id); who.classList.toggle('on'); return; }
  const rm = t.closest('[data-rmv]'); if(rm){ Store.del('visits', rm.dataset.rmv); return; }
  const rs = t.closest('[data-rmspot]');
  if(rs){ const id = rs.dataset.rmspot; if(Object.values(S.visits).some(v => sid(v.s) === id)){ toast('先删掉这个景点的记录'); return; } openSpot = null; Store.del('cspots', id); return; }
  if(t.closest('.vform')) return;
  const row = t.closest('.spot');
  if(row){
    const s = spotIndex.get(row.dataset.id);
    openSpot = openSpot === row.dataset.id ? null : row.dataset.id;
    if(s && s.p !== selPref){ openPref(s.p, s.id); return; }
    renderPanelPref(true);
    if(openSpot && s){ const [x, y] = spotXY(s); pulse(x, y); }
  }
});
$('#panelBody').addEventListener('submit', e => {
  e.preventDefault();
  const fm = e.target; if(!fm.classList.contains('vform')) return;
  if(!Object.keys(S.people).length){ toast('先在左下角添加旅伴'); return; }
  if(!formWho.size){ toast('选一下谁去的'); return; }
  const vv = {id: uid('v'), s: fm.dataset.spot, d: fm.elements.d.value || '', who: [...formWho], note: fm.elements.note.value.trim(), t: Date.now()};
  if(fm.elements.c && fm.elements.c.value) vv.c = fm.elements.c.value;
  Store.put('visits', vv);
  toast('已记下，区县点亮了');
});
function pulse(x, y){
  const c = gRoute.append('circle').attr('cx', x).attr('cy', y).attr('class','pulse');
  c.transition().duration(900).attr('r', 18 / K).style('opacity', 0).remove();
}

/* ========== 自定义景点 ========== */
let picking = false;
function startPick(){ picking = true; svg.classed('picking', true); toast('在地图上点一下这个地方的位置（Esc 取消）', 5000); }
function stopPick(){ picking = false; svg.classed('picking', false); }
svg.on('click.pick', ev => {
  if(!picking) return;
  const [mx, my] = d3.zoomTransform(stage.node()).invert(d3.pointer(ev, stage.node()));
  const ll = proj.invert([mx, my]);
  const pool = selPref ? (countiesByPref.get(selPref) || []) : counties;
  let cf = pool.find(f => d3.geoContains(f, ll)) || counties.find(f => d3.geoContains(f, ll));
  if(!cf){ toast('这个位置不在地图范围内'); return; }
  stopPick();
  showNameForm(ll, cf);
});
function showNameForm(ll, cf){
  const body = $('#panelBody');
  const box = document.createElement('form');
  box.className = 'vform';
  box.innerHTML = `<p class="muted">位置：${esc(cf.properties.pn)} · ${esc(cf.properties.name)}</p>
    <div class="row"><input type="text" name="n" maxlength="30" placeholder="景点名称" required><button class="primary" type="submit">添加</button></div>`;
  box.addEventListener('submit', e => {
    e.preventDefault(); e.stopPropagation();
    const n = box.elements.n.value.trim(); if(!n) return;
    const id = uid('u');
    Store.put('cspots', {id, n, lon: +ll[0].toFixed(4), lat: +ll[1].toFixed(4), c: cf.properties.id, p: cf.properties.pref, lv:'', d:''});
    openPref(cf.properties.pref, id);
  }, true);
  if(cf.properties.pref !== selPref){ openPref(cf.properties.pref); }
  $('#panelBody').querySelector('.addcustom')?.prepend(box);
  box.elements.n.focus();
}

/* ========== 全局搜索 ========== */
let gsel = 0, gitems = [];
function gsearch(q){
  q = q.trim(); const ul = $('#gresults');
  if(!q){ ul.hidden = true; return; }
  const out = [];
  for(const f of prefs) if(f.properties.pn.includes(q)) out.push({k:'城市', n:f.properties.pn, sub:f.properties.prov === f.properties.pn ? '' : f.properties.prov, go:() => openPref(f.properties.pref)});
  for(const f of counties) if(f.properties.name.includes(q) && out.length < 40) out.push({k:'区县', n:f.properties.name, sub:f.properties.pn, go:() => openPref(f.properties.pref)});
  const hits = [...spotIndex.values()].filter(s => s.n.includes(q)).sort((a, b) => lvo(a) - lvo(b)).slice(0, 50);
  for(const s of hits) if(out.length < 60) out.push({k: s.lv || '景点', n:s.n, sub: prefById.get(s.p)?.properties.pn || '', go:() => openPref(s.p, s.id)});
  gitems = out.slice(0, 40); gsel = 0;
  ul.innerHTML = gitems.length ? gitems.map((r, i) => `<li data-i="${i}" class="${i === 0 ? 'on' : ''}"><span>${esc(r.n)} <span class="k">${esc(r.sub)}</span></span><span class="k">${esc(r.k)}</span></li>`).join('') : '<li class="k">没有找到</li>';
  ul.hidden = false;
}
$('#gsearch').addEventListener('input', e => gsearch(e.target.value));
$('#gsearch').addEventListener('keydown', e => {
  const ul = $('#gresults'); if(ul.hidden || !gitems.length) return;
  if(e.key === 'ArrowDown' || e.key === 'ArrowUp'){ e.preventDefault(); gsel = (gsel + (e.key === 'ArrowDown' ? 1 : -1) + gitems.length) % gitems.length; [...ul.children].forEach((li, i) => li.classList.toggle('on', i === gsel)); ul.children[gsel].scrollIntoView({block:'nearest'}); }
  if(e.key === 'Enter'){ e.preventDefault(); pickResult(gsel); }
  if(e.key === 'Escape'){ ul.hidden = true; }
});
$('#gresults').addEventListener('click', e => { const li = e.target.closest('[data-i]'); if(li) pickResult(+li.dataset.i); });
function pickResult(i){ const r = gitems[i]; if(!r) return; $('#gresults').hidden = true; $('#gsearch').value = ''; $('#gsearch').blur(); r.go(); }
document.addEventListener('click', e => { if(!e.target.closest('.searchwrap')) $('#gresults').hidden = true; if(!e.target.closest('#btnMore,#moremenu')) $('#moremenu').hidden = true; });

/* ========== 旅行路线 ========== */
const R = {who:new Set(), from:'', to:'', order:null, title:'我们的旅行', tripId:null};
function routeVisits(){
  let vs = Object.values(S.visits).filter(v => spotIndex.has(sid(v.s)));
  if(R.who.size) vs = vs.filter(v => (v.who || []).some(p => R.who.has(p)));
  if(R.from) vs = vs.filter(v => v.d && v.d >= R.from);
  if(R.to) vs = vs.filter(v => v.d && v.d <= R.to);
  vs.sort((a, b) => (a.d || '9999').localeCompare(b.d || '9999') || (a.t || 0) - (b.t || 0));
  if(R.order){ const ix = new Map(R.order.map((id, i) => [id, i])); vs = vs.filter(v => ix.has(v.id)).sort((a, b) => ix.get(a.id) - ix.get(b.id)); }
  return vs;
}
function openRoute(){
  panelMode = 'route'; selPref = null; openSpot = null; gSel.selectAll('*').remove();
  $('#btnRoute').classList.add('on'); openPanel(); render(); drawRoute(true);
}
$('#btnRoute').onclick = () => panelMode === 'route' ? closePanel() : openRoute();
function renderRoutePanel(keep){
  const body = $('#panelBody'); const st = keep ? body.scrollTop : 0;
  if(keep && body.contains(document.activeElement) && document.activeElement.matches('input[type=text],input[type=date]')) return;
  const ps = Object.values(S.people).sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  const vs = routeVisits();
  const trips = Object.values(S.trips);
  body.innerHTML = `<div class="rp"><h2>旅行路线</h2>
    <p class="meta">按时间顺序把去过的景点连起来，可以手动调整顺序，再导出成一张旅行地图。</p>
    ${trips.length ? `<label>已保存的旅程</label><div class="trips">${trips.map(t => `<button data-trip="${esc(t.id)}">${esc(t.name)}</button>`).join('')}</div>` : ''}
    <label>谁的旅程</label>
    <div class="pick">${ps.map(p => `<button type="button" data-rwho="${esc(p.id)}" class="${R.who.has(p.id) ? 'on' : ''}"><i style="background:${esc(p.color)}"></i>${esc(p.name)}</button>`).join('') || '<span class="muted">还没有旅伴</span>'}</div>
    <div class="row"><label>从 <input type="date" id="rfrom" value="${esc(R.from)}"></label><label>到 <input type="date" id="rto" value="${esc(R.to)}"></label></div>
    <div class="row"><input type="text" id="rtitle" value="${esc(R.title)}" maxlength="24" aria-label="旅程名称" style="flex:1"><button class="ghost" id="rsave">${R.tripId ? '更新旅程' : '保存旅程'}</button>${R.tripId ? '<button class="ghost" id="rdel">删除</button>' : ''}</div>
    <ol class="rlist">${vs.map((v, i) => { const s = spotIndex.get(sid(v.s)); return `<li data-v="${esc(v.id)}"><span class="no">${i + 1}</span><span class="t">${esc(s.n)}<small>${esc(v.d || '日期未填')} · ${esc(prefById.get(s.p)?.properties.pn || '')}</small></span>
      <button data-up aria-label="上移">↑</button><button data-down aria-label="下移">↓</button><button data-out aria-label="移出路线">×</button></li>`; }).join('')}</ol>
    ${vs.length ? '' : '<p class="empty">这段时间还没有记录。先在城市里给景点“记一笔”。</p>'}
    <div class="row"><button class="primary" id="rdraw">在地图上画出来</button><button class="ghost" id="rreset">按时间重排</button></div>
  </div>`;
  body.scrollTop = st;
}
$('#panelBody').addEventListener('click', e => {
  if(panelMode !== 'route') return;
  const t = e.target;
  const w = t.closest('[data-rwho]'); if(w){ const id = w.dataset.rwho; R.who.has(id) ? R.who.delete(id) : R.who.add(id); R.order = null; renderRoutePanel(true); drawRoute(); return; }
  const tr = t.closest('[data-trip]'); if(tr){ const trip = S.trips[tr.dataset.trip]; if(trip){ Object.assign(R, {who:new Set(), from:'', to:'', order:[...(trip.visits || [])], title:trip.name, tripId:trip.id}); renderRoutePanel(); drawRoute(true); } return; }
  const li = t.closest('li[data-v]');
  if(li && t.closest('button')){
    const ids = routeVisits().map(v => v.id), i = ids.indexOf(li.dataset.v);
    if(t.hasAttribute('data-up') && i > 0) [ids[i-1], ids[i]] = [ids[i], ids[i-1]];
    if(t.hasAttribute('data-down') && i < ids.length - 1) [ids[i+1], ids[i]] = [ids[i], ids[i+1]];
    if(t.hasAttribute('data-out')) ids.splice(i, 1);
    R.order = ids; renderRoutePanel(true); drawRoute(); return;
  }
  if(t.id === 'rdraw') drawRoute(true);
  if(t.id === 'rreset'){ R.order = null; renderRoutePanel(true); drawRoute(); }
  if(t.id === 'rsave'){
    const ids = routeVisits().map(v => v.id); if(!ids.length){ toast('路线里还没有景点'); return; }
    R.title = $('#rtitle').value.trim() || '我们的旅行';
    const id = R.tripId || uid('t'); R.tripId = id; R.order = ids;
    Store.put('trips', {id, name: R.title, visits: ids}); toast('旅程已保存');
  }
  if(t.id === 'rdel' && R.tripId){ Store.del('trips', R.tripId); Object.assign(R, {order:null, tripId:null, title:'我们的旅行'}); renderRoutePanel(); drawRoute(); }
});
$('#panelBody').addEventListener('change', e => {
  if(panelMode !== 'route') return;
  if(e.target.id === 'rfrom'){ R.from = e.target.value; R.order = null; renderRoutePanel(); drawRoute(); }
  if(e.target.id === 'rto'){ R.to = e.target.value; R.order = null; renderRoutePanel(); drawRoute(); }
  if(e.target.id === 'rtitle') R.title = e.target.value.trim() || '我们的旅行';
});
function drawRoute(fit){
  gRoute.selectAll('*').remove();
  if(panelMode !== 'route') return;
  const vs = routeVisits(); if(!vs.length) return;
  const pts = vs.map(v => spotXY(spotIndex.get(sid(v.s)), v));
  const col = R.who.size === 1 ? personColor([...R.who][0]) : '#b8492f';
  if(pts.length > 1){
    const line = d3.line().curve(d3.curveCatmullRom.alpha(.5));
    // 每段稍微弯一点，像手画
    const segs = [];
    for(let i = 0; i < pts.length - 1; i++){
      const [a, b] = [pts[i], pts[i+1]]; const mx = (a[0] + b[0]) / 2, my = (a[1] + b[1]) / 2;
      const dx = b[0] - a[0], dy = b[1] - a[1], L = Math.hypot(dx, dy) || 1, bend = (i % 2 ? 1 : -1) * Math.min(L * .18, 30);
      segs.push(line([a, [mx - dy / L * bend, my + dx / L * bend], b]));
    }
    gRoute.selectAll('path.rt').data(segs).join('path').attr('class','rt').attr('d', d => d).attr('stroke', col).attr('marker-end','url(#arrow)');
  }
  const st = gRoute.selectAll('g.stop').data(pts).join('g').attr('class','stop').attr('transform', d => `translate(${d[0]},${d[1]})`);
  st.append('circle').attr('class','stamp').attr('stroke', col);
  st.append('text').attr('class','stampn').text((d, i) => i + 1);
  if(fit){
    const xs = pts.map(p => p[0]), ys = pts.map(p => p[1]); const pad = 14;
    fitBounds([[d3.min(xs) - pad, d3.min(ys) - pad], [d3.max(xs) + pad, d3.max(ys) + pad]], 0.8, 18);
  }
}

/* ========== 导出图片 ========== */
async function exportPNG(){
  const node = svg.node(), w = innerWidth, h = innerHeight;
  const clone = node.cloneNode(true);
  clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
  clone.setAttribute('width', w); clone.setAttribute('height', h); clone.setAttribute('viewBox', `${OX} ${OY} ${w} ${h}`); clone.style.transform = '';
  clone.querySelector('#cartouche')?.remove();
  const style = document.createElementNS('http://www.w3.org/2000/svg', 'style'); style.textContent = SVGCSS;
  clone.insertBefore(style, clone.firstChild);
  const bg = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
  bg.setAttribute('x', OX); bg.setAttribute('y', OY); bg.setAttribute('width', w); bg.setAttribute('height', h); bg.setAttribute('fill', '#efe5cf');
  clone.insertBefore(bg, clone.children[1]);
  const title = panelMode === 'route' ? R.title : '山河行迹';
  const sub = panelMode === 'route' ? [R.from, R.to].filter(Boolean).join(' — ') : ($('#stats').textContent || '');
  const tg = document.createElementNS('http://www.w3.org/2000/svg', 'g');
  tg.setAttribute('transform', `translate(${OX},${OY})`);
  tg.innerHTML = `<rect x="18" y="16" width="${Math.max(220, title.length * 34 + 40)}" height="78" fill="#f8f1e1" stroke="#7a6650"/><text x="34" y="58" style="font:36px 'Ma Shan Zheng','KaiTi','STKaiti',serif;fill:#4a3a2a">${esc(title)}</text><text x="36" y="82" style="font:17px 'KaiTi','STKaiti',serif;fill:#b8492f">${esc(sub)}</text>`;
  clone.appendChild(tg);
  const ppl = Object.values(S.people).filter(p => !hidden.has(p.id));
  const lg = document.createElementNS('http://www.w3.org/2000/svg', 'g');
  lg.setAttribute('transform', `translate(${OX},${OY})`);
  lg.innerHTML = ppl.map((p, i) => `<circle cx="${30}" cy="${h - 24 - i * 22}" r="7" fill="${esc(p.color)}"/><text x="44" y="${h - 19 - i * 22}" style="font:18px 'KaiTi','STKaiti',serif;fill:#4a3a2a">${esc(p.name)}</text>`).join('');
  clone.appendChild(lg);
  const xml = new XMLSerializer().serializeToString(clone);
  const img = new Image();
  const url = URL.createObjectURL(new Blob([xml], {type:'image/svg+xml;charset=utf-8'}));
  toast('正在生成图片…');
  img.onload = async () => {
    const sc = 2, c = document.createElement('canvas'); c.width = w * sc; c.height = h * sc;
    const ctx = c.getContext('2d'); ctx.scale(sc, sc); ctx.drawImage(img, 0, 0); URL.revokeObjectURL(url);
    c.toBlob(async blob => {
      const filename = (title || '旅行地图') + '.png';
      let dl = null;
      try{ if(window.claude && window.claude.use) dl = await window.claude.use('downloads'); }catch(e){}
      if(dl){ try{ await dl.save({filename, data: blob}); toast('图片已生成'); }catch(e){ toast('没有保存图片'); } return; }
      const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = filename; document.body.appendChild(a); a.click(); a.remove();
      toast('图片已下载');
    }, 'image/png');
  };
  img.onerror = () => toast('生成图片失败');
  img.src = url;
}
$('#btnExport').onclick = exportPNG;

/* ========== 数据备份 / 导入 ========== */
$('#btnMore').onclick = e => { e.stopPropagation(); renderMode(); $('#moremenu').hidden = !$('#moremenu').hidden; };
$('#btnBackup').onclick = async () => {
  const blob = new Blob([JSON.stringify({app:'shanhe-xingji', v:1, ...S}, null, 1)], {type:'application/json'});
  const filename = '山河行迹备份-' + new Date().toISOString().slice(0, 10) + '.json';
  let dl = null; try{ if(window.claude && window.claude.use) dl = await window.claude.use('downloads'); }catch(e){}
  if(dl){ try{ await dl.save({filename, data: blob}); }catch(e){ toast('没有保存'); } return; }
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = filename; document.body.appendChild(a); a.click(); a.remove();
};
$('#fileImport').addEventListener('change', async e => {
  const file = e.target.files[0]; if(!file) return;
  try{
    const d = JSON.parse(await file.text()); let n = 0;
    for(const kind of ['people','cspots','visits','trips']){
      for(const [id, o] of Object.entries(d[kind] || {})){
        if(!o || typeof o !== 'object') continue;
        if(S[kind][id]) continue;
        await Store.put(kind, {...o, id}); n++;
      }
    }
    toast(`导入了 ${n} 条，已有的保持不变`);
  }catch(err){ toast('这个文件读不了'); }
  e.target.value = '';
});

/* ========== SVG 样式（页面与导出共用） ========== */
const SVGCSS = `
.world{--k:1;--ks:1;--gs:1;--fs:1}
.cart{pointer-events:none}
.cbox{fill:#f8f1e1;fill-opacity:.92;stroke:#7a6650;stroke-width:1}
.cbox2{fill:none;stroke:#7a6650;stroke-opacity:.4;stroke-width:.6}
.ct{font:30px 'Ma Shan Zheng','KaiTi','STKaiti',serif;fill:#4a3a2a;letter-spacing:2px}
.cart .sub{font:11px 'KaiTi','STKaiti',serif;fill:#7a6650;letter-spacing:2px}
.cs{font:10.5px 'KaiTi','STKaiti',serif;fill:#b8492f}
.land{fill:#f4ead3}
.landwash{fill:#e9dcbc;opacity:.55;filter:url(#wash)}
.ripple{filter:url(#soft)}
.fills path{fill-opacity:.62;stroke-width:1.4px;stroke-opacity:.55;vector-effect:non-scaling-stroke;filter:url(#wash)}
.tints path{fill-opacity:.12;stroke:none}
.terrain{pointer-events:none}
.lake{fill:#9cc3cf;fill-opacity:.75;stroke:#5f93a6;stroke-width:.6px;vector-effect:non-scaling-stroke}
.river{fill:none;stroke:#6fa2b6;stroke-opacity:.85;stroke-linecap:round;stroke-linejoin:round;stroke-width:calc(var(--rw) * 1px / var(--ks))}
.water{filter:url(#rough)}
.borders path{fill:none;vector-effect:non-scaling-stroke;stroke-linejoin:round;stroke-linecap:round}
.b-pref{stroke:#8a7558;stroke-width:.55px;stroke-opacity:.7}
.b-prov{stroke:#6b5640;stroke-width:1.2px;stroke-dasharray:5 2 1 2}
.b-country{stroke:#3f3022;stroke-width:1.8px}
.hit path{fill:transparent;cursor:pointer}
.hit path.hov{fill:#b8492f;fill-opacity:.08;stroke:#b8492f;stroke-width:1.5px;vector-effect:non-scaling-stroke}
.sel-p{fill:none;stroke:#b8492f;stroke-width:2.2px;vector-effect:non-scaling-stroke}
.sel-c{fill:none;stroke:#7a6650;stroke-width:.8px;stroke-dasharray:3 2;vector-effect:non-scaling-stroke}
.lco{font:calc(14px * var(--fs) / var(--k)) 'KaiTi','STKaiti',serif;fill:#6b5640;text-anchor:middle;pointer-events:none;display:none}
.z5 .lco{display:block}
.labels text{pointer-events:none;text-anchor:middle;paint-order:stroke;stroke:#f4ead3;stroke-width:calc(3.5px * var(--fs) / var(--k));stroke-linejoin:round}
.lp{font:calc(23px * var(--fs) / var(--k)) 'Ma Shan Zheng','KaiTi','STKaiti',serif;fill:#5a4630;letter-spacing:.1em;opacity:.85}
.z5 .lp{display:none}
.lp.small{display:none;font-size:calc(17px * var(--fs) / var(--k))}
.z2 .lp.small{display:block}
.z5 .lp.small{display:none}
.lc{font:calc(14.5px * var(--fs) / var(--k)) 'KaiTi','STKaiti',serif;fill:#6b5640;display:none}
.z2 .lc{display:block}
.lc.lit{fill:#3f3022;font-weight:700}
.lw{font:calc(19px * var(--fs) / var(--k)) 'Ma Shan Zheng','KaiTi',serif;fill:#4f86a0;letter-spacing:.3em;stroke:none!important}
.lg{font:calc(16px * var(--fs) / var(--k)) 'Ma Shan Zheng','KaiTi',serif;fill:#9a8566;letter-spacing:.4em;stroke:none!important}
.z5 .lg{display:none}
.sp{cursor:pointer}
.sp .sc{transform:scale(calc(1 / var(--ks)))}
.sp .dot{fill:#fdf8ec;stroke:#4a3a2a;stroke-width:.8px}
.sp.a5 .dot{fill:#b8492f;stroke:#fdf8ec}
.sp .ls{display:none;font:calc(14px * var(--fs) / var(--k)) 'KaiTi','STKaiti',serif;fill:#3f3022;text-anchor:start;dominant-baseline:middle;transform:translate(calc(7px * var(--fs) / var(--k)),0);paint-order:stroke;stroke:#fbf3e0;stroke-width:calc(3px * var(--fs) / var(--k));pointer-events:none}
.z5 .sp.in .ls,.z9 .sp.visited .ls{display:block}
.sp:not(.visited):not(.in){display:none}
.sp.in:not(.visited):not(.a5):not(.a4){opacity:.75}
.sp.a4 .dot{fill:#f1d6c8;stroke:#9a5a40;stroke-width:.7px}
.rt{fill:none;stroke-width:2.2px;stroke-dasharray:7 4;stroke-linecap:round;vector-effect:non-scaling-stroke;opacity:.9}
.stop .stamp{r:calc(12px * var(--fs) / var(--k));fill:#fdf8ec;stroke-width:1.6px;vector-effect:non-scaling-stroke}
.stop .stampn{font:700 calc(13px * var(--fs) / var(--k)) 'KaiTi',serif;fill:#b8492f;text-anchor:middle;dominant-baseline:central}
.pulse{fill:none;stroke:#b8492f;stroke-width:2px;vector-effect:non-scaling-stroke;r:2px}
.moving .fills path,.moving .landwash,.moving .water,.moving .ripple{filter:none}
.moving .labels{display:none}
.hid{display:none!important}
`;
{ const st = document.createElement('style'); st.textContent = SVGCSS.replaceAll('.moving', '#map.moving').replaceAll('.z2', '#map.z2').replaceAll('.z5', '#map.z5').replaceAll('.z9', '#map.z9'); document.head.appendChild(st); }

/* ========== 启动 ========== */
Store.loadLocal();
renderMode();
render();
home(0);
addEventListener('resize', () => { layoutOver(); placeCart(); applyWorld(d3.zoomTransform(stage.node())); if($('#panel').hidden) home(0); });
Store.initShared();
addEventListener('hashchange', () => { const m = location.hash.match(/^#join-([a-z0-9]{8,40})$/); if(m && Store.ready) openSpaceMenu('join', m[1]); });
}
