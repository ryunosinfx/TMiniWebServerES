// v2.74 §115: 常駐ノードの JSON 設定ファイル・部屋新規作成・QR/招待メモ出力の検査。
// ノードは子プロセスで起動し、ブラウザはノードが作った QR/URL とパスワードで参加する。
// 見るもの: 設定ファイル解決、作成時の材料（created.json / invite.txt / qr.svg + 復号検証 OK）、
// 招待 URL からの参加（ハッシュ → ログイン画面の部屋名）、ノードの採決で認証が通る、
// ノードの C がブラウザに反映される（srvOn）、自動 DL、ノードの C が保持索引として効く、
// 再起動時に同じ部屋を再利用して保持を引き継ぐ。
import { spawn } from 'node:child_process';
import { readFile, writeFile, mkdir, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
const BASE = process.env.BASE_URL ?? 'http://127.0.0.1:8080';
import { launchEngine } from './lib.mjs';
const TS = Date.now().toString(36),
	DATA = resolve('../.tmp/conf115-' + TS),
	CONF = resolve('../.tmp/conf115-' + TS + '.json'),
	CLIENT = resolve('../nodeClient/ir_node_client.mjs');
const { name, browser } = await launchEngine();
const errors = [];
const checks = {};
const EXPECT = 16; // 下の ck 総数
const ck = (k, v, m) => {
	checks[k] = !!v;
	if (!checks[k]) console.log('CHECKFAIL ' + k + (m !== undefined ? ' :: ' + (typeof m === 'string' ? m : JSON.stringify(m)) : ''));
	return checks[k];
};
process.on('exit', () => console.log('PARTIAL-FAILS:', Object.keys(checks).filter(k => !checks[k]).join(',') || 'none', '| CHECKS', Object.keys(checks).length + '/' + EXPECT));
const mk = async label => {
	const c = await browser.newContext({ locale: 'ja-JP', viewport: { width: 900, height: 700 } });
	const p = await c.newPage();
	p.__ctx = c;
	p.on('console', m => {
		const tx = m.text();
		if (/vote|deny|imgroom/.test(tx)) console.log(`[${label}] ${tx.slice(0, 150)}`);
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
const nodes = [];
function runNode(extra = []) {
	const ch = spawn(process.execPath, [CLIENT, '--config', CONF, '--no-qr-ascii', ...extra], { stdio: ['ignore', 'pipe', 'pipe'] }),
		rec = { lines: [], code: null, ch };
	ch.stdout.on('data', d => String(d).split('\n').filter(x => x).forEach(x => rec.lines.push(x)));
	ch.stderr.on('data', d => String(d).split('\n').filter(x => x).forEach(x => rec.lines.push('ERR ' + x)));
	ch.on('exit', c => {
		rec.code = c;
	});
	nodes.push(rec);
	return rec;
}
const nodeHas = (rec, x) => (typeof x === 'function' ? x(rec.lines) : rec.lines.some(l => x.test(l)));
async function waitNode(rec, x, budget = 90000) {
	const t0 = Date.now();
	while (Date.now() - t0 < budget) {
		if (nodeHas(rec, x)) return Date.now() - t0;
		if (rec.code !== null) return -1;
		await new Promise(r => setTimeout(r, 300));
	}
	return -1;
}

// ---- 1) 設定ファイルだけから部屋を作成し、QR・招待メモを出力する ----
await mkdir(DATA, { recursive: true });
await writeFile(CONF, JSON.stringify({ base: BASE, uid: 'SRV1', data: DATA, mode: 'server', create: true, autodl: true, qrAscii: false }, null, 2));
const nd = runNode();
const qrMs = await waitNode(nd, /QR を書きました.*復号検証 OK/);
ck('cf115QrWrittenWithVerify', qrMs >= 0, JSON.stringify({ qrMs, lines: nd.lines.slice(0, 6) }));
const authMs = await waitNode(nd, /認証 OK/);
ck('cf115NodeAuthed', authMs >= 0, JSON.stringify({ authMs, code: nd.code, lines: nd.lines.slice(-4) }));
const created = JSON.parse(await readFile(resolve(DATA, 'created.json'), 'utf8'));
const ridDir = resolve(DATA, 'rooms', created.rid);
const invite = await readFile(resolve(ridDir, 'invite.txt'), 'utf8');
const svg = await readFile(resolve(ridDir, 'qr.svg'), 'utf8');
ck('cf115CreatedMaterial', /^ROOM-/.test(created.nmRaw) && created.pw.length >= 32 && svg.startsWith('<svg') && invite.includes('TMIWR1:' + created.nm + ':' + created.pw),
	JSON.stringify({ nmRaw: created.nmRaw, pwLen: created.pw.length, svgHead: svg.slice(0, 24), inviteHas: invite.includes('TMIWR1:' + created.nm + ':' + created.pw) }));
const urlLine = invite.split('\n').find(l => l.includes('img_room.html#')) || '';
const url = (urlLine.match(/https?:\/\/\S+/) || [''])[0];
ck('cf115InviteUrlForm', url.includes('/img_room.html#' + encodeURIComponent(created.nm)), url.slice(0, 90));
// 存在しない --config を渡すと明確に失敗する（設定解決の契約）
const bad = spawn(process.execPath, [CLIENT, '--config', resolve('../.tmp/ありません.json')], { stdio: ['ignore', 'pipe', 'pipe'] }),
	badOut = [];
bad.stdout.on('data', d => badOut.push(String(d)));
bad.stderr.on('data', d => badOut.push(String(d)));
const badCode = await new Promise(r => bad.on('exit', r));
ck('cf115BadConfigFails', badCode !== 0 && badOut.join('').includes('--config のファイルがありません'), JSON.stringify({ badCode, out: badOut.join('').slice(0, 90) }));

// ---- 2) 招待 URL からブラウザで参加（ノードが採決して認証を通す）----
const A = await mk('A');
await A.goto(url);
await A.waitForSelector('input[name="ir-nm"]', { timeout: 20000 }); // #<部屋名b64url> → ログイン画面が部屋名入りで出る
const prefill = await A.evaluate(() => {
	const q = s => (document.querySelector(s) || {}).value;
	return { nm: q('input[name="ir-nm"]'), pw: q('input[name="ir-pw"]') };
});
ck('cf115UrlPrefillsRoom', prefill.nm === created.nmRaw, JSON.stringify({ prefill, want: created.nmRaw }));
await A.fill('input[name="ir-uid"]', 'A1');
await A.fill('input[name="ir-pw"]', created.pw);
await A.click('.ir-frm button:has-text("ログイン")');
const okJoin = await A.waitForFunction(authed, null, { timeout: 60000 }).then(() => true).catch(() => false);
ck('cf115BrowserJoined', okJoin, JSON.stringify({ okJoin, nodeTail: nd.lines.slice(-4) }));
const voteMs = await waitNode(nd, /採決 A1 mode=normal → OK/, 20000);
ck('cf115NodeVoted', voteMs >= 0, JSON.stringify({ voteMs, lines: nd.lines.slice(-3) }));
// ノードが配信した C（部屋設定）がブラウザに反映されている（§6.8 の srvOn）。
// C も名乗り折返しも「ブラウザが認証後にノードの J を見てから」なので、少し待つ（node114 と同じ待ち方）。
let cView = null;
const cv0 = Date.now();
while (Date.now() - cv0 < 30000) {
	cView = await A.evaluate(() => {
		const c = window.__IRAPP.activeCtx();
		return { srv: c.room.srvOn, cr: c.room.cr, nm: c.room.nm, ps: c.session.state.participants.map(x => x.uid + (x.md ? '/' + x.md : '')) };
	});
	if (cView.srv === true && cView.cr === 'SRV1' && cView.ps.some(x => x === 'SRV1/server')) break;
	await A.waitForTimeout(1000);
}
console.log('cView', JSON.stringify(cView), 'ms', Date.now() - cv0);
ck('cf115BrowserHasNodeC', cView.srv === true && cView.cr === 'SRV1' && cView.nm === created.nm, JSON.stringify(cView));
ck('cf115NodeInRoster', cView.ps.some(x => x === 'SRV1/server'), JSON.stringify(cView.ps));

// ---- 3) アップロードをノードが自動 DL し、保持者として索引される ----
await A.evaluate(() => {
	window.__gen = (w, h, i) => {
		const c = document.createElement('canvas');
		c.width = w;
		c.height = h;
		const g = c.getContext('2d');
		for (let y = 0; y < h; y += 4) for (let x = 0; x < w; x += 4) {
			const v = (i * 61 + x * 13 + y * 29) % 235;
			g.fillStyle = `rgb(${v},${(v * 3 + 11) % 256},${(v * 2 + 90) % 256})`;
			g.fillRect(x, y, 4, 4);
		}
		return new Promise(r => c.toBlob(b => r(b), 'image/jpeg', 0.9));
	};
});
const img = await A.evaluate(async () => {
	const blob = await window.__gen(520, 400, 1),
		u8 = new Uint8Array(await blob.arrayBuffer());
	let s = '';
	for (let k = 0; k < u8.length; k += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(k, k + 0x8000));
	return { b64: btoa(s), size: u8.length };
});
await A.setInputFiles('.ir-file', [{ name: 'c1.jpg', mimeType: 'image/jpeg', buffer: Buffer.from(img.b64, 'base64') }]);
await A.waitForFunction(() => (window.__IRAPP.activeCtx()?.collection?.mset?.size ?? 0) >= 1, null, { timeout: 120000 });
const h1 = await A.evaluate(() => [...window.__IRAPP.activeCtx().collection.mset][0]);
const dlMs = await waitNode(nd, new RegExp('自動 DL 完了 ' + h1.replace(/[.*+?^${}()|[\]\\]/g, '\\$&)')), 120000);
ck('cf115NodeAutoDl', dlMs >= 0, JSON.stringify({ dlMs, size: img.size, lines: nd.lines.slice(-4) }));
let cPh = null;
const tp0 = Date.now();
while (Date.now() - tp0 < 40000) {
	cPh = await A.evaluate(() => {
		const c = window.__IRAPP.activeCtx();
		return { ph: [...c.collection.peerHolds].map(([u, s]) => u + ':' + s.size) };
	});
	if (cPh.ph.some(x => x.startsWith('SRV1:'))) break;
	await A.waitForTimeout(1000);
}
ck('cf115NodeAnnounced', cPh.ph.some(x => /^SRV1:[1-9]/.test(x)), JSON.stringify(cPh));

// ---- 4) ノードを再起動すると同じ部屋を再利用し、保持を引き継ぐ ----
nd.ch.kill('SIGTERM');
await new Promise(r => setTimeout(r, 1500));
const nd2 = runNode(); // 常駐したまま（--once だと初期同期後に出てしまう）
const reuseMs = await waitNode(nd2, /このノードが作成済みの部屋を再利用/);
ck('cf115ReusesCreatedRoom', reuseMs >= 0 && nodeHas(nd2, new RegExp('rid=' + created.rid)), JSON.stringify({ reuseMs, head: nd2.lines.slice(0, 3) }));
const holdMs = await waitNode(nd2, /保持 1 件/, 30000);
ck('cf115KeptHolds', holdMs >= 0, JSON.stringify({ holdMs, head: nd2.lines.slice(0, 6) }));
const got = await A.evaluate(async h => {
	const c = window.__IRAPP.activeCtx(),
		t = Date.now();
	const ab = await c.transfer.fetch({ h10: h, holders: ['SRV1'], prio: 9 });
	return { ms: Date.now() - t, size: ab.byteLength };
}, h1);
ck('cf115FetchFromNodeAfterRestart', got.size === img.size && got.ms < 15000, JSON.stringify({ got, want: img.size }));

ck('cf115NoPageErrors', errors.length === 0, errors.slice(0, 3).join(' | '));
console.log('TIMINGS', JSON.stringify({ qrMs, authMs, joinPrefill: prefill.nm, voteMs, dlMs, reuseMs, holdMs, fetchMs: got.ms }));
for (const r of nodes) {
	try {
		r.ch.kill('SIGTERM');
	} catch (e) {}
}
await rm(DATA, { recursive: true, force: true });
await rm(CONF, { force: true });
console.log(name.toUpperCase() + ' CONF115 ' + (Object.values(checks).every(Boolean) ? 'OK' : 'FAIL'));
await browser.close();
