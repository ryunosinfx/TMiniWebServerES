import { TMiniWebServerES, MessageType, TMWS } from './TMiniWebServerES.js';
import { HttpStatusCode, Y } from './TMiniWebServerUtil.js';
import { D } from './Utils.js';
TMWS.route('/simple', 'GET', async client => {
	const data = 'Hello,world';

	// ステータスコードは明示的に設定が可能で、省略時にはOK(200)が設定されている.
	//レスポンスヘッダに追加の情報を与えることが可能.
	await client.writeResponse(data, HttpStatusCode.OK, { myheader: 'sample_value' });
});
TMWS.route('/sample/<id>/<kind>', async (client, args) => {
	// URL のパスに指定されたパラメータをキーワードで取得.
	const html = `<html lang='ja'>
   <body><p>パラメータ情報: <br/>
   id: ${args['id']}<br/>
   kind: ${args['kind']}</p></body>
   </html>`;
	await client.writeResponse(html);
});
TMWS.withWS('/ws/test', async (websocket, u8a) => {
	try {
		const [d, mt] = await websocket.receive(u8a);
		D(Y.u2s(u8a));
		D(`[SAMPLE SERVER@/ws/test received: ${d}/${mt}`);
		if (d === 'cmd_close') await websocket.close();
		else await websocket.send('Hello,world!! ' + d, MessageType.TEXT);
	} catch (e) {
		console.error(e);
	}
});

const Chat = {
	cmds: { CHAT: 'C', ENTER: 'E', LEAVE: 'L', HB: 'HB' }, // v2.67 §108: HB はアプリ側 heartbeat（下表参照）
	duration: 30 * 60 * 60 * 1000,
	rooms: {},
	bl1: [],
	bl2: [],
	bl3: [],
	dl: [],
	csl: [],
	leaveRoom: async (roomId, userId, socket) => {
		const uL = Chat.getRoomUserList(roomId),
			now = Date.now(),
			gone = [];
		// socket 実体一致で削除: 旧接続の close イベント遅延到達が、同一 userId で再 ENTER 済み
		// の新セッション条目を退室させる取り違えを防止（cmd L / onClose とも自接続の条目のみ削除）。
		// ついでに期限切れ条目も sweep する。
		for (let i = uL.length - 1; i >= 0; i--) if (uL[i].socket === socket || uL[i].expire <= now) gone.push(uL[i]) && uL.splice(i, 1);
		// v2.71 §112: クローズ（タブクローズ含む）・ゾンビ切断で消えた端末の退出を、アプリ層の
		// 退出告知 B として部屋全体へ中継する。ImageRoom は参加者表の除去を B 受信でのみ行うため、
		// これが無いと他クライアントに幽霊が残り、幽霊を保持者扱いにした取得が詰まる。
		for (const g of gone) {
			if (g.socket !== socket) try {
				await g.socket.close();
			} catch (e) { /* 既に閉じた接続 */ }
			// v2.71 §112: 同じ userId の条目が他にも残っている（再接続で再 ENTER 済み）なら、
			// 旧接続の close で退出告知をしてはいけない。生きている参加者を他クライアントの
			// 一覧から誤って消すことになる（旧接続の close 遅延到達が主な経路）。
			if (uL.some(x => x.userId === g.userId)) continue;
			const others = uL.filter(x => x.userId !== g.userId);
			if (others.length) await Chat.sendForRoom(others, JSON.stringify({ ir: 'B', uid: g.userId }), g.userId);
		}
		D(`leaveRoom roomId:${roomId} /userId:${userId}`);
		// closingSocketsList は未定義のまま push され、切断時にプロセス全体を crash させていたため即時 close に変更。
		// （TMiniWebSocket.close() は内部で例外を握り、既に closed なら no-op のため安全）
		await socket.close();
	},
	enterRoom: async (roomId, userId, socket) => {
		const uL = Chat.getRoomUserList(roomId),
			now = await Chat.filterUserList(uL);
		uL.push({ userId, expire: now + Chat.duration, socket });
		Chat.sendForRoom(uL, userId + 'さんが入室しました。', userId);
		// v2.71 §112: 従来はここで onClose を no-op に上書きし、close→leaveRoom の連鎖を
		// 殺していた（次のフレーム受信まで幽霊が残り、B 中継も走らない）。onClose は
		// ルート登録時（Chat.onClose）をそのまま使う。
	},
	chat: (roomId, userId, msg) => {
		const uL = Chat.getRoomUserList(roomId);
		// §117: 毎フレーム 15 KB の msg をダンプせず、長さと宛先数だけ残す（D は既定 OFF）
		D('chat room:', roomId, 'user:', userId, 'msgLen:', (msg || '').length, 'peers:', uL.length);
		if (!Chat.isInTheRoom(roomId, userId)) return;
		Chat.filterUserList(uL);
		Chat.sendForRoom(uL, msg, userId);
	},
	getRoomUserList: roomId => {
		const uL = Chat.rooms[roomId] || [];
		if (uL.length < 1) Chat.rooms[roomId] = uL;
		return uL;
	},
	cb: () => true,
	isSame: (a, b) => a === b,
	isNotSame: (a, b) => a !== b,
	filterUserList: async (userList, param, cb = Chat.cb) => {
		const bl = Chat.bl1,
			bl2 = Chat.bl2,
			bl3 = Chat.bl3,
			now = Date.now();
		bl.splice(0, bl.length);
		bl2.splice(0, bl2.length);
		bl3.splice(0, bl3.length);
		for (const u of userList)
			if (u.expire > now && (cb === Chat.cb || cb(u.userId, param))) bl.push(u);
			else bl2.push(u) && bl3.push(u);
		userList.splice(0, userList.length);
		for (const u of bl) {
			userList.push(u);
			bl3.push(u);
		}
		for (const u of bl2) await Chat.sendForRoom(bl3, `${u.userId}さんが退室しました。`, u.userId);
		return now;
	},
	sendForRoom: async (usersList, msg, userId) => {
		const d = JSON.stringify({ userId, msg, t: Date.now() }),
			p = [];
		for (const u of usersList) p.push(u.socket.send(d));
		await Promise.all(p);
	},
	isInTheRoom: (roomId, userId) => {
		const ul = Chat.rooms[roomId] ? Chat.rooms[roomId] : [];
		for (const u of ul) if (u.userId === userId) return true;
		return false;
	},
	onClose: websocket => {
		const ps = websocket.props;
		Chat.leaveRoom(ps.roomId, ps.userId, websocket);
	},
};
/**
 * Chat
 *
 */
TMWS.withWS('/ws/chat/<roomId>', async (ws, u8a, routeArgs) => {
	try {
		let isFirst = false;
		if (ws.onClose !== Chat.onClose) {
			ws.onClose = Chat.onClose;
			isFirst = true;
		}
		D('withWS routeArgs:', routeArgs);
		const ps = ws.props,
			LH = '[SAMPLE SERVER@/ws/chat] ',
			rId = routeArgs ? routeArgs.roomId : null,
			[d, mt] = await ws.receive(u8a);
		ps.roomId = rId;
		// §117: ペイロード本体ではなく長さだけ出す（1 フレーム 15 KB を毎フレーム書かない）
		D(`${LH}received: len=${d ? d.length : 0}/${mt}`);
		if (!rId) return await ws.send({ msg: LH + 'ROOM NOT FOUND!!!' });
		if (!d && !isFirst) return await ws.send({ msg: LH + 'DATA NOT FOUND!!!' });
		try {
			const o = JSON.parse(d);
			if (!o.cmd || !o.userId) return (await ws.send({ msg: LH + 'CMD NOT FOUND!!!' })) && ws.close();
			const uId = o.userId;
			ps.userId = uId;
			// v2.67 §108: HB は「まだこの接続でやり取りできるか」の確認。中継せず自接続へ 1 行だけ返す
			// （ImageRoom 側は応答受信で生存確認し、半断線の Wi-Fi でも数秒で再接続に切り替えられる）
			return o.cmd === Chat.cmds.CHAT
				? Chat.chat(rId, uId, o.msg)
				: o.cmd === Chat.cmds.ENTER
					? await Chat.enterRoom(rId, uId, ws)
					: o.cmd === Chat.cmds.LEAVE
						? await Chat.leaveRoom(rId, uId, ws)
						: o.cmd === Chat.cmds.HB
							? await ws.send({ cmd: Chat.cmds.HB, roomId: rId, at: o.at || 0 })
							: null;
		} catch (e) {
			D(e);
		}
	} catch (e) {
		console.error(e);
	}
});
export const startSampleServer = p => new TMiniWebServerES(8080, '0.0.0.0', p ? p : '../wwwroot').start();

if (process && Array.isArray(process.argv) && process.argv.length > 2 && process.argv[2] === 'start')
	startSampleServer();
