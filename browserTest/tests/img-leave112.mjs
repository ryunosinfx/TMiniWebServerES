// v2.71 §112: 退出した参加者を部屋から速やかに除き、幽霊保持者で取得が詰まるのを防ぐ検査。
// 3 人部屋で (1) 生存通知 J(hb) が届いている（TTL で誤って消えない）、(2) 既知保持者が無応答でも
// Q_SOFT_MS で総当りが並走して実保持者に届く、(3) 通信を止めた端末は TTL sweep で消える、
// (4) タブを閉じた端末は他クライアントの一覧から速く消え、その保持情報（peerHolds/シート索引）も
// 掃除される、(5) 誰も持っていない画像は「保持者はいません」で速く終わる、(6) ページ離脱（pagehide
// で B を送る＋サーバの close 中継）で一覧が速く更新される、を確認する。
const BASE = process.env.BASE_URL ?? 'http://127.0.0.1:8080';
import { launchEngine } from './lib.mjs';
const ROOM = 'LV' + Date.now().toString(36).slice(-4).toUpperCase(),
	PW = 'lv112-pw';
const { name, browser } = await launchEngine();
const errors = [];
const mk = async label => {
	const c = await browser.newContext({ locale: 'ja-JP', viewport: { width: 900, height: 700 } });
	const p = await c.newPage();
	p.__ctx = c;
	p.on('pageerror', e => {
		errors.push(`[${label}] ${e}`);
		console.log(`PAGEERR [${label}] ${e}`);
	});
	return p;
};
const checks = {};
const ck = (k, v, m) => {
	checks[k] = !!v;
	if (!checks[k]) console.log('CHECKFAIL ' + k + (m !== undefined ? ' :: ' + (typeof m === 'string' ? m : JSON.stringify(m)) : ''));
	return checks[k];
};
process.on('exit', () => console.log('PARTIAL-FAILS:', Object.keys(checks).filter(k => !checks[k]).join(',') || 'none'));
const authed = () => {
	const c = window.__IRAPP.activeCtx();
	return !!c && c.session.state.authed === true;
};
const gen = async p => {
	await p.evaluate(() => {
		window.__genB = (w, h, i) => {
			const c = document.createElement('canvas');
			c.width = w;
			c.height = h;
			const g = c.getContext('2d');
			for (let y = 0; y < h; y += 6) for (let x = 0; x < w; x += 6) {
				const v = (i * 57 + x * 11 + y * 17) % 220;
				g.fillStyle = `rgb(${v},${(v * 3 + i) % 256},${(v * 2 + 40) % 256})`;
				g.fillRect(x, y, 6, 6);
			}
			g.fillStyle = '#000';
			g.font = '18px sans-serif';
			g.fillText('LV' + i, 8, 26);
			return new Promise(r => c.toBlob(b => r(b), 'image/png'));
		};
		window.__genBig = () => {
			const c = document.createElement('canvas');
			c.width = 1400;
			c.height = 1000;
			const g = c.getContext('2d');
			for (let y = 0; y < 1000; y += 4) for (let x = 0; x < 1400; x += 4) {
				const v = (x * 7 + y * 13) % 256;
				g.fillStyle = `rgb(${v},${(v + x) % 256},${(255 - v + y) % 256})`;
				g.fillRect(x, y, 4, 4);
			}
			return new Promise(r => c.toBlob(b => r(b), 'image/jpeg', 0.93));
		};
	});
};
const closeMbx = async p => {
	await p.keyboard.press('Escape');
	await p.evaluate(() => document.querySelectorAll('.ir-toast').forEach(x => x.remove()));
	await p.waitForTimeout(400);
};
const openImg = async (p, h, ms = 30000) => {
	// 指定 h10 のサムネイルを開き、画像が出たか／トースト文と経過を返す
	await closeMbx(p);
	await p.evaluate(hh => {
		const t = document.querySelector(`.ir-thumb[data-h10="${hh}"]`);
		if (t) t.click();
	}, h);
	const t0 = Date.now();
	while (Date.now() - t0 < ms) {
		const st = await p.evaluate(() => {
			const mbx = document.querySelector('.ir-mbx'),
				im = mbx ? mbx.querySelector('.ir-img') : null;
			return {
				img: !!(im && im.src && im.src.length > 64),
				toasts: [...document.querySelectorAll('.ir-toast')].map(x => x.textContent.trim()),
			};
		});
		if (st.img || st.toasts.length) return { ...st, ms: Date.now() - t0 };
		await p.waitForTimeout(300);
	}
	return { img: false, toasts: [], ms: Date.now() - t0 };
};
const psOf = p => p.evaluate(() => {
	const c = window.__IRAPP.activeCtx();
	return {
		ps: c.session.state.participants.map(x => x.uid),
		on: [...c.collection.online],
		ph: [...c.collection.peerHolds].map(([u, s]) => u + ':' + s.size),
	};
});
const until = async (pages, uid, gone, budget) => {
	// pages の全端末で uid が（消える／現れる）まで待って経過 ms を返す
	const t0 = Date.now();
	while (Date.now() - t0 < budget) {
		let ok = true;
		for (const p of pages) {
			const ps = (await psOf(p)).ps;
			if (gone ? ps.includes(uid) : !ps.includes(uid)) ok = false;
		}
		if (ok) return Date.now() - t0;
		await pages[0].waitForTimeout(250);
	}
	return -1;
};

// ---- HOST: 部屋作成 + 3 画像 ----
const H = await mk('H');
await H.goto(BASE + '/img_room.html');
await H.waitForSelector('button:has-text("部屋作成")', { timeout: 20000 });
await H.click('button:has-text("部屋作成")');
await H.fill('input[name="ir-cn"]', ROOM);
await H.fill('input[name="ir-cuid"]', 'HOST');
await H.fill('input[name="ir-cpw"]', PW);
await H.click('.ir-frm button:has-text("部屋作成")');
await H.waitForFunction(authed, null, { timeout: 60000 });
await gen(H);
const up = async (p, n, off) => {
	const files = [];
	for (let b0 = 0; b0 < n; b0++) {
		const b64 = await p.evaluate(i => window.__genB(220, 160, i).then(async blob => {
			const u8 = new Uint8Array(await blob.arrayBuffer());
			let s = '';
			for (let k = 0; k < u8.length; k += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(k, k + 0x8000));
			return btoa(s);
		}), off + b0);
		files.push({ name: `g${off + b0}.png`, mimeType: 'image/png', buffer: Buffer.from(b64, 'base64') });
	}
	await p.setInputFiles('.ir-file', files);
};
await up(H, 3, 0);
await H.waitForFunction(() => (window.__IRAPP.activeCtx()?.collection?.mset?.size ?? 0) >= 3, null, { timeout: 120000 });
const hs = await H.evaluate(() => [...window.__IRAPP.activeCtx().collection.mset]);
ck('lv2Uploaded3', hs.length === 3, JSON.stringify({ n: hs.length }));
// 大型（数百 KB）を 1 枚: 転送に 10 秒級かかるので取り下げ検査に使う
const bigB64 = await H.evaluate(() => window.__genBig().then(async blob => {
	const u8 = new Uint8Array(await blob.arrayBuffer());
	let s = '';
	for (let k = 0; k < u8.length; k += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(k, k + 0x8000));
	return btoa(s);
}));
await H.setInputFiles('.ir-file', [{ name: 'big.png', mimeType: 'image/jpeg', buffer: Buffer.from(bigB64, 'base64') }]);
await H.waitForFunction(() => (window.__IRAPP.activeCtx()?.collection?.mset?.size ?? 0) >= 4, null, { timeout: 120000 });
const big = await H.evaluate(old => {
	const c = window.__IRAPP.activeCtx();
	return [...c.collection.mset].find(h => !old.includes(h)) || '';
}, hs);
console.log('LV112 BIG', JSON.stringify({ big }));

// ---- BEE: 参加 + 自分の画像を 1 枚（BEE だけが保持する画像を作る）----
const B = await mk('B');
await B.goto(BASE + '/img_room.html');
await B.waitForSelector('button:has-text("参加")', { timeout: 20000 });
await B.click('button:has-text("参加")');
await B.fill('input[name="ir-nm"]', ROOM);
await B.fill('input[name="ir-uid"]', 'BEE');
await B.fill('input[name="ir-pw"]', PW);
await B.click('.ir-frm button:has-text("ログイン")');
await B.waitForFunction(authed, null, { timeout: 60000 });
await B.waitForFunction(() => document.querySelectorAll('.ir-thumb[data-h10]').length >= 3, null, { timeout: 120000 });
await gen(B);
await up(B, 1, 40);
// mset は自端末の upload 索引。他人の画像は metas（部屋全体の周知）に載る。
const dump = async p => p.evaluate(() => {
	const c = window.__IRAPP.activeCtx();
	if (!c) return { noctx: 1 };
	return {
		uid: c.session.uid,
		authed: c.session.state.authed,
		ps: c.session.state.participants.map(x => x.uid),
		metas: c.collection.metas.size,
		mset: c.collection.mset.size,
		mine: c.collection.myUploads ? c.collection.myUploads.size : undefined,
		ph: [...c.collection.peerHolds].map(([u, x]) => u + ':' + x.size),
		idx: [...c.sheet.index.keys()].slice(0, 8),
	};
});
let beeUpOk = true;
try {
	await B.waitForFunction(() => (window.__IRAPP.activeCtx()?.collection?.mset?.size ?? 0) >= 1, null, { timeout: 60000 });
	await H.waitForFunction(() => (window.__IRAPP.activeCtx()?.collection?.metas?.size ?? 0) >= 4, null, { timeout: 60000 });
} catch (e) {
	beeUpOk = false;
	console.log('BEE_UP_STUCK', JSON.stringify({ b: await dump(B), h: await dump(H) }));
}
const bh = await B.evaluate(() => {
	const c = window.__IRAPP.activeCtx();
	const k = [...c.collection.mset.keys()];
	return k[0] || '';
});
ck('lv2BeeShared', !!bh && beeUpOk, JSON.stringify({ bh, beeUpOk }));

// ---- CEE: 後から参加 ----
const C = await mk('C');
await C.goto(BASE + '/img_room.html');
await C.waitForSelector('button:has-text("参加")', { timeout: 20000 });
await C.click('button:has-text("参加")');
await C.fill('input[name="ir-nm"]', ROOM);
await C.fill('input[name="ir-uid"]', 'CEE');
await C.fill('input[name="ir-pw"]', PW);
await C.click('.ir-frm button:has-text("ログイン")');
await C.waitForFunction(authed, null, { timeout: 60000 });
try {
	await C.waitForFunction(() => document.querySelectorAll('.ir-thumb[data-h10]').length >= 4, null, { timeout: 120000 });
} catch (e) {
	console.log('C_STUCK', JSON.stringify(await C.evaluate(() => {
		const c = window.__IRAPP.activeCtx();
		return {
			authed: c.session.state.authed,
			metas: c.collection.metas.size,
			peers: [...c.collection.peerHolds].map(([u, s]) => u + ':' + s.size),
		};
	})));
	throw e;
}
const r0 = await Promise.all([psOf(H), psOf(B), psOf(C)]);
ck('lv2Roster3', r0.every(x => x.ps.length === 3), JSON.stringify(r0));
// 新規参加への M 再通知は 1〜4 秒じらき、定期再周知は 30 秒＋じらきなので到達を待つ
let seen = null;
const ts0 = Date.now();
while (Date.now() - ts0 < 60000) {
	seen = await C.evaluate(h => {
		const c = window.__IRAPP.activeCtx();
		return { ph: [...c.collection.peerHolds].map(([u, s]) => u + ':' + s.size), ho: c.collection.holdersOf(h) };
	}, bh);
	if (seen.ph.some(x => x.startsWith('BEE:')) && seen.ho.uids.includes('BEE')) break;
	await C.waitForTimeout(1000);
}
ck('lv2BeeHolderListed', seen.ph.some(x => x.startsWith('BEE:')) && seen.ho.uids.includes('BEE'), JSON.stringify({ seen, waitedMs: Date.now() - ts0 }));
await C.waitForFunction(hh => {
	const t = document.querySelector(`.ir-thumb[data-h10="${hh}"] img`);
	return !!(t && t.src && t.src.length > 64);
}, bh, { timeout: 90000 }).then(() => ck('lv2PeerThumbOk', true)).catch(() => ck('lv2PeerThumbOk', false));

// ---- (1) 静穏 25 秒: 生存通知で相互観測が保たれている（TTL で誤除去しない）----
await H.waitForTimeout(25000);
const hb = await H.evaluate(() => {
	const c = window.__IRAPP.activeCtx();
	return {
		ps: c.session.state.participants.map(x => x.uid),
		age: c.session.state.participants.map(x => ({ u: x.uid, ls: Date.now() - (x.ls || 0) })),
	};
});
ck('lv2HbKeepsPeers', hb.ps.length === 3 && hb.age.filter(x => x.u !== 'HOST').every(x => x.ls < 27000), JSON.stringify(hb));

// ---- (2) 既知保持者（HOST）が直接 Q に応答しなくても総当りで取れる ----
await H.evaluate(() => {
	const c = window.__IRAPP.activeCtx(),
		orig = c.transfer._onQ.bind(c.transfer);
	c.__sil = 0;
	c.transfer._onQ = (o, from) => {
		if (!o.any) {
			c.__sil++; // 個別 Q 無視（幽霊・スリープ相当）
			return;
		}
		return orig(o, from); // 総当りには答える
	};
});
const f1 = await openImg(C, hs[0], 30000);
const fl = await C.evaluate(() => {
	const c = window.__IRAPP.activeCtx();
	return { hit: c._floodHit, why: c._lastFetchWhy };
});
const sil = await H.evaluate(() => window.__IRAPP.activeCtx().__sil);
ck('lv2SoftFloodGot', f1.img && f1.ms < 7000 && sil >= 1, JSON.stringify({ f1, fl, sil }));
await H.evaluate(() => {
	// 無視を解く（プロトタイプの元メソッドに戻す）
	const c = window.__IRAPP.activeCtx();
	c.transfer._onQ = Object.getPrototypeOf(c.transfer)._onQ.bind(c.transfer);
});

// ---- (3) 通信を止めた端末は TTL sweep で一覧から消える（サーバclose 中継より速い）----
await B.__ctx.setOffline(true);
await H.evaluate(() => {
	const c = window.__IRAPP.activeCtx();
	c.session.settings.cfg.PEER_TTL_MS = 20000; // 既定 150 秒。検査では短縮して sweep を働かせる
	for (const x of c.session.state.participants) if (x.uid === 'BEE') x.ls = Date.now() - 25000; // 観測が途切れた想定
});
const tTtl = await until([H], 'BEE', true, 30000);
ck('lv2TtlSweep', tTtl >= 0 && tTtl <= 25000, JSON.stringify({ tTtl }));
await B.__ctx.setOffline(false);

// ---- (4) タブを閉じた端末は速やかに消え、保持情報も掃除される ----
await B.close(); // タブクローズ相当（客户端は B を送れない。サーバの close 中継に期待）
const tClose = await until([C], 'BEE', true, 12000);
ck('lv2PageCloseFast', tClose >= 0 && tClose <= 8000, JSON.stringify({ tClose }));
await C.waitForTimeout(1200);
const pruned = await C.evaluate(() => {
	const c = window.__IRAPP.activeCtx();
	return {
		ph: [...c.collection.peerHolds.keys()],
		he: [...c.collection.holdersEver].filter(u => u === 'BEE').length,
		on: c.collection.online.has('BEE'),
		idx: [...c.sheet.index.keys()].filter(k => k.startsWith('BEE.')).length,
		ps: c.session.state.participants.map(x => x.uid),
	};
});
ck('lv2PeerStatePruned', !pruned.ph.includes('BEE') && !pruned.he && !pruned.on && pruned.idx === 0 && !pruned.ps.includes('BEE'), JSON.stringify(pruned));

// ---- (5) 誰も持たない画像は「保持者はいません」で速く終わる（幽霊待ちしない）----
const g1 = await openImg(C, bh, 24000);
// 幽霊を掃除済みなので「保持者がいません／全員不参加」で即失敗する（以前は幽霊へ Q を投げて
// 8〜24 秒詰まっていた）。文言は keys により分かれるので保持者を理由とする失敗なら可とする。
ck('lv2GhostFastFail', !g1.img && /保持者/.test(g1.toasts.join('|')) && g1.ms <= 8000, JSON.stringify(g1));

// ---- (6) 受信の取り下げは送出側の枠を解き放つ ----
// 取り下げた転送を送出側が送り続けると OUT_TRANSFERS（既定 2）が 1 転送 10〜20 秒級で
// 占有され、以後の Q が busy／総当り無応答になる（＝「時間が経つと取れない」）。
const base = await H.evaluate(() => {
	const t = window.__IRAPP.activeCtx().transfer;
	t.cfg.CHUNK_GAP_MS = 300; // 送出を遅くする（既定 100 ms）。取り下げが効かなければ 20 秒级送出枠を占有する
	return { out: t.out.size, busy: t.busyOut };
});
const kres = await C.evaluate(h => {
	const c = window.__IRAPP.activeCtx();
	c.transfer.fetch({ h10: h, holders: ['HOST'], prio: 5 }).catch(() => {}); // 大型画像の取得を始め
	setTimeout(() => c.transfer.cancel(h), 1500); // 1.5 秒で取り下げる
	return true;
}, big);
let freedMs = -1;
const tf0 = Date.now();
while (Date.now() - tf0 < 15000) {
	const o = await H.evaluate(() => {
		const t = window.__IRAPP.activeCtx().transfer;
		return { out: t.out.size, busy: t.busyOut };
	});
	if (o.out === 0 && o.busy <= base.busy) { // 取り下げで送出枠が元の水準へ戻る
		freedMs = Date.now() - tf0;
		break;
	}
	await C.waitForTimeout(300);
}
const seenK = await H.evaluate(() => {
	const t = window.__IRAPP.activeCtx().transfer;
	return { out: t.out.size, busy: t.busyOut, pend: t.pend.size };
});
ck('lv2CancelFreesSender', kres && freedMs >= 0 && freedMs < 9000 && seenK.out === 0 && seenK.busy <= base.busy, JSON.stringify({ base, freedMs, seenK }));
await H.evaluate(() => { window.__IRAPP.activeCtx().transfer.cfg.CHUNK_GAP_MS = 100; });

// ---- (7) ページ離脱（pagehide で B → サーバ close 中継）で一覧が速く変わる ----
await C.goto('about:blank');
const tNav = await until([H], 'CEE', true, 12000);
ck('lv2LeaveOnNav', tNav >= 0 && tNav <= 8000, JSON.stringify({ tNav }));

console.log('LV112 TIMINGS ' + JSON.stringify({
	floodMs: f1.ms,
	ttlMs: tTtl,
	closeMs: tClose,
	ghostFailMs: g1.ms,
	navLeaveMs: tNav,
	cancelFreeMs: freedMs,
	hbAge: hb.age,
}));
ck('lv2NoPageErrors', errors.length === 0, errors.slice(0, 3).join(' | '));
console.log(name.toUpperCase() + ' LEAVE112 ' + (Object.values(checks).every(Boolean) ? 'OK' : 'FAIL'));
await browser.close();
