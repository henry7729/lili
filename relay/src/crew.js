// 多人房：最多四個人，用的是同一種 Room（名字前面加 c），所以不用新的資料表。
//   連 /crew        開房，收到 room:房號、seat:0
//   連 /crew/房號   加入，收到 seat:幾號、here:有誰；其他人收到 in:幾號
//   位元組：第一格是要給誰（255 是大家），轉出去的時候換成是誰說的
//   文字：lock、open 開打以後不讓人中途加入；kick:幾號 請人離開（座位最前面的人才可以，或那個人太久沒聲音）
// 有人走了，其他人收到 out:幾號，房間繼續；最後一個人走才關。
export const SEATS = 4;
const ALL = 255, QUIET = 6000;

const list = (room) => room.ctx.getWebSockets().filter((w) => w.readyState === WebSocket.OPEN);
export const seat = (room, w) => Number(room.ctx.getTags(w)[0].slice(1));
const near = (room) => list(room).map((w) => seat(room, w)).sort();
function tell(room, text, but = -1) { for (const w of list(room)) if (seat(room, w) !== but) try { w.send(text); } catch (e) { /* 剛走 */ } }

export function enter(room, id, refuse) {
  const here = near(room), info = here.length ? list(room)[0].deserializeAttachment() : null;
  if (!id && !here.length) return refuse('none');
  if (!id && info.lock) return refuse('play');
  if (here.length >= SEATS) return refuse('full');
  let n = 0; while (here.includes(n)) n++;
  const [client, server] = Object.values(new WebSocketPair());
  room.ctx.acceptWebSocket(server, ['c' + n]);
  server.serializeAttachment(info || { from: Date.now(), lock: false });
  if (id) server.send('room:' + id);
  server.send('seat:' + n);
  server.send('here:' + here.join());
  tell(room, 'in:' + n, n);
  return new Response(null, { status: 101, webSocket: client });
}

export function words(room, ws, text, drop) {
  const me = seat(room, ws), first = near(room)[0] === me, now = Date.now();
  if ((text === 'lock' || text === 'open') && first) for (const w of list(room)) w.serializeAttachment({ ...w.deserializeAttachment(), lock: text === 'lock' });
  const m = text.match(/^kick:([0-3])$/);
  if (!m || Number(m[1]) === me) return;
  const who = list(room).find((w) => seat(room, w) === Number(m[1]));
  if (who && (first || now - (room.pace.get(who)?.at ?? now) > QUIET)) drop(who);
}

export function pass(room, ws, data) {
  const b = new Uint8Array(data), to = b[0], me = seat(room, ws);
  if (b.length < 2) return;
  b[0] = me;
  for (const w of list(room)) { const s = seat(room, w); if (s !== me && (to === ALL || to === s)) try { w.send(b); } catch (e) { /* 剛走 */ } }
}

export function left(room, n) { tell(room, 'out:' + n, n); return near(room).filter((s) => s !== n).length; }
