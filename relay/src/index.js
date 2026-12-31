// 《栗栗與熄燈森林》的中轉站：兩支手機都連過來，這裡把一邊說的話原封不動傳給另一邊。
// 不看內容、不存任何東西，也沒有帳號。一個房間最多兩個人，沒人用就自己關掉。
//
// /new        開房間，會收到文字 room:12345678
// /join/房號  加入
// 文字是中轉站說的話（room、in、out、bye），位元組是遊戲的資料，直接轉給對方。
import { DurableObject } from 'cloudflare:workers';

const WAIT = 10 * 60 * 1000;        // 開了房間沒人來，等多久就關
const LIFE = 3 * 60 * 60 * 1000;    // 一個房間最久開多久
const BIG = 16 * 1024;              // 一句話最大多大
const FAST = 90;                    // 一秒最多幾句
const BYE = { none: 4004, full: 4009, over: 4001, late: 4008, big: 4013, fast: 4029, busy: 4290, bad: 4000 };

// 先說原因再關門。只靠關門的代號，有的手機要等很久才收得到
function end(ws, why) {
  try {
    ws.send('bye:' + why);
    ws.close(BYE[why], why);
  } catch (e) { /* 已經關了 */ }
}

// 連進來才告訴他為什麼不行：瀏覽器看不到連線失敗的原因
function refuse(why) {
  const [client, server] = Object.values(new WebSocketPair());
  server.accept();
  end(server, why);
  return new Response(null, { status: 101, webSocket: client });
}

const code = () => {                // 八個數字，用密碼等級的亂數，猜不到
  const n = new Uint32Array(1);
  do crypto.getRandomValues(n); while (n[0] >= 4200000000);
  return String(10000000 + (n[0] % 90000000));
};

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response(path === '/' ? '栗栗的中轉站開著，沒有問題。' : '這裡沒有東西。', { status: path === '/' ? 200 : 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    }
    try {
      if (path === '/new') {
        for (let i = 0; i < 4; i++) {
          const id = code();
          const r = await env.ROOM.get(env.ROOM.idFromName(id)).fetch(new Request('https://room/host/' + id, request));
          if (r.status === 101) return r;       // 409 代表剛好有人用這個房號，換一個
        }
        return refuse('busy');
      }
      const m = path.match(/^\/join\/(\d{8})$/);
      if (!m) return refuse('bad');
      return await env.ROOM.get(env.ROOM.idFromName(m[1])).fetch(new Request('https://room/guest', request));
    } catch (e) {
      return refuse('busy');                    // 今天的免費額度用完也會到這裡
    }
  },
};

export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.pace = new Map();
  }

  who(tag) {
    return this.ctx.getWebSockets(tag).find((w) => w.readyState === WebSocket.OPEN);
  }

  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path.startsWith('/host/')) {
      if (this.who('host')) return new Response(null, { status: 409 });
      const [client, server] = Object.values(new WebSocketPair());
      this.ctx.acceptWebSocket(server, ['host']);
      server.serializeAttachment({ from: Date.now() });
      server.send('room:' + path.slice(6));
      await this.ctx.storage.setAlarm(Date.now() + WAIT);
      return new Response(null, { status: 101, webSocket: client });
    }
    const host = this.who('host');
    if (!host) return refuse('none');
    if (this.who('guest')) return refuse('full');
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server, ['guest']);
    server.send('in');
    host.send('in');
    await this.ctx.storage.setAlarm(host.deserializeAttachment().from + LIFE);
    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(ws, data) {
    const mine = this.ctx.getTags(ws)[0];
    if (typeof data === 'string') {
      if (data === 'kick' && mine === 'host') this.drop('guest', 'over');
      return;
    }
    if (data.byteLength > BIG) return this.shut(ws, 'big');
    const now = Date.now(), p = this.pace.get(ws) || { t: now, n: 0 };
    if (now - p.t >= 1000) { p.t = now; p.n = 0; }
    p.n++;
    this.pace.set(ws, p);
    if (p.n > FAST) return this.shut(ws, 'fast');
    const other = this.who(mine === 'host' ? 'guest' : 'host');
    if (other) other.send(data);
  }

  async webSocketClose(ws) {
    await this.left(ws);
  }

  async webSocketError(ws) {
    await this.left(ws);
  }

  async left(ws) {
    this.pace.delete(ws);
    if (this.ctx.getTags(ws)[0] === 'host') {   // 房主走了，房間就沒了
      this.drop('guest', 'over');
      await this.ctx.storage.deleteAlarm();
      return;
    }
    const host = this.who('host');
    if (host && !this.who('guest')) {
      host.send('out');
      await this.ctx.storage.setAlarm(Date.now() + WAIT);
    }
  }

  async shut(ws, why) {
    end(ws, why);
    await this.left(ws);
  }

  drop(tag, why) {
    for (const w of this.ctx.getWebSockets(tag)) end(w, why);
  }

  async alarm() {                               // 太久沒人來，或開太久了
    this.drop('guest', 'late');
    this.drop('host', 'late');
  }
}
