// 好友簿。只記：玩家編號、遊戲名字、等級、職業、造型的代號（頭像用，不是圖片）、最後上線、誰跟誰是好友、密鑰的雜湊。
// 沒有本名、信箱、電話，也不存 IP 和遊戲存檔。一間小店一本簿子就夠，所以只有一個。
import { DurableObject } from 'cloudflare:workers';

const MIN = 60 * 1000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const ON = 5.5 * MIN;               // 多久沒報到就算離線（遊戲最慢 4 分鐘報到一次）
const MOST = 50, WAITING = 30;      // 好友最多幾個、等回覆的邀請最多幾個
const CALL = 5 * MIN;               // 「來我房間」留多久
const LIMIT = { ask: [30, DAY], miss: [10, HOUR], call: [20, HOUR], beat: [60, 5 * MIN], look: [40, HOUR], looks: [200, HOUR], any: [120, 5 * MIN], fresh: [60, HOUR] };
const hex = (b) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
const isKey = (k) => typeof k === 'string' && /^[0-9a-f]{64}$/.test(k);
const isId = (n) => Number.isInteger(n) && n >= 1000 && n <= 9999999;
const isLook = (s) => typeof s === 'string' && /^[a-z0-9_]{0,16},[a-z0-9_]{0,18},[a-z0-9_]{0,16}$/.test(s);      // 衣服,帽子,披風 的代號
const CARD = (r) => ({ id: r.id, name: r.name, lv: r.lv, job: r.job, look: r.look });      // 還不是好友，看得到的就這些
// 名字：拿掉看不見的字、換行、左右亂翻的字，最多 8 個字
export const clean = (s) => [...String(s ?? '').normalize('NFC').replace(/[\p{C}\p{Z}<>&"'`\\]/gu, '')].slice(0, 8).join('');

export class Book extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS who (id INTEGER PRIMARY KEY, key TEXT NOT NULL UNIQUE, name TEXT NOT NULL DEFAULT '', lv INTEGER NOT NULL DEFAULT 0, job TEXT NOT NULL DEFAULT '', look TEXT NOT NULL DEFAULT '', seen INTEGER NOT NULL DEFAULT 0, show INTEGER NOT NULL DEFAULT 1);
      CREATE TABLE IF NOT EXISTS tie (a INTEGER NOT NULL, b INTEGER NOT NULL, ok INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (a, b)) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS tie_b ON tie (b);`);
    if (!this.all('PRAGMA table_info(who)').some((c) => c.name === 'find')) this.sql.exec('ALTER TABLE who ADD COLUMN find INTEGER NOT NULL DEFAULT 1');      // 12.3 加的：別人查編號看不看得到
    this.count = new Map();         // 數次數用，只在記憶體，睡著就忘了
    this.calls = new Map();         // 誰叫誰進房間，也只在記憶體
  }

  one(q, ...v) { return this.sql.exec(q, ...v).toArray()[0]; }
  all(q, ...v) { return this.sql.exec(q, ...v).toArray(); }

  over(kind, who) {                 // 太多次了嗎
    const [most, span] = LIMIT[kind], k = kind + ':' + who, now = Date.now();
    if (this.count.size > 5000) for (const [q, c] of this.count) if (now > c.end) this.count.delete(q);
    let c = this.count.get(k);
    if (!c || now > c.end) this.count.set(k, c = { n: 0, end: now + span });
    return ++c.n > most;
  }

  friends(id) { return this.one('SELECT count(*) n FROM tie WHERE ok = 1 AND (a = ? OR b = ?)', id, id).n; }
  tie(x, y) { return this.one('SELECT a, b, ok FROM tie WHERE (a = ? AND b = ?) OR (a = ? AND b = ?)', x, y, y, x); }
  cut(x, y) { this.sql.exec('DELETE FROM tie WHERE (a = ? AND b = ?) OR (a = ? AND b = ?)', x, y, y, x); }

  // 有人問的時候，把他看得到的給他。沒接受以前只看得到名片，看不到在不在線上
  page(id) {
    const now = Date.now(), list = [], asks = [], sent = [];
    for (const r of this.all('SELECT t.a, t.b, t.ok, w.id, w.name, w.lv, w.job, w.look, w.seen, w.show, w.find FROM tie t JOIN who w ON w.id = CASE WHEN t.a = ?1 THEN t.b ELSE t.a END WHERE t.a = ?1 OR t.b = ?1', id)) {
      if (!r.ok) { if (r.b === id) asks.push(CARD(r)); else sent.push(r.find ? CARD(r) : { id: r.id }); continue; }
      const f = { id: r.id, name: r.name, lv: r.lv, job: r.job, look: r.look, hide: !r.show };
      if (r.show) { f.on = now - r.seen < ON; if (!f.on && r.seen) f.ago = Math.floor((now - r.seen) / MIN); }
      const c = this.calls.get(r.id + '>' + id);
      if (c && now < c.end) f.room = c.code;
      list.push(f);
    }
    return { ok: true, id, list, asks, sent };
  }

  async fetch(request) {
    let q; try { q = JSON.parse(await request.text()); } catch (e) { return this.say({ err: 'bad' }); }
    if (!q || typeof q !== 'object' || !isKey(q.key)) return this.say({ err: 'bad' });
    const from = request.headers.get('x-from') || '', key = hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(q.key)));
    if (q.op === 'new') {
      const had = this.one('SELECT id FROM who WHERE key = ?', key);
      if (had) return this.say({ ok: true, id: had.id });
      if (this.over('fresh', from)) return this.say({ err: 'slow' });
      for (let i = 0; i < 20; i++) {
        const id = 1000 + crypto.getRandomValues(new Uint32Array(1))[0] % 9999000;
        if (this.one('SELECT id FROM who WHERE id = ?', id)) continue;
        this.sql.exec('INSERT INTO who (id, key) VALUES (?, ?)', id, key);
        return this.say({ ok: true, id });
      }
      return this.say({ err: 'busy' });
    }
    const me = isId(q.id) && this.one('SELECT * FROM who WHERE id = ?', q.id);
    if (!me || me.key !== key) return this.say({ err: this.over('miss', from) ? 'slow' : 'who' });
    if (this.over('any', me.id)) return this.say({ err: 'slow' });
    const to = q.to;
    if (['look', 'ask', 'yes', 'no', 'del', 'call'].includes(q.op) && (!isId(to) || to === me.id)) return this.say({ err: to === me.id ? 'self' : 'none' });
    switch (q.op) {
      case 'beat': {                // 報到：更新自己的名片，順便拿好友清單
        const lv = Number.isInteger(q.lv) ? Math.min(120, Math.max(1, q.lv)) : 1, job = /^[a-z]{0,12}$/.test(q.job ?? '') ? q.job ?? '' : '', name = clean(q.name), look = isLook(q.look) ? q.look : '', show = q.show === false ? 0 : 1, find = q.find === false ? 0 : 1, now = Date.now();
        if (me.name !== name || me.lv !== lv || me.job !== job || me.look !== look || me.show !== show || me.find !== find || now - me.seen > 2 * MIN) this.sql.exec('UPDATE who SET name = ?, lv = ?, job = ?, look = ?, show = ?, find = ?, seen = ? WHERE id = ?', name, lv, job, look, show, find, now, me.id);
        break;
      }
      case 'off': this.sql.exec('UPDATE who SET seen = ? WHERE id = ?', Date.now() - ON, me.id); return this.say({ ok: true });
      case 'look': {                // 打編號先看看是誰。同一個人、同一個網路查太多次都要等，不能一個一個試
        if (this.over('look', me.id) || this.over('looks', from)) return this.say({ err: 'slow' });
        const w = this.one('SELECT * FROM who WHERE id = ?', to), t = this.tie(me.id, to);
        if (t && t.ok) return this.say({ err: 'had' });
        if (!w || !w.seen || !w.find && !t) return this.say({ err: this.over('miss', me.id) ? 'slow' : 'none' });
        return this.say({ ok: true, card: { ...CARD(w), tie: !t ? '' : t.a === me.id ? 'sent' : 'asks' } });
      }
      case 'ask': {
        if (this.over('ask', me.id)) return this.say({ err: 'slow' });
        if (!this.one('SELECT id FROM who WHERE id = ? AND (find = 1 OR EXISTS (SELECT 1 FROM tie WHERE a = ? AND b = ?))', to, to, me.id)) return this.say({ err: this.over('miss', me.id) ? 'slow' : 'none' });
        const t = this.tie(me.id, to);
        if (t && t.ok) return this.say({ err: 'had' });
        if (this.friends(me.id) >= MOST) return this.say({ err: 'full' });
        if (t) { if (t.b === me.id) this.sql.exec('UPDATE tie SET ok = 1 WHERE a = ? AND b = ?', t.a, t.b); break; }      // 他也邀請了我：直接成為好友
        if (this.one('SELECT count(*) n FROM tie WHERE ok = 0 AND b = ?', to).n >= WAITING || this.one('SELECT count(*) n FROM tie WHERE ok = 0 AND a = ?', me.id).n >= WAITING) return this.say({ err: 'full' });
        this.sql.exec('INSERT INTO tie (a, b) VALUES (?, ?)', me.id, to);
        break;
      }
      case 'yes':
        if (this.friends(me.id) >= MOST || this.friends(to) >= MOST) return this.say({ err: 'full' });
        this.sql.exec('UPDATE tie SET ok = 1 WHERE a = ? AND b = ?', to, me.id);      // 只有被邀請的人能接受
        break;
      case 'no': case 'del': this.cut(me.id, to); this.calls.delete(me.id + '>' + to); break;
      case 'call': {                // 我開好房間了，叫他來
        const t = this.tie(me.id, to);
        if (!t || !t.ok || !/^\d{8}$/.test(q.code ?? '')) return this.say({ err: 'none' });
        if (this.over('call', me.id)) return this.say({ err: 'slow' });
        if (this.calls.size > 500) this.calls.clear();
        this.calls.set(me.id + '>' + to, { code: q.code, end: Date.now() + CALL });
        return this.say({ ok: true });
      }
      case 'gone':                  // 全部刪掉，不留
        this.sql.exec('DELETE FROM tie WHERE a = ? OR b = ?', me.id, me.id);
        this.sql.exec('DELETE FROM who WHERE id = ?', me.id);
        return this.say({ ok: true, gone: true });
      default: return this.say({ err: 'bad' });
    }
    return this.say(this.page(me.id));
  }

  say(o) { return Response.json(o); }
}
