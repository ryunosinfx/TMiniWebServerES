// v2.73 §114: Node.js 常駐ノード（nodeClient/ir_node_client.mjs）とブラウザ版の相互運用検査。
// 検証する契約:
//  ・サーバーモード許可（srvOn=false）の部屋ではノードの mode=server 参加が採決で拒否される
//  ・許可後はノードが認証され、J で参加者一覧に現れ、M で保持を周知する
//  ・ノードは他メンバーの M から未保持画像を自動 DL して bodies/ に常備する（サーバーモードの職責）
//  ・ノードは既存メンバーの採決側として O を返す（ブラウザ側 BEE の参加がノードの投票で通る）
//  ・作成者がいなくなっても、ブラウザはノードから本体を取得できる（幽霊ではなく実配送）
//  ・ノードを再起動しても保持は残る（ファイル保存）
import { spawn } from 'node:child_process';
import { readdir, stat, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
const BASE = process.env.BASE_URL ?? 'http://127.0.0.1:8080';
import { launchEngine } from './lib.mjs';
const ROOM = 'ND' + Date.now().toString(36).slice(-4).toUpperCase(),
	PW = 'nd114-pw',
	DATA = resolve('../.tmp/node114-' + Date.now().toString(36)),
	CLIENT = resolve('../nodeClient/ir_node_client.mjs');
const { name, browser } = await launchEngine();
const errors = [];
const checks = {};
const ck = (k, v, m) => {
	checks[k] = !!v;
	if (!checks[k]) console.log('CHECKFAIL ' + k + (m !== undefined ? ' :: ' + (typeof m === 'string' ? m : JSON.stringify(m)) : ''));
	return checks[k];
};
const EXPECT = 15; // 途中で落ちた実行を「失敗なし」と誤読しないため、検査数を必ず出す
process.on('exit', () => console.log('PARTIAL-FAILS:', Object.keys(checks).filter(k => !checks[k]).join(',') || 'none', '| CHECKS', Object.keys(checks).length + '/' + EXPECT));
const mk = async label => {
	const c = await browser.newContext({ locale: 'ja-JP', viewport: { width: 900, height: 700 } });
	const p = await c.newPage();
	p.__ctx = c;
	p.on('console', m => {
		const tx = m.text();
		if (/vote|deny|imgroom/.test(tx)) console.log(`[${label}] ${tx.slice(0, 160)}`);
	});
	p.on('pageerror', e => {
		errors.push(`[${label}] ${e}`);
		console.log(`PAGEERR [${label}] ${e}`);
	});
	return p;
};
const authed = () => {
	const c = window.__IRAPP.activeCtx();
	return !!c && c.session.state.authed === true;
};
const join = async (p, uid) => {
	await p.goto(BASE + '/img_room.html');
	await p.waitForSelector('button:has-text("参加")', { timeout: 20000 });
	await p.click('button:has-text("参加")');
	await p.fill('input[name="ir-nm"]', ROOM);
	await p.fill('input[name="ir-uid"]', uid);
	await p.fill('input[name="ir-pw"]', PW);
	await p.click('.ir-frm button:has-text("ログイン")');
	await p.waitForFunction(authed, null, { timeout: 60000 });
};
// ノードクライアントを起動して stdout を収集する（終了コードも拾う）
const nodes = [];
function runNode(mode) {
	const args = [CLIENT, '--base', BASE, '--room', ROOM, '--uid', 'SRV1', '--pw', PW, '--data', DATA, '--mode', mode],
		ch = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] }),
		rec = { mode, lines: [], code: null, ch };
	ch.stdout.on('data', d => String(d).split('\n').filter(x => x).forEach(x => rec.lines.push(x)));
	ch.stderr.on('data', d => String(d).split('\n').filter(x => x).forEach(x => rec.lines.push('ERR ' + x)));
	ch.on('exit', c => {
		rec.code = c;
	});
	nodes.push(rec);
	return rec;
}
const nodeHas = (rec, x) => (typeof x === 'function' ? x(rec.lines) : rec.lines.some(l => x.test(l)));
async function waitNode(rec, x, budget = 60000) {
	const t0 = Date.now();
	while (Date.now() - t0 < budget) {
		if (nodeHas(rec, x)) return Date.now() - t0;
		if (rec.code !== null) return -1;
		await new Promise(r => setTimeout(r, 400));
	}
	return -1;
}
const filesIn = async dir => {
	try {
		return (await readdir(dir)).filter(n => !n.includes('.tmp'));
	} catch {
		return [];
	}
};

const H = await mk('H');
await H.goto(BASE + '/img_room.html');
await H.waitForSelector('button:has-text("部屋作成")', { timeout: 20000 });
await H.click('button:has-text("部屋作成")');
await H.fill('input[name="ir-cn"]', ROOM);
await H.fill('input[name="ir-cuid"]', 'HOST');
await H.fill('input[name="ir-cpw"]', PW);
await H.click('.ir-frm button:has-text("部屋作成")');
await H.waitForFunction(authed, null, { timeout: 60000 });
await H.evaluate(() => {
	window.__genB = (w, h, i) => {
		const c = document.createElement('canvas');
		c.width = w;
		c.height = h;
		const g = c.getContext('2d');
		for (let y = 0; y < h; y += 4) for (let x = 0; x < w; x += 4) {
			const v = (i * 53 + x * 11 + y * 31) % 240;
			g.fillStyle = `rgb(${v},${(v * 2 + 7 * i) % 256},${(v * 3 + 40) % 256})`;
			g.fillRect(x, y, 4, 4);
		}
		return new Promise(r => c.toBlob(b => r(b), 'image/jpeg', 0.9));
	};
});
const upFile = async (p, name, blobB64) => {
	await p.setInputFiles('.ir-file', [{ name, mimeType: 'image/jpeg', buffer: Buffer.from(blobB64, 'base64') }]);
};
const b64s = [];
for (let i = 0; i < 2; i++) {
	b64s.push(await H.evaluate(async i => {
		const blob = await window.__genB(560, 420, i),
			u8 = new Uint8Array(await blob.arrayBuffer());
		let s = '';
		for (let k = 0; k < u8.length; k += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(k, k + 0x8000));
		return { b64: btoa(s), size: u8.length };
	}, i));
}
// 一度の setInputFiles でまとめて渡す（アップロード中はファイル入力が差し替わり、連続指定は取りこぼす）
await H.setInputFiles('.ir-file', b64s.map((x, i) => ({ name: `n${i}.jpg`, mimeType: 'image/jpeg', buffer: Buffer.from(x.b64, 'base64') })));
await H.waitForFunction(() => (window.__IRAPP.activeCtx()?.collection?.mset?.size ?? 0) >= 2, null, { timeout: 120000 });
const hs = await H.evaluate(() => [...window.__IRAPP.activeCtx().collection.mset]);
console.log('ROOM', ROOM, 'IMGS', hs.length, 'SIZES', b64s.map(x => x.size).join(','));

// ---- 1) srvOn=false の部屋ではサーバーモード参加が拒否される（§6.8/§6.2）----
const ndDeny = runNode('server');
const denyMs = await waitNode(ndDeny, /不 OK（salt\.srvOn）/);
ck('nd114SrvDeniedWhenOff', ndDeny.code === 2 && nodeHas(ndDeny, /採決で不 OK を受けた/), JSON.stringify({ denyMs, code: ndDeny.code, lines: ndDeny.lines.slice(-4) }));
await new Promise(r => setTimeout(r, 600));

// ---- 2) 部屋設定でサーバーモード許可を ON（作成者専権・§6.8）----
await H.click('button[aria-label="部屋設定"]');
await H.waitForSelector('input[name="ir-mode"]', { timeout: 20000 });
await H.locator('input[name="ir-mode"]').first().check(); // mkMode(true,'mode.sync') = srvOn=true
await H.waitForTimeout(1500);
const roomSrv = await H.evaluate(() => {
	const c = window.__IRAPP.activeCtx();
	return { srv: c.room.srvOn, ctxSrv: c.ctx && c.ctx.room && c.ctx.room.srvOn, any: JSON.stringify(Object.keys(c.room || {})).slice(0, 80) };
});
ck('nd114SrvOnToggled', roomSrv.srv === true, JSON.stringify(roomSrv));

// ---- 3) ノードが参加し、自動 DL し、M で周知する ----
const nd = runNode('server');
const authMs = await waitNode(nd, /認証 OK/, 90000);
ck('nd114NodeAuthed', authMs >= 0, JSON.stringify({ authMs, lines: nd.lines.slice(-4) }));
const dlMs = await waitNode(nd, /自動 DL 完了/, 120000);
ck('nd114AutoDl', dlMs >= 0, JSON.stringify({ dlMs, lines: nd.lines.slice(-6) }));
const bothMs = await waitNode(nd, ls => ls.filter(l => /自動 DL 完了/.test(l)).length >= 2, 60000);
const bodies = await filesIn(resolve(DATA, 'bodies'));
ck('nd114BodiesStored', bodies.length === 2, JSON.stringify({ bodies, bothMs }));
// ブラウザ側: ノードが参加者一覧に現れ、保持者として索引される
const hostView = await H.evaluate(hs => {
	const c = window.__IRAPP.activeCtx();
	return {
		ps: c.session.state.participants.map(x => x.uid + (x.md ? '/' + x.md : '')),
		ph: [...c.collection.peerHolds].map(([u, s]) => u + ':' + s.size),
		ho: c.collection.holdersOf(hs[0]).uids,
	};
}, hs);
// 作成者側は自 upload の画像を peers の保持者として数えない（peerHolds は他端末索引）。ここは
// 「一覧に server として載るか」までを見て、保持者索引は後段で非投稿者（BEE）の側から確認する
ck('nd114HostSeesNode', hostView.ps.some(x => x === 'SRV1/server'), JSON.stringify(hostView));

// ---- 4) 削除通知 X でノードの本体も消える（§9.9）----
// UI の削除経路はプロダクト側の責務として別の検査で見ており、ここは wire 契約のみを見る
// （作成者側が送るのと同じ {"ir":"X","h","by"} を session.sendFrame で流す）。
await H.evaluate(o => {
	const c = window.__IRAPP.activeCtx();
	return c.session.sendFrame(JSON.stringify({ ir: 'X', h: o.h, by: o.by }));
}, { h: hs[0], by: 'HOST' });
const xMs = await waitNode(nd, /X で削除/, 30000);
// 削除は非同期（rm）なので、件数が収束するまで待つ
let afterX = [];
const tx0 = Date.now();
while (Date.now() - tx0 < 15000) {
	afterX = await filesIn(resolve(DATA, 'bodies'));
	if (afterX.length === 1) break;
	await new Promise(r => setTimeout(r, 300));
}
// 削除そのものは X 受信ログで確認する。bodies/ の件数は、投稿者（HOST）が在席している限り
// 索引に再掲載されて自動 DL で戻る（部屋のミラーとして正しい挙動）のでここでは条件にしない
ck('nd114XPropagates', xMs >= 0, JSON.stringify({ xMs, lines: nd.lines.slice(-3) }));

// ---- 5) 3 人目 BEE の参加をノードが採決する（ノードが認証系の一員として機能する）----
const B = await mk('B');
await join(B, 'BEE');
const voteMs = await waitNode(nd, /採決 BEE mode=normal → OK/);
ck('nd114NodeVotesForBrowser', voteMs >= 0, JSON.stringify({ voteMs, lines: nd.lines.slice(-6) }));

// ---- 6) 作成者がいなくなってもブラウザはノードから本体を取れる ----
await H.close(); // 作成者が退室（B 中継で一覧は収束する・§112）
const goneMs = await (async () => {
	const t0 = Date.now();
	while (Date.now() - t0 < 30000) {
		const ps = await B.evaluate(() => window.__IRAPP.activeCtx().session.state.participants.map(x => x.uid));
		if (!ps.includes('HOST')) return Date.now() - t0;
		await B.waitForTimeout(250);
	}
	return -1;
})();
ck('nd114HostGoneFast', goneMs >= 0 && goneMs < 10000, JSON.stringify({ goneMs }));
// 削除直後、ノードが hs[0] に nf を返すことをノード側ログで確認する。
// （要求そのものは、投稿した HOST がまだ在席しているので総当りで成功しうる＝部屋全体としては正しい）
// X で削った hs[0] を、ノードが投稿者の索引から取り返す（自動 DL の復旧）ことを確認する
const reDlMs = await waitNode(nd, ls => ls.some(l => /自動 DL 完了/.test(l) && l.includes(hs[0])), 90000);
ck('nd114ReMirrorAfterX', reDlMs >= 0, JSON.stringify({ reDlMs, lines: nd.lines.slice(-4) }));
const seeBee = await B.evaluate(() => {
	const c = window.__IRAPP.activeCtx();
	return { ph: [...c.collection.peerHolds].map(([u, s]) => u + ':' + s.size), ho: c.collection.holdersOf(window.__h1).uids };
});
// ノードの M が BEE に届いてから取得する（索引の伝達は 1〜4 秒のジッタを含む）
let seeBee2 = null;
const tb0 = Date.now();
while (Date.now() - tb0 < 30000) {
	seeBee2 = await B.evaluate(h => {
		const c = window.__IRAPP.activeCtx();
		return { ph: [...c.collection.peerHolds].map(([u, s]) => u + ':' + s.size), ho: c.collection.holdersOf(h).uids };
	}, hs[1]);
	if (seeBee2.ho.includes('SRV1')) break;
	await B.waitForTimeout(1000);
}
const got = await B.evaluate(async h => {
	const c = window.__IRAPP.activeCtx(),
		t = Date.now();
	const ab = await c.transfer.fetch({ h10: h, holders: c.collection.holdersOf(h).uids, prio: 9 });
	return { ms: Date.now() - t, size: ab.byteLength, holders: c.collection.holdersOf(h).uids };
}, hs[1]);
const want = b64s[1].size;
ck('nd114FetchFromNode', got.size === want && got.holders.includes('SRV1') && got.ms < 15000, JSON.stringify({ got, want, seeBee }));

// ---- 7) ノードを再起動しても保持は残り、ブラウザ側はノードだけで部屋が生き続ける ----
// ブラウザを全終了させてからノードを単独起動する（サーバーモード常駐の本来の使い形）。
// 以降の参加（CE）の認証採決をノードが行い、本体配送もノードだけが担うことを確認する。
nd.ch.kill('SIGTERM');
await new Promise(r => setTimeout(r, 1200));
await B.close();
const disk0 = (await filesIn(resolve(DATA, 'bodies'))).length;
await H.close().catch(() => {});
const nd2 = runNode('server');
// X でノードは 1 件まで減ったが、投稿者（HOST）が在席している間に索引へ再掲載された分を
// 自動 DL で取り返している（=部屋のミラーとして正しい）。だから再起動後は 2 件で周知する。
// 件数は「X で減った分を取り返したか」で揺れるので、起動前にディスク実測して突き合わせる
const reMs = await waitNode(nd2, new RegExp('M 周知 ' + disk0 + ' 件'), 90000);
ck('nd114RestartHolds', reMs >= 0 && nodeHas(nd2, new RegExp('保持 ' + disk0 + ' 件')), JSON.stringify({ reMs, disk0, head: nd2.lines.slice(0, 4), tail: nd2.lines.slice(-4) }));
const E = await mk('E');
await join(E, 'CEE');
const voteMs2 = await waitNode(nd2, /採決 CEE mode=normal → OK/, 60000);
ck('nd114NodeVotesAlone', voteMs2 >= 0, JSON.stringify({ voteMs2, lines: nd2.lines.slice(-5) }));
// 折返し J は相手が認証中の瞬間に着ると捨てられる（§6.5）。収束を待って読む（v2.71 §112 の生存通知でも再導入される）
let seeE = null;
const te0 = Date.now();
while (Date.now() - te0 < 45000) {
	seeE = await E.evaluate(() => {
		const c = window.__IRAPP.activeCtx();
		return { ps: c.session.state.participants.map(x => x.uid + (x.md ? '/' + x.md : '')), ph: [...c.collection.peerHolds].map(([u, s]) => u + ':' + s.size) };
	});
	if (seeE.ps.some(x => x.startsWith('SRV1')) && seeE.ph.some(x => x.startsWith('SRV1:'))) break;
	await E.waitForTimeout(1000);
}
const got2 = await E.evaluate(async h => {
	const c = window.__IRAPP.activeCtx(),
		t = Date.now();
	const ab = await c.transfer.fetch({ h10: h, holders: c.collection.holdersOf(h).uids, prio: 9 });
	return { ms: Date.now() - t, size: ab.byteLength, holders: c.collection.holdersOf(h).uids };
}, hs[1]);
ck('nd114NodeOnlyRoom', seeE.ps.some(x => x === 'SRV1/server') && seeE.ph.some(x => x.startsWith('SRV1:')) && got2.size === b64s[1].size && got2.holders.includes('SRV1'), JSON.stringify({ seeE, got2 }));
console.log('TIMINGS', JSON.stringify({ denyMs, authMs, dlMs, bothMs, xMs, voteMs, goneMs, fromNodeMs: got.ms, reMs, voteMs2, nodeOnlyMs: got2.ms }));
ck('nd114NoPageErrors', errors.length === 0, errors.slice(0, 3).join(' | '));
for (const r of nodes) {
	try {
		r.ch.kill('SIGTERM');
	} catch (e) {}
}
await rm(DATA, { recursive: true, force: true });
console.log(name.toUpperCase() + ' NODE114 ' + (Object.values(checks).every(Boolean) ? 'OK' : 'FAIL'));
await browser.close();
