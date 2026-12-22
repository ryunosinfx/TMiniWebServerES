/**
 * @module modules/cal_view.js
 * @version 0.2.0
 * @see docs/img_room_spec.md (§5.5 カレンダービュー / §19 表示上限 / §21 見出し行ベース時系列リスト)
 */
import { w, ef } from '../Y.js';
import { Vw } from '../Vw.js';
import { VirtList } from './virt_list.js';

const ROW_MIN_OUT = 4, // v2.60 §101: 帯外にこれ以上の行が残る節のみ窓化（詰め直しコストとのトレードオフ）
	ROW_PAD_PX = 96, // v2.60 §101: 節内スロット窓の上下余白（winPass の WIN_PAD_PX と同じ寸法感）
	DY = 86400000, // 1 日 ms（週/月ユニット換算。DST ±1h は日差 Math.round で吸収）
	HH = 26, // セクションヘッダ行高さ px
	MD = ['month', 'week', 'day', 'list']; // v2.24 §51: list=リスト表示（日ユニット再利用） // 表示モード集合（配列完全一致で判定。文字列 includes は部分一致誤通しになるため使用禁止）

const p2 = n => (n < 10 ? `0${n}` : `${n}`),
	dmy = d => `${d.getFullYear()}/${p2(d.getMonth() + 1)}/${p2(d.getDate())}`, // 'YYYY/MM/DD'（Intl 不使用・ローカルタイム）
	mmy = d => `${d.getFullYear()}/${p2(d.getMonth() + 1)}`, // 'YYYY/MM'
	mdy = d => `${p2(d.getMonth() + 1)}/${p2(d.getDate())}`, // 'MM/DD'
	d0 = d => {
		d.setHours(0, 0, 0, 0); // ローカル 0 時へ丸め
		return d;
	};

/*
 * v1.7 §21 見出し行ベースの時系列リスト（全モード共通）:
 *  - ページ = 1 セクション（見出し + 画像スロットの横流れ折返し。1 画像 1 枠）で、
 *    日モードは日毎 / 週モードは週毎 / 月モードは月毎に改行（セクション区切り）。
 *  - 空セクション（画像のない日/週/月）の見出しは日付のみ。
 *  - 項目なしなら「今日」1 セクションのみ。項目ありなら
 *    ①画像ユニット ②画像ユニットの隣接(±1)空ユニット(≤現在) ③現在以降に画像がない場合の最新空ユニット
 *    を含む（長い空白の途中は省略。無限増殖防止）。
 *  - 見出し整形（日モード）: 前セクションと YYYY が変われば YYYY/MM/DD、MM まで変われば MM/DD、
 *    同月なら DD。週=週開始日の YYYY/MM/DD、月=YYYY/MM を常にフル表示。
 *  - 1 セクションの表示上限 cellCap（0=無制限。既定 12）と「+N 件」展開は v1.5 §19 と同じ。
 * ページ窓（CAL_WINDOW_PAGES 既定 3）と窓外 DOM 開放は VirtList に委譲（全セクション同高）。
 */
export class CalView {
	constructor(opt = {}) {
		this.pt = opt.parent;
		this.md = MD.includes(opt.mode) ? opt.mode : 'month';
		this.rI = opt.renderItem || (() => Vw.div(null));
		this.oP = opt.onPage || null;
		this.it = [];
		this.bk = []; // 画像あり日バケット [{k: 0 時 ms, d: Date, v: [item 降順]}]（現在→過去）
		this.sec = []; // セクション [{u: ユニット鍵, d: Date(見出し日), v: [item 降順], today: bool}]（現在→過去）
		this.wp = opt.winPages > 0 ? opt.winPages : 3; // 窓ページ数下限（既定 CAL_WINDOW_PAGES=3）
		this.ch = opt.cellPx > 0 ? opt.cellPx : 88; // サムネイル枠高さ px（THUMB_PX+24。スロット寸法導出用）
		this.fPg = opt.pagePx > 0 ? opt.pagePx : 0; // ページ高さ上書き px（0=自動）
		this.cap = opt.cellCap > 0 ? opt.cellCap : 0; // 1 セクション表示上限（0=無制限）
		this.hn = opt.headNote || null; // v2.24 §51: list のヘッダ横に添える列名ラベル
		this.lrh = opt.lrowH > 0 ? opt.lrowH : 96; // v2.24 §51: list 行高さ
		this._exp = new Map(); // ユニット鍵 -> 表示数（展開状態）
		this.moreTxt = opt.moreText || (n => '+' + n);
		this.oE = opt.onExpand || null;
		this.oS = opt.onScroll || null; // セクション内部スクロールでも窓実体化を追従させる（v1.6 §20）
		this.virtR = opt.virtRows !== false; // v2.60 §101: 節内スロット窓化（list モードでは使わない）
		this._hosts = new Map(); // v2.60 §101: ユニット鍵 -> 項目ホスト（rewindow の詰め直し先）
		this._win = new Map(); // ユニット鍵 -> {lo, hi, per, rowH}（描画している行窓）
		this._rng = new Map(); // v2.80 §121: ユニット錬 -> 直前に host に展開した項目範囲とノード（窓スライドの差分適用用）
		this._geoC = null; // 行幾何キャッシュ {wpx, ch, per, rowH}
		this.vl = null;
		this.box = null;
		this.dead = false;
		if (opt.items) this.it = opt.items;
		this.mk();
	}
	setMode(m) {
		// 表示モード切替（'day'|'week'|'month'）
		if (this.dead || !MD.includes(m) || m === this.md) return;
		this.md = m;
		this.reb();
	}
	setItems(items, soft = false) {
		// 表示項目 [{ts,...}] 差し替え（現在より未来の投稿は除外し、バケット/セクション再構築）
		// v2.54 §95: soft=true では構造（モード＋セクション单元＋单元内の h10 列）が同一なら
		// 項目オブジェクトだけ差し替えて DOM・スクロール位置を保持する軽量経路（true を返す）。
		// 保持不可（单元の増減・並び变化・窓未生成）なら従来どおり再構築して false。
		if (this.dead) return false;
		const a = Array.isArray(items) ? items : [];
		if (soft && this._softTo(a)) return true;
		this.it = a;
		this.reb();
		return false;
	}
	_softTo(a) {
		// 構造同一性の判定と in-place 反映（§95）。件数が同一なので secPx/VirtList 窓の予約は不変
		if (this.dead || !this.vl || !this.sec.length) return false;
		const bk = this._buckets(a),
			units = new Map(); // 单元鍵 -> [item 降順]（buildSec と同じ grouping）
		for (const b of bk) {
			const u = this.uOf(b.k),
				x = units.get(u);
			if (x) x.push(...b.v);
			else units.set(u, [...b.v]);
		}
		for (const x of units.values()) x.sort((p, q) => q.ts - p.ts);
		const su = new Set(this.sec.map(s => s.u));
		for (const u of units.keys()) if (!su.has(u)) return false; // 新的な单元（増日/増週）→ 再構築
		if (units.size !== this.sec.filter(s => (s.v || []).length).length) return false;
		for (const s of this.sec) {
			const v = units.get(s.u) || [];
			if (v.length !== (s.v || []).length) return false;
			for (let i = 0; i < v.length; i++) if (v[i].h10 !== s.v[i].h10) return false; // 同一位置の中身違い
		}
		this.it = a;
		this.bk = bk; // daysWith/jumpToDay・将来の再構築は新項目基準
		for (const s of this.sec) {
			const v = units.get(s.u);
			if (v) s.v = v; // 後から窓に入るセクション（pgEl）も新項目を使う
		}
		return true;
	}
	daysWith() {
		// 画像がある日の一覧（現在→過去。[{k: 0 時 ms, c: 件数}]、v2.18 §45 ピッカー用）
		return (this.bk || []).map(b => ({ k: b.k, c: (b.v || []).length }));
	}
	secIdxOfDay(k) {
		// 指定日（0 時 ms）を含むセクション番号（現在→過去順。無ければ -1）。DST ±1h は日数丸めで吸収
		const secs = this.sec || [];
		for (let i = 0; i < secs.length; i++) {
			const sd = d0(new Date(secs[i].d && secs[i].d.getTime ? secs[i].d.getTime() : secs[i].d)).getTime();
			let span;
			if (this.md === 'day') span = 1;
			else if (this.md === 'week') span = 7;
			else {
				const dt = new Date(sd);
				span = Math.round((new Date(dt.getFullYear(), dt.getMonth() + 1, 1).getTime() - sd) / DY);
			}
			if (Math.round((k - sd) / DY) >= 0 && Math.round((k - sd) / DY) < span) return i;
		}
		return -1;
	}
	jumpToDay(k) {
		// 該当日のセクション見出しを表示領域最上段へ（v2.18 §45）。
		// 見出し（.cal-ch）は sticky top:0（§22）なので、セクション位置へスクロールすれば最上段に固定表示される。
		// ページ全体スクロール様式（v1.5 §19）で文書にスクロール余地が足りない場合は body 末尾に透明パッドを作る
		// （box 内スペーサ伸長は flex 制約で文書高さに反映されないため、body 直下に行う）
		if (this.dead || !this.box || !this.vl) return false;
		const i = this.secIdxOfDay(k);
		if (i < 0) return false;
		const pg = this.vl.pg || this.pgPx(),
			// v2.34 §61: セクション可変高さでは累積オフセット（_off）が真の top 位置
			need = (this.vl._off && this.vl._off.length > i) ? this.vl._off[i] : i * pg,
			viewH = this.box.clientHeight || 480;
		if (this.box.scrollHeight > this.box.clientHeight + 1) {
			// 容器スクロール様式: そのまま最上段へ
			this.box.scrollTop = need;
		} else {
			const vh = (document.documentElement && document.documentElement.clientHeight) || 720,
				bt = window.scrollY + this.box.getBoundingClientRect().top, // ボックス上端のドキュメント y
				targetY = bt + need; // この scrollY でセクション top が viewport 上端（sticky 見出し最上段）
			// 収束ループ: パッド配置→スクロール→不足なら必要文書高さまで延長（配置様式で伸長率がズレるため実測収束）
			for (let n = 0; n < 4; n++) {
				window.scrollTo(0, targetY);
				if (this.box.getBoundingClientRect().top <= -need + 2) break;
				this._tailDoc(targetY + vh);
			}
		}
		this.vl.upd();
		if (this.oS) this.oS();
		return true;
	}
	_tailDoc(docMin) {
		// ICB 基準の透明スクロールパッド（body flex/overflow 配下でも文書伸長に効く）。必要文書高さまで拡大のみ
		if (!this._tailEl) {
			this._tailEl = document.createElement('div');
			this._tailEl.setAttribute('aria-hidden', 'true');
			this._tailEl.style.cssText = 'position:absolute;left:0;width:1px;pointer-events:none;';
			(document.body || document.documentElement).appendChild(this._tailEl);
		}
		const top = this.box.getBoundingClientRect().top + window.scrollY + this.box.offsetHeight + 16,
			want = Math.max(0, docMin - top),
			cur = parseFloat(this._tailEl.style.height || '0');
		if (want > cur) {
			this._tailEl.style.top = `${top.toFixed(0)}px`;
			this._tailEl.style.height = `${want.toFixed(0)}px`;
		}
	}
	refresh() {
		// 再計算（count 変化・レイアウト変化時。窓評価のみ）
		if (this.dead) return;
		if (this.vl) this.vl.refresh();
	}
	destroy() {
		// 後始末（VirtList 破棄 = 窓内 DOM 開放 + コンテナ除去）
		if (this.dead) return;
		this.dead = true;
		if (this.vl) this.vl.destroy();
		this.vl = null;
		Vw.rm(this.box);
		this.box = null;
		if (this._tailEl) Vw.rm(this._tailEl); // v2.18 §45: スクロールパッド後始末（Vw.rm は null 非耐性）
		this._tailEl = null;
		this.bk = [];
		this.sec = [];
		this.it = [];
		this.oP = null;
		this.rI = null;
		this._exp.clear();
		this.oE = null;
		this.oS = null;
		this.moreTxt = null;
	}
	mk() {
		// スクロールボックス生成（高さは呼び出し側 parent 側で決める。DOM はこの時点から触る）
		this.box = Vw.div(this.pt, { class: 'cal-box' }, { overflow: 'auto', height: '100%' });
		this.reb();
	}
	reb() {
		// 再構築: バケット再集計 → セクション構築 → VirtList 作り直し（mode/項目差し替え）
		if (this.dead || !this.box) return;
		if (this.vl) {
			this.vl.destroy();
			this.vl = null;
		}
		this.bkt();
		this.buildSec();
		// v2.60 §101: 再構築では節内窓と実測行幾何を作り直す（ホスト参照は VirtualList が捨てた DOM を指す）
		this._hosts.clear();
		this._win.clear();
		this._geoC = null;
		const pg = this.pgPx(),
			bx = this.box,
			h = Math.max(1, Math.ceil(((bx.clientHeight || 480) + 2) / pg)), // 窓は最低でもビューポート+α を覆う
			wp = Math.max(this.wp, h);
		this.vl = new VirtList({
			container: this.box,
			page: i => this.secPx(i), // v2.33 §60/v2.34 §61: 全モードでセクション実件数高さ（節間隔=ヘッダー行高さ）
			winPages: wp,
			count: () => this.pgCnt(),
			render: i => this.pgEl(i),
			onWindow: (lo, hi, cur) => {
				if (this.oP) this.oP(lo, hi, cur);
			},
		});
	}
	_buckets(arr) {
		// items をローカルタイム日別バケットへ（未来項目は仕様 §5.5 で表示対象外→除外。不正 ts は警告除外）
		// bkt() と soft 判定（§95）で共用。DOM は触らない
		const nw = Date.now(),
			m = new Map();
		let fut = 0,
			bad = 0;
		for (const it of arr || []) {
			const t = it && it.ts;
			if (typeof t !== 'number' || !Number.isFinite(t)) {
				bad++;
				continue;
			}
			if (t > nw) {
				fut++;
				continue;
			}
			const k = d0(new Date(t)).getTime(),
				a = m.get(k);
			if (a) a.push(it);
			else m.set(k, [it]);
		}
		if (fut) w(`CalView: 現在より未来の項目 ${fut} 件を表示から除外`);
		if (bad) w(`CalView: 不正 ts の項目 ${bad} 件を表示から除外`);
		return [...m.keys()]
			.sort((a, b) => b - a)
			.map(k => {
				const d = new Date(k);
				return { k, d, v: m.get(k).sort((x, y) => y.ts - x.ts) };
			});
	}
	bkt() {
		this.bk = this._buckets(this.it);
	}
	// ---- ユニット算術（モード別: 日=当日 0 時 ms / 週=周日 0 時 ms / 月=通月番号） ----
	uOf(k) {
		// 日 0 時 ms → 所属ユニット鍵
		if (this.md === 'day' || this.md === 'list') return k; // v2.24: list は日ユニット
		if (this.md === 'week') {
			const d = new Date(k);
			return k - d.getDay() * DY; // 周日起点（DST 換算は dayKey 基準のまま近似。境界ずれても同一週内まとめに支障なし）
		}
		const d = new Date(k);
		return d.getFullYear() * 12 + d.getMonth();
	}
	uShift(u, n) {
		// ユニット ±n（隣接ユニット）
		if (this.md === 'day' || this.md === 'list') return u + n * DY;
		if (this.md === 'week') return u + n * 7 * DY;
		return u + n;
	}
	uDate(u) {
		// ユット見出し日（日=当日、週=週初周日、月=1 日）
		if (this.md === 'month') return new Date(Math.floor(u / 12), u % 12, 1);
		return new Date(u);
	}
	buildSec() {
		// 画像ユニット + 隣接空ユニット + 直近空アンカーからセクション列（現在→過去）を構築
		const tk = d0(new Date()).getTime(),
			cur = this.uOf(tk);
		if (!this.bk.length) {
			// 画像がひとつもない: 今日のセクション（見出し＝日付のみ）だけ
			this.sec = [{ u: cur, d: new Date(tk), v: [], today: true }];
			return;
		}
		const img = new Map(); // ユニット鍵 -> [item 降順]
		for (const b of this.bk) {
			const u = this.uOf(b.k);
			const a = img.get(u);
			if (a) a.push(...b.v);
			else img.set(u, [...b.v]);
		}
		for (const a of img.values()) a.sort((x, y) => y.ts - x.ts);
		const units = new Set(img.keys());
		for (const u of img.keys()) {
			// 画像ユニットの隣接空ユニット（現在より未来側は u+1 ≤ cur のみ。過去側は常に）
			for (const n of [-1, 1]) {
				const v = this.uShift(u, n);
				if (v <= cur && !units.has(v)) units.add(v);
			}
		}
		// 直近空アンカー: 現在ユニットから過去へ、画像を含まない最初のユニット（§21: 画像がある場合は画像がない最新日付）
		let anc = null,
			g = 0;
		for (let u = cur; g < 10000; u = this.uShift(u, -1), g++) {
			if (!img.has(u)) { // 画像ユニットのみ除外対象（隣接空ユニットは走査に加えない）
				anc = u;
				break; // 現在ユニットが空なら今日。そうでなければ最古画像ユニットの 1 個前まで探せば必ず空に到達
			}
		}
		if (anc !== null) units.add(anc);
		this.sec = [...units]
			.sort((a, b) => b - a)
			.map(u => ({ u, d: this.uDate(u), v: img.get(u) || [], today: this.uOf(tk) === u }));
		if (this.md === 'list') this.sec = this.sec.filter(x => x.v.length); // v2.33 §60: 日別リストはデータ有单元のみ（アンカー空行=旧来 pg 高の空白が出ていた）
	}
	pgCnt() {
		return this.sec.length;
	}
	secShown(i) {
		// セクション i の現在表示件数（cap と +N 展開を考慮）
		const s0 = this.sec[i];
		if (!s0) return 0;
		if (!this.cap) return s0.v.length;
		return Math.min(s0.v.length, this._exp.get(s0.u) || this.cap);
	}
	_trailEmpty(i) {
		// v2.49 §89: 最後の非空セクションより後ろの空月/週か（day/list・本日は対象外）
		const s = this.sec[i];
		if (!s || (s.v || []).length || s.today) return false;
		if (this.md === 'day' || this.md === 'list') return false;
		for (let j = this.sec.length - 1; j > i; j--) if ((this.sec[j].v || []).length) return false;
		return true;
	}
	secPx(i) {
		// v2.49 §89: 末尾の空月/週セクション（例: 直近に画像のない翌月窓）は高さ予約 0。
		// 旧: ヘッダ 2 行分 52px が '+N 件' ボタン下に不当な空白として残った。
		// ただし img-sec 契約（空部屋でも本日ヘッダ、day/list の空日も見出し）は維持する。
		if (this._trailEmpty(i)) return 0;
		// v2.33 §60: list（日別）セクションの可変高さ = ヘッダ + 実件数分 + 節間隔。
		// v2.34 §61: 通常（日/週/月グリッド）も実行数基準へ — 共通高さ予約だと少ない日の下に
		// サムネイル 1 行分の空白が残っていた。節間隔は要求どおりヘッダー行高さ（HH）に統一
		const shown = this.secShown(i);
		if (this.md === 'list') return HH + 10 + 4 + Math.max(1, shown) * this.lrh + HH + (this.sec[i] && this.sec[i].v.length > shown ? 24 : 0);
		const ts = Math.max(24, this.ch - 24),
			wpx = Math.max(120, (this.box && this.box.clientWidth) || 320) - 10,
			per = Math.max(1, Math.floor(wpx / (ts + 6))),
			rows = Math.ceil(shown / per),
			more = this.sec[i] && this.sec[i].v.length > shown ? 34 : 0; // 「+N 件」sticky 分（v2.49 §89: 角丸化で +10）
		return HH + rows * (ts + 8) + HH + more;
	}
	pgPx() {
		// 全セクション共通の高さ: ヘッダ + cap 相当の行（flex 折返し）。超過分はセクション内スクロール
		if (this.md === 'list') { // v2.24 §51 改: セクション高は実件数（最大セクション）に合わせる（cap を上限）。ヘッダ余白 10 込み
			let mx = 0;
			for (const b of this.bk || []) if ((b.v || []).length > mx) mx = b.v.length;
			return HH + 10 + 4 + Math.max(1, Math.min(this.cap > 0 ? this.cap : 36, mx)) * this.lrh;
		}
		if (this.fPg) return this.fPg;
		const ts = Math.max(24, this.ch - 24), // サムネイル一辺（cellPx=THUMB_PX+24 で RoomCalendar が渡す）
			wpx = Math.max(120, (this.box && this.box.clientWidth) || 320) - 10,
			per = Math.max(1, Math.floor(wpx / (ts + 6)));
		let rows = Math.max(1, Math.ceil((this.cap > 0 ? this.cap : 36) / per));
		rows = Math.min(rows, 6);
		return HH + rows * (ts + 8);
	}
	pgEl(i) {
		const s = this.sec[i];
		if (!s) return Vw.div(null);
		if (this._trailEmpty(i)) return Vw.div(null); // v2.49 §89: 末尾の空月/週は非描画
		const cls = 'cal-cell cal-sec' + (this.md === 'day' ? ' cal-day' : '') + (this.md === 'list' ? ' cal-list' : '');
		const sty = {
			overflowY: 'auto',
			boxSizing: 'border-box',
			display: 'flex',
			flexWrap: 'wrap',
			alignContent: 'flex-start',
			justifyContent: 'flex-start', // v1.8 §22: 画像は左寄せ（枠線なし・ヘッダのみで区切る）
		};
		if (this.md === 'list') { sty.flexDirection = 'column'; sty.flexWrap = 'nowrap'; } // v2.24 §51
		const bl = Vw.div(null, { class: cls }, sty);
		if (this.oS) Vw.ael(bl, 'scroll', this.oS); // セクション内部スクロール追従
		let hd = this.secLabel(i);
		if (s.today && s.v.length && (this.md === 'day' || this.md === 'list')) {
			const nw = new Date(); // 当日+項目ありは時刻を添える（日モードのみ。週/月はラベルを YYYY/MM/DD・YYYY/MM に限定 §21）
			hd += ` ${p2(nw.getHours())}:${p2(nw.getMinutes())}`;
		}
		const hdEl = Vw.add(bl, 'div', { class: 'cal-ch' }, {
			flexBasis: '100%',
			minHeight: `${HH - 4}px`,
			lineHeight: `${HH - 4}px`,
		}); // sticky/配色/コントラストは CSS .cal-ch（v1.8 §22）
		if (this.md === 'list') hdEl.style.marginBottom = '10px'; // v2.25: ヘッダと表示領域の隙間 10px
		hdEl.textContent = hd;
		if (this.md === 'list' && this.hn) Vw.add(hdEl, 'span', { class: 'ir-lcols', text: this.hn() }); // v2.24 §51: 隣に列名（小・灰）
		const virt = this.virtR && this.md !== 'list', // v2.60 §101: list は行高 96px で既に小さい（窓化しない）
			ih = Vw.div(bl, virt ? { class: 'cal-ih' } : {});
		// 窓化する側はホストを実ボックス化して行 spacer（flex-basis:100%）を挟めるようにする。
		// ホスト自体が flex 行を折り返すので、ヘッダの後の項目折返しは display:contents 时代と見た目が同じ。
		Vw.sS(ih, virt ? { display: 'flex', flexWrap: 'wrap', alignContent: 'flex-start', flexBasis: '100%' } : { display: 'contents' });
		if (virt) this._hosts.set(s.u, ih);
		this.fill(ih, s, s.u);
		return bl;
	}
	secLabel(i) {
		// 見出し整形（§21）: 週=週開始日フル / 月=YYYY/MM / 日=変わったらフル、同じなら省略
		const s = this.sec[i];
		if (this.md === 'month') return mmy(s.d);
		if (this.md === 'week' || this.md === 'list') return dmy(s.d); // v2.24: list はフル日付
		if (i === 0) return dmy(s.d);
		const p = this.sec[i - 1];
		if (!p) return dmy(s.d);
		if (p.d.getFullYear() !== s.d.getFullYear()) return dmy(s.d);
		if (p.d.getMonth() !== s.d.getMonth()) return mdy(s.d);
		return p2(s.d.getDate());
	}
	fill(host, s, k) {
		// 項目ホストへの renderItem 展開（cap 超過分は「+N 件」ボタンで cap×4 ずつ取り込み）
		if (this.dead || !s || !s.v.length) return;
		const shown = this.cap ? Math.min(s.v.length, this._exp.get(k) || this.cap) : s.v.length;
		const w = this._win.get(k); // v2.60 §101: 可視行窓の外は行 spacer で高さを代替する（節高さ・スクロール位置を保つ）
		const prev = this._rng.get(k);
		// v2.80 §121: 窓が滑っただけのケースは既存ノードを生かす。全消し→再構築は、スクロールの
		// たびにすでに写っている <img> まで作り直しになる（実測: 12 秒のスクロールで項目 955 個を
		// 削除→再生成）＝スマホでのチラつきの本体。幾何・件数・配列が変わった時だけ全再構築する。
		if (prev && this._rngUsable(prev, host, s, shown, w)) return this._fillDiff(host, s, k, prev, shown, w);
		Vw.rc(host);
		const nodes = new Map();
		let top = null,
			bot = null;
		if (w) {
			const rows = Math.ceil(shown / w.per),
				lo = Math.max(0, Math.min(rows, w.lo)),
				a = Math.min(shown, lo * w.per),
				b = Math.max(a, Math.min(shown, (w.hi + 1) * w.per));
			if (lo > 0) top = Vw.add(host, 'div', { class: 'cal-rsp' }, { height: `${lo * w.rowH}px` });
			for (let i = a; i < b; i++) {
				const el = this._mk(s.v[i]);
				if (el) {
					host.appendChild(el);
					nodes.set(i, el);
				}
			}
			if (b < shown) bot = Vw.add(host, 'div', { class: 'cal-rsp' }, { height: `${Math.ceil((shown - b) / w.per) * w.rowH}px` });
			this._rng.set(k, { a, b, per: w.per, rowH: w.rowH, shown, len: s.v.length, arr: s.v, nodes, top, bot, more: null });
		} else {
			for (let i = 0; i < shown; i++) {
				const el = this._mk(s.v[i]);
				if (el) {
					host.appendChild(el);
					nodes.set(i, el);
				}
			}
			this._rng.set(k, { a: 0, b: shown, per: 0, rowH: 0, shown, len: s.v.length, arr: s.v, nodes, top: null, bot: null, more: null });
		}
		this._moreBtn(host, s, k, shown, null);
	}
	_rngUsable(prev, host, s, shown, w) {
		// 窓のスライドだけなら差分適用できる。幾何・件数・配列が変わった場合と、
		// ノードが外部で消された場合（VirtList の refresh 等）は全再構築へ戻る。
		if (!w || !prev.arr || prev.arr !== s.v || prev.len !== s.v.length || prev.shown !== shown) return false;
		if (prev.per !== w.per || prev.rowH !== w.rowH) return false;
		if (!host.isConnected) return false;
		for (const el of prev.nodes.values())
			if (!el.isConnected) return false;
		for (const el of [prev.top, prev.bot, prev.more])
			if (el && !el.isConnected) return false;
		return true;
	}
	_fillDiff(host, s, k, prev, shown, w) {
		const rows = Math.ceil(shown / w.per),
			lo = Math.max(0, Math.min(rows, w.lo)),
			a = Math.min(shown, lo * w.per),
			b = Math.max(a, Math.min(shown, (w.hi + 1) * w.per)),
			nd = prev.nodes;
		if (a !== prev.a || b !== prev.b) {
			for (const [i, el] of [...nd])
				if (i < a || i >= b) {
					Vw.rm(el);
					nd.delete(i);
				}
			let kmin = Infinity;
			for (const i of nd.keys())
				if (i < kmin) kmin = i;
			const first = kmin === Infinity ? null : nd.get(kmin),
				refBot = prev.bot && prev.bot.isConnected ? prev.bot : (prev.more && prev.more.isConnected ? prev.more : null);
			// 既存ブロックより上側（先頭方向）へ戻る分
			for (let i = a; i < b && i < kmin; i++) {
				const el = this._mk(s.v[i]);
				if (el) {
					host.insertBefore(el, first || refBot);
					nd.set(i, el);
				}
			}
			// 既存ブロックの下側（下端方向）へ進む分
			for (let i = Math.max(a, kmin); i < b; i++) {
				if (nd.has(i)) continue;
				const el = this._mk(s.v[i]);
				if (el) {
					host.insertBefore(el, refBot);
					nd.set(i, el);
				}
			}
			// spacer は作り直さず高さだけ直す（用が済んだら除去）
			const hTop = lo > 0 ? `${lo * w.rowH}px` : '';
			if (hTop) {
				if (prev.top && prev.top.isConnected) prev.top.style.height = hTop;
				else {
					let rf = null;
					for (let i = a; i < b; i++)
						if (nd.has(i)) {
							rf = nd.get(i);
							break;
						}
					prev.top = this._rsp(host, rf, hTop);
				}
			} else if (prev.top && prev.top.isConnected) {
				Vw.rm(prev.top);
				prev.top = null;
			}
			const hBot = b < shown ? `${Math.ceil((shown - b) / w.per) * w.rowH}px` : '';
			if (hBot) {
				if (prev.bot && prev.bot.isConnected) prev.bot.style.height = hBot;
				else prev.bot = this._rsp(host, prev.more && prev.more.isConnected ? prev.more : null, hBot);
			} else if (prev.bot && prev.bot.isConnected) {
				Vw.rm(prev.bot);
				prev.bot = null;
			}
			prev.a = a;
			prev.b = b;
		}
		this._moreBtn(host, s, k, shown, prev.more);
		this._rng.set(k, prev);
	}
	_rsp(host, ref, h) {
		// 行 spacer を所定位置に置く（高さは style のみ。既存ノードは作り直さない）
		const el = document.createElement('div');
		el.className = 'cal-rsp';
		el.style.height = h;
		host.insertBefore(el, ref || null);
		return el;
	}
	_moreBtn(host, s, k, shown, btn) {
		// v2.80 §121: 「+N 件」ボタンは毎回作り直さない（見えている DOM をスクロールのたびに差し替えない）。
		// 表示数はクリック時にその場での計算するので、ボタンを再利用しても取りこぼさない。
		if (s.v.length > shown) {
			if (btn && btn.isConnected) btn.textContent = this.moreTxt(s.v.length - shown);
			else {
				btn = Vw.add(host, 'button', { class: 'cal-more', text: this.moreTxt(s.v.length - shown) });
				Vw.click(btn, () => {
					const cur = this.cap ? Math.min(s.v.length, this._exp.get(k) || this.cap) : s.v.length;
					this._exp.set(k, cur + Math.max(this.cap, 4) * 4);
					if (this.vl) this.vl.refresh(true); // v2.33 §60: 可変高さで枠の高さも再計算（窓内再作成）
					else this.fill(host, s, k); // v2.80 §121: 全消しではなく差分で展開する
					if (this.oE) this.oE(k);
				});
			}
			const rg = this._rng.get(k);
			if (rg) rg.more = btn;
		} else if (btn && btn.isConnected) {
			Vw.rm(btn);
			const rg = this._rng.get(k);
			if (rg) rg.more = null;
		}
	}
	_rowGeo(host) {
		// 行幾何の実測（1 行あたり個数 / 行高）。spacer 高は CSS の実寸に合わせないと項目がずれるため、
		// 付着済みのホストから測る。測れない場合は secPx と同じ導出値（ts+8 / ts+6）へ退避する。
		const ts = Math.max(24, this.ch - 24),
			wpx = Math.max(120, (this.box && this.box.clientWidth) || 320) - 10,
			fb = { per: Math.max(1, Math.floor(wpx / (ts + 6))), rowH: ts + 8, est: true };
		if (!host || !host.parentElement || !host.parentElement.isConnected) return this._geoC || fb;
		const th = host.children ? [...host.children].filter(e => e.classList && e.classList.contains('ir-thumb')) : [];
		if (th.length < 2) return this._geoC || fb;
		const r0 = th[0].getBoundingClientRect();
		let per = 1,
			rowH = 0;
		for (let i = 1; i < th.length; i++) {
			const r = th[i].getBoundingClientRect();
			if (Math.abs(r.top - r0.top) <= 2) per++;
			else {
				rowH = Math.round(r.top - r0.top);
				break;
			}
		}
		if (rowH < 8) return this._geoC || fb; // 1 行しか描画していない（行跨ぎを実測できない）
		this._geoC = { per: Math.max(1, per), rowH, wpx };
		return this._geoC;
	}
	needWin(rows, cover, empty) {
		// v2.60 §101: 窓化するのは「帯の外に ROW_MIN_OUT 行以上残る」節だけ。帯が節を覆ってしまう
		// （低い節・広いビューポート）場合は従来と同一の DOM のままにして、詰め直しのオーバヘッドを払う。
		// empty は節全体が帯外（上下どちらかへスクロールされている）の場合で、この時は常に窓化する。
		if (empty) return rows > 0;
		return rows - cover >= ROW_MIN_OUT;
	}
	rewindow() {
		// v2.60 §101: 付着済み節ごとに可視行窓を測り、窓が可視行を覆わなくなったら項目ホストを詰め直す。
		// winPass（スクロール 80ms スロットル）から呼ぶ。跨ぎ判定は「現窓が可視行を含むか」なので、
		// 1 行スクロール毎に再構築はしない（再構築は renderItem 実行＝<img> 実体化を伴うため）。
		if (this.dead || !this.virtR || this.md === 'list' || !this._hosts.size) return;
		const ih = window.innerHeight || (document.documentElement && document.documentElement.clientHeight) || 0;
		if (ih <= 0) return;
		for (const [k, host] of [...this._hosts]) {
			const sec = host.parentElement;
			if (!sec || !sec.isConnected) {
				this._hosts.delete(k);
				this._win.delete(k);
				continue;
			}
			const s = this.sec.find(x => x.u === k);
			if (!s || !s.v.length) continue;
			const shown = this.cap ? Math.min(s.v.length, this._exp.get(k) || this.cap) : s.v.length,
				g = this._rowGeo(host);
			const rows = Math.ceil(shown / g.per),
				sr = sec.getBoundingClientRect(),
				off = sec.scrollTop || 0,
				bt = Math.max(sr.top, 0) - ROW_PAD_PX, // 帯（上下に ROW_PAD_PX の余白）
				bb = Math.min(sr.bottom, ih) + ROW_PAD_PX,
				empty = bb <= bt, // 節ごと帯の外（この節の行は 1 度も映らない）
				vlo = Math.max(0, Math.floor((bt - sr.top + off) / g.rowH)),
				vhi = Math.min(rows - 1, Math.ceil((bb - sr.top + off) / g.rowH) - 1),
				cover = empty ? 0 : Math.max(0, vhi - vlo + 1),
				cur = this._win.get(k);
			if (!this.needWin(rows, cover, empty)) {
				if (this._win.delete(k)) this.fill(host, s, k); // 窓化不要へ戻す（全件展開）
				continue;
			}
			const w = empty ? (sr.top > ih ? { lo: 0, hi: -1 } : { lo: rows, hi: rows - 1 }) : { lo: vlo, hi: vhi };
			if (cur && cur.per === g.per && cur.rowH === g.rowH && cur.lo === w.lo && cur.hi === w.hi) continue; // 窓は変わっていない
			if (cur && cur.hi >= cur.lo && cur.lo <= w.lo && cur.hi >= w.hi) continue; // 現窓が新しい帯を覆っている（詰め直し不要）
			this._win.set(k, { lo: w.lo, hi: w.hi, per: g.per, rowH: g.rowH });
			this.fill(host, s, k);
		}
	}
	_mk(it) {
		// renderItem の実行（例外は Y.ef でログし当該項目のみスキップ）。ノードを返す
		try {
			const el = this.rI(it);
			return el && el.nodeType ? el : null;
		} catch (e) {
			ef(e, `CalView.renderItem(${it && it.ts})`);
			return null;
		}
	}
	rit(p, it) {
		const el = this._mk(it);
		if (el) p.appendChild(el);
	}
}

