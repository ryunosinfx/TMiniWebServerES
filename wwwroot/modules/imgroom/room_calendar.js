/**
 * @module wwwroot/modules/imgroom/room_calendar.js
 * @version 0.1.0
 * @see docs/img_room_spec.md §5.5（カレンダービュー）/ docs/impl_contracts.md room_calendar 節
 * RoomCalendar — CalView（ページ窓 CAL_WINDOW_PAGES）+ 項目レベルの自前窓制御（IO 不使用・
 * getBoundingClientRect で可視日セルの項目のみサムネイル DOM 生成、他は高さ THUMB_PX の
 * placeholder）。サムネイル objectURL は私有 SliceCache。窓外（スクロール/ページ窓）で
 * <img> 除去 + release。v2.59 §100: 窓判定はビューポート∩箱∩セクションの帯（箱高さ非拘束
 * レイアウトで box 矩形が全項目を覆い、画面外まで実体化していた問題を限定）。タグバッジも
 * 実体化時のみ生成。グレースケール + msg.offline.gray Badge。取得中 Progress は
 * クラス ir-prog + data-h10 で照合し、窓外でも Map に保持して再描画時反映。
 * collection / slices / transfer / img は注入依存（import しない）。
 */
import { Vw } from '../../Vw.js';
import { CalView } from '../cal_view.js';
import { ImgProc, SliceCache } from '../img_proc.js';
import { Progress, Badge, Toast } from '../widgets.js';
import { I18N } from '../i18n.js';
import { CFG } from './ir_const.js';

const PROG_CLS = 'ir-prog'; // 取得中サムネイルのクラス（onProgress 照合用）
const GRAY_CLS = 'ir-gray'; // §5.5 全保持者不参加（allDeparted）
const MODES = ['day', 'week', 'month']; // v2.24 §51: list はこれとは別のトグル（CalView の 4 番目モード）
const LIST_ROW_H = 96; // list 行高さ（CSS .ir-lrow と一致）
const LIST_TH_H = 84; // list サムネイル一辺（CSS .ir-lth と一致）
const USER_PRIO = 10; // ユーザー操作 prio（自動同期=0 より高、§8.6）
const WIN_PAD_PX = 96; // 窓の先読み/後読み余白（スクロール対策）
const WIN_REL_PX = 1400; // v2.80 §121: 解除側の余白（生成側より広くして帯端の作り直しを防ぐ）
const PASS_MS = 80; // 窓再評価のスロットル

export class RoomCalendar {
	// v2.24 §51: リスト列（表示順固定: サムネイル・画像名・投稿者・投稿日・タグ・ハッシュ値）
	static LIST_KEYS = ['th', 'nm', 'uid', 'dt', 'tg', 'hs'];
	static LIST_DEF = { th: 1, nm: 1, uid: 1, dt: 1, tg: 1, hs: 1 };
	/**
	 * new RoomCalendar({ parent, cfg, collection, slices, transfer, img })
	 * slices: SheetRoom.slicesOf(uid, idx) -> Promise<Blob[]>
	 * transfer: fetch({h10,holders,prio}) / onProgress(h10,n,m) / cancel(h10)
	 * img: 任意。bodyOf(h10)->Promise<Blob|null>（thumb 索引なし項目の遅延生成用）
	 * onBody: 設定可。fn(h10, blob) — サムネイルクリックで fetchBody 成功時に呼ぶ（ビューアは呼び出し側）
	 */
	constructor({ parent, cfg, collection, slices, transfer, img, keep, afterBody, onCfg, onCfgDlg } = {}) { // v2.24 §51: onCfg/onCfgDlg 追加
		this.cfg = { ...CFG, ...(cfg || {}) };
		this.col = collection || null;
		this.sl = slices || null;
		this.tr = transfer || null;
		this.keep = keep === true; // v2.13 §40: 取得保持（ローカル優先+取得後 afterBody）
		this.afterBody = typeof afterBody === 'function' ? afterBody : null;
		this.img = img || null;
		this.dead = false;
		this.onBody = null;

		this.items = []; // 生 items（setItems で差し替え）
		this.md = 'month'; // 既定: 月
		// v2.24 §51: 表示トグル（ブラウザ保存・全部屋共通の cfg から復元）
		this.listOn = this.cfg.LIST_VIEW === true;
		this.badgeOn = this.cfg.TAG_BADGES === true;
		this.cols = { ...RoomCalendar.LIST_DEF, ...(this.cfg.LIST_COLS || {}) };
		this.onCfg = typeof onCfg === 'function' ? onCfg : null;
		this.onCfgDlg = typeof onCfgDlg === 'function' ? onCfgDlg : null;
		this.progs = new Map(); // h10 -> ratio(0..1)。窓外でも保持し再描画時反映
		this.mounts = new Map(); // mount id -> wrap el（renderItem で生成済みの窓内項目）
		this.seq = 0;
		this.sc = new SliceCache(); // サムネイル専用 objectURL キャッシュ
		this.wanted = new Set(); // 現在望まれている objectURL key（非同期解決の取り違え防止）
		this.fetches = new Map(); // h10 -> Promise（多重 fetch 防止）
		this._gen = 0; // v2.70 §111: 描画世代。ユーザー操作で進み、古い世代の解像作業は途中放棄
		this._pt = 0; // schedulePass のスロットルタイマ
		this._bx = null; // CalView のスクロールコンテナ（reb で差し替わる）
		this._sf = null; // scroll リスナ（removeEventListener 用）

		// transfer.onProgress は他実装と共有のため前ハンドラをチェーンして保持
		this._prevProg = this.tr ? this.tr.onProgress : null;
		if (this.tr) this.tr.onProgress = (h10, n, m) => {
			this.setProg(h10, n, m);
			if (typeof this._prevProg === 'function') this._prevProg(h10, n, m);
		};

		this.root = Vw.div(parent, { class: 'ir-roomcal' });
		this._tpx = this.cfg.THUMB_PX; // v1.6 §20: 表示サイズ（setThumbPx で変更可）
		this.bar = Vw.div(this.root, { class: 'ir-calbar' });
		this._modeBtns = new Map();
		this._onMode = []; // v2.52 §92: onModeRequest の購読者（複数可・cal 再生成でリセット）
		for (const m of MODES) {
			const b = Vw.btn(this.bar, { class: 'ir-calmode', type: 'button' });
			b.textContent = I18N.t(`btn.cal.${m}`);
			Vw.click(b, () => {
				this.setMode(m);
				for (const f of this._onMode) f(m); // v2.52 §92: モード変更の購読点（onModeRequest）
			});
			this._modeBtns.set(m, b);
		}
		// v2.18 §45: カレンダーピックアップ（画像のある任意の日へ、見出し行を最上段に）
		this.pickBtn = Vw.btn(this.bar, { class: 'ir-cpick', type: 'button' }); // modeTabsBottom の ir-calmode 個数検査を壊さないよう別クラス
		Vw.sT(this.pickBtn, '\ud83d\udcc5 ' + I18N.t('btn.cal.pick'));
		Vw.click(this.pickBtn, () => this.pickPanel());
		// v2.24 §51: トグルスイッチ（リスト表示/タグバッジ）と表示設定ボタン
		this.swL = this._mkSwitch('btn.list', this.listOn, v => {
			this.setListMode(v);
			if (this.onCfg) this.onCfg('LIST_VIEW', v);
		});
		this.swT = this._mkSwitch('btn.badge', this.badgeOn, v => {
			this.setBadge(v);
			if (this.onCfg) this.onCfg('TAG_BADGES', v);
		});
		this.cfgBtn = Vw.btn(this.bar, { class: 'ir-vcfg', type: 'button' });
		Vw.sT(this.cfgBtn, '\ud83d\udc41 ' + I18N.t('btn.vcfg'));
		Vw.click(this.cfgBtn, () => {
			if (this.onCfgDlg) this.onCfgDlg();
		});
		if (this.listOn) Vw.tC(this.bar, 'ir-lhide', true);
		this.calBox = Vw.div(this.root, { class: 'ir-calbox' });
		this.mkCal();
		// 言語切替（I18N.onChange は RoomApp 等の所有者。グローバル上書きせず
		// 再ラベル+refresh は呼び出し側から refresh()/再構築で反映してもらう）
	}

	mkCal() {
		// CalView: 時刻降順ページ窓（月=1 月/週=1 週/日=1 日）。renderItem は窓内項目のみ呼ばれる
		this.cal = new CalView({
			parent: this.calBox,
			mode: this.listOn ? 'list' : this.md, // v2.24 §51
			headNote: () => this.colNote(),
			lrowH: LIST_ROW_H,
			items: this.view(),
			winPages: this.cfg.CAL_WINDOW_PAGES,
			cellPx: this.cfg.THUMB_PX + 24,
			cellCap: this.cfg.CELL_CAP, // v1.5 §19: セル/日表示上限（超大規模で DOM 定数化）
			virtRows: this.cfg.CAL_VIRT_ROWS !== false, // v2.60 §101: 節内の行窓（可視行以外のスロットは行 spacer で代替）
			moreText: n => I18N.t('lbl.cal.more', { n }),
			onExpand: () => this.schedulePass(),
			onScroll: () => this.schedulePass(), // v1.6 §20: 月セル/日リストの内部スクロールでも実体化
			renderItem: it => this.renderItem(it),
			onPage: () => { this.bindScroll(); this.schedulePass(); },
		});
		this.bindScroll();
	}

	view() {
		// items → CalView 用（ゴミ箱除く・ts 正規化: 不正時刻は最終受信時刻/最終 resort で補正し警告）
		const out = [];
		for (const it of this.items) {
			if (!it || !it.h10 || it.trashed) continue;
			const m = it.meta || {};
			let ts = Number(m.ts);
			if (!Number.isFinite(ts) || ts <= 0) {
				ts = Number(it.rcv || m.g || 0) || Date.now();
				console.warn('RoomCalendar: 不正 ts を最終受信時刻で補正', it.h10);
			}
			out.push({ ...it, ts });
		}
		return out;
	}

	pickPanel() {
		// 画像のある日の一覧パネル（トグル）。日を選択 → 現在の表示モードの該当セクションを見出し最上段へ
		if (this.dead) return;
		if (this._pk) {
			Vw.rm(this._pk);
			this._pk = null;
			return;
		}
		const p = Vw.add(this.bar, 'div', { class: 'ir-pick' }),
			days = this.cal ? this.cal.daysWith() : [];
		Vw.add(p, 'div', { class: 'ir-mut' }).textContent = I18N.t('lbl.cal.pick');
		if (!days.length) Vw.add(p, 'div', { class: 'ir-mut' }).textContent = I18N.t('msg.cal.pick.none');
		const list = Vw.div(p, { class: 'ir-picklist' });
		const dt = k => {
			const d = new Date(k),
				n = x => (x < 10 ? `0${x}` : `${x}`);
			return `${d.getFullYear()}/${n(d.getMonth() + 1)}/${n(d.getDate())}`;
		};
		for (const { k, c } of days) {
			const b = Vw.btn(list, { class: 'ir-pickday', type: 'button' });
			Vw.sT(b, `${dt(k)} (${c})`);
			b.dataset.k = String(k); // 候補の日键（テスト/診断用）
			Vw.click(b, () => {
				Vw.rm(p);
				this._pk = null;
				if (this.cal) {
					this.cal.jumpToDay(k);
					this.schedulePass();
				}
			});
		}
		this._pk = p;
		Vw.ael(document, 'pointerdown', e => { // 外側タップで閉じる（次回描画分は 1 回限り）
			if (this.dead || !this._pk) return;
			if (!this._pk.contains(e.target) && e.target !== this.pickBtn) {
				Vw.rm(this._pk);
				this._pk = null;
			}
		}, { once: true });
	}

	setItems(items) {
		if (this.dead) return;
		this.items = Array.isArray(items) ? items : [];
		if (this.cal) {
			const v = this.view();
			// v2.54 §95: 構造不変（モード+单元+单元内の h10 列）の setItems＝サムネイル確認結果の
			// 反映など。表示済み el とスクロール位置は作り直さず、CalView は項目だけ差し替える
			// （soft 経路）。ここでは添付源が変わったコマの .ir-thumb 内側だけを更新する。
			// el と項目が対応しない／soft 不可なら従来再構築（作り直し）へ退避する。
			if (this.cal.setItems(v, true) && this._softSync(v)) this.cal.setItems(v);
			else this._gen++; // v2.70 §111: 作り直し＝モード・項目構成が変わったので古い世代のデコードは放棄する
		}
		this.bindScroll();
		this.schedulePass();
	}
	_srcKey(it) {
		// buildThumb が使う objectURL キー（シート切抜 irc:uid.idx.cell / 本体生成 irb:h10）。
		// 添付源の比較はここを単一の定義元にする（§95）
		const t = it && it.thumb;
		if (t && t.uid != null && t.idx != null && t.cell != null && this.sl && typeof this.sl.slicesOf === 'function') return `irc:${t.uid}.${t.idx}.${t.cell}`;
		return `irb:${it && it.h10}`;
	}
	dropSlices(uid, idx) {
		// v2.54 §95: 相手シート（uid.idx）の再交換でスライス内容が変わった場合の無効化。
		// soft 反映では el を保持するため、従来（窓外化時の releaseThumb）に暗黙的だった
		// data:URL の取り下げをこの手で行わないと古いサムネイル残りになる
		this._gen++; // v2.70 §111: シートの中身が変わったので、古い切出しの続きは走らせない
		const pre = `irc:${uid}.${idx === undefined ? '' : idx + '.'}`; // v2.71 §112: idx 省略でその参加者の全スライス
		for (const el of this.mounts.values()) {
			const t = el._irc ? el : el.querySelector ? el.querySelector('.ir-thumb') : null;
			if (t && t._irc && t._irc.key && String(t._irc.key).startsWith(pre)) this.releaseThumb(t);
		}
		for (const k of [...this.sc.urls.keys()]) if (String(k).startsWith(pre)) this.sc.release(k);
		this.schedulePass();
	}
	_softSync(list) {
		// 戻り値 true=el と項目が対応せず（同じ位置で中身が違う）→ 呼び手は通常再構築へ退避。
		// 表示済み el は保持し、添付源が変わったコマだけ内側（<img>/objectURL）を開放して
		// winPass に再実体化させる。grey/badge/progress は新しい項目で塗り直す。
		// list は view() 正規化済み（ts 補正込み）の項目列をそのまま渡す（renderItem と同一形式）
		const byH = new Map();
		for (const it of list || []) if (it && it.h10) byH.set(it.h10, it);
		for (const el of this.mounts.values()) {
			if (!el.isConnected) continue; // 窓外 DOM は winPass が回収
			const t = el._irc ? el : el.querySelector ? el.querySelector('.ir-thumb') : null; // v2.24 §51: list は行→内側サムネイル
			if (!t || !t._irc) continue;
			const r = t._irc,
				nw = byH.get(r.it && r.it.h10);
			if (!nw) return true;
			r.it = nw; // 新項目オブジェクトへ差し替え（添付索引・meta 更新を反映）
			if (r.built && r.key !== this._srcKey(nw)) this.releaseThumb(t); // 添付源が変わったコマだけ
			this.paintGray(t);
			if (this.badgeOn) this.paintBadges(t);
			this.paintProg(t);
		}
		return false;
	}

	setMode(m) {
		if (this.dead || !MODES.includes(m)) return;
		if (this.listOn) { // v2.24 §51: 日/週/月選択はリストモード解除（スイッチ連動・保存）
			this.listOn = false;
			if (this.swL) this.swL.checked = false;
			Vw.tC(this.bar, 'ir-lhide', false);
			if (this.onCfg) this.onCfg('LIST_VIEW', false);
		}
		this.md = m;
		for (const [k, b] of this._modeBtns) Vw.tC(b, 'on', k === m); // .ir-calmode.on（CSS）
		this._gen++; // v2.70 §111: 日/週/月の切替は画面構成が変わる。前の生成途中分は放棄して描き直す
		if (this.cal) this.cal.setMode(m);
		this.bindScroll();
		this.schedulePass();
	}

	setThumbPx(v) {
		// v1.6 §20: 表示サムネイルサイズ切替。CalView を cellPx 込みで再構築（シート/交換基準 128 は不変、CSS 変数で縮小表示）
		if (this.dead || !(v > 0) || v === this._tpx) {
			this._tpx = v;
			return;
		}
		this._tpx = v;
		this._gen++; // v2.70 §111: サムネサイズ変更も同様に中断→再描画
		this.cfg.THUMB_PX = v;
		if (this.cal) {
			this.cal.destroy();
			this.cal = null;
		}
		this.mounts.clear(); // 旧ページ DOM は除去済（スライス cache は h10 単位で保持、buildThumb が再利用）
		this.mkCal();
		this.bindScroll();
		this.schedulePass();
	}

	refresh() {
		if (this.dead) return;
		if (this.cal) this.cal.refresh();
		for (const t of this._thumbsOf()) { this.paintGray(t); this.paintProg(t); } // v2.24 §51: list 行は内側サムネイルへ
		this.schedulePass();
	}

	// v2.52 §92: モードタブクリックの購読 API（ボタン element への外部直配線の代わりに公式口）
	onModeRequest(fn) {
		if (typeof fn === 'function') this._onMode.push(fn); // 購読は複数列挙（永続化とテスト/再描画が共存）
	}

	destroy() {
		if (this.dead) return;
		this.dead = true;
		if (this._pt) { clearTimeout(this._pt); this._pt = 0; }
		if (this._bx && this._sf) this._bx.removeEventListener('scroll', this._sf);
		if (this._sf) window.removeEventListener('scroll', this._sf);
		this._bx = null; this._sf = null;
		if (this.tr) {
			for (const h10 of this.fetches.keys()) { try { this.tr.cancel(h10); } catch (e) { /* 済完了分は無視 */ } }
			this.tr.onProgress = this._prevProg;
		}
		this.fetches.clear();
		if (this.cal) this.cal.destroy();
		this.cal = null;
		this.sc.releaseAll();
		this.wanted.clear();
		this.mounts.clear();
		this.progs.clear();
		Vw.rm(this.root);
	}

	// ---- 項目レベル窓（IntersectionObserver 不使用・自前 rect 計算） ----
	bindScroll() {
		if (this.dead) return;
		const box = this.cal && this.cal.box;
		if (!box || box === this._bx) return;
		if (this._bx && this._sf) this._bx.removeEventListener('scroll', this._sf);
		this._bx = box;
		this._sf = () => this.schedulePass();
		box.addEventListener('scroll', this._sf, { passive: true });
		// v1.5 §19: 箱高さ非拘束レイアウト（ページ自体がスクロール）でも窓実体化を追従させる
		window.addEventListener('scroll', this._sf, { passive: true });
	}

	schedulePass(delay) {
		if (this.dead || this._pt) return;
		// v2.70 §111: 予算で扱い切れなかった分は短い遅延で続行する（既定は従来の 80 ms）
		this._pt = setTimeout(() => {
			this._pt = 0;
			this.winPass();
		}, typeof delay === 'number' ? delay : PASS_MS);
	}

	winPass() {
		// 窓内マウントを舐め、**ビューポートに実際に交わるものだけ**サムネイル実体化、
		// 窓外は placeholder div（高さ THUMB_PX）へ格下げ + objectURL release + バッジ除去。
		// ページ窓外で CalView/VirtList が除去した DOM（isConnected=false）もここで回収。
		if (this.dead) return;
		const box = this._bx;
		if (!box) return;
		// v2.59 §100: 実体化判定を「ビューポート ∩ 箱」の帯へ絞り込む。§19 の箱高さ非拘束レイアウトでは
		// box 矩形が部屋全体（10 万件で実測 6.4 万 px）を覆うため、ページ窓内のスロットが全て「可視」判定に
		// なり、画面外の <img>・デコード済み bitmap・objectURL を抱えていた（10 万件/day 展開で実体化 305）。
		// セクションは overflowY:auto で独立スクロールしうるため、上下端はセクション矩形でも絞る（cache 走査）。
		// v2.60 §101: 節内のスロット窓（CalView.rewindow）を先に進める。詰め直された行の項目は
		// isConnected=false で mounts から回収され、新しい可視行だけが下の帯判定で実体化する。
		if (this.cal && typeof this.cal.rewindow === 'function') this.cal.rewindow();
		// v2.70 §111: 実体化は 1 パス THUMB_PASS_MS（既定 6 ms）まで。扱い切れなかった分は
		// 次のパスへ回す（スマホでスクロール・タップがサムネイル生成に詰まりめないため）
		const t0 = Date.now(),
			bud = this.cfg.THUMB_PASS_MS || 6;
		let over = false, // v2.70 §111: 予算超過フラグ
			late = false; // v2.70 §111: 再試行予約待ちのコマがある
		// v2.80 §121: 解除の余白は生成の余白より広くする（ヒステリシス）。同じ余白だと帯の端に
		// 居るサムネイルがスクロールのたびに <img> を捨てて作り直しになり、スマホでチラつく。
		const rel = Math.max(WIN_PAD_PX, Math.min(this.cfg.THUMB_REL_PX || WIN_REL_PX, Math.max(1200, 2 * (window.innerHeight || 0)))),
			bb = box.getBoundingClientRect(),
			ih = window.innerHeight || (document.documentElement && document.documentElement.clientHeight) || 0,
			legacy = ih <= 0, // 寸法が取れない環境（headless 例外）では従来の箱矩形に退避
			vt = legacy ? bb.top : Math.max(bb.top, 0),
			vb = legacy ? bb.bottom : Math.min(bb.bottom, ih),
			srs = this._srs || (this._srs = new Map());
		srs.clear();
		for (const [id, el] of this.mounts) {
			// v2.24 §51: list ではマウント＝行。内側の .ir-thumb（_irc 保持）を実体化/解放する
			const tEl = el._irc ? el : el.querySelector ? el.querySelector('.ir-thumb') : null;
			if (!el.isConnected) {
				if (tEl && tEl._irc) this.releaseThumb(tEl);
				this.mounts.delete(id);
				continue;
			}
			if (!tEl || !tEl._irc) continue;
			const r = tEl.getBoundingClientRect(),
				sec = tEl.closest ? tEl.closest('.cal-sec') : null;
			let sr = sec ? srs.get(sec) : null;
			if (sec && sr === undefined) {
				sr = sec.getBoundingClientRect();
				srs.set(sec, sr);
			}
			const t = sr ? Math.max(vt, sr.top) : vt,
				b = sr ? Math.min(vb, sr.bottom) : vb;
			if (r.bottom > t - WIN_PAD_PX && r.top < b + WIN_PAD_PX) {
				if (over) continue; // v2.70 §111: 予算を超えた分は次のパスで実体化する
				if (r.retryAt && r.retryAt > Date.now()) {
					late = true;
					continue; // 未取得の再試行時刻まで待って埋める
				}
				this.buildThumb(tEl);
				if (Date.now() - t0 > bud) over = true;
			} else if (r.bottom < t - rel || r.top > b + rel) this.releaseThumb(tEl); // §121: 帯から十分出て初めて解除
		}
		if (over) this.schedulePass(16);
		else if (late) this.schedulePass(2000);
	}

	renderItem(it) {
		if (this.listOn) return this.renderListRow(it); // v2.24 §51: リスト行
		// CalView のページ窓内項目のみ呼ばれる。placeholder div（THUMB_PX 高）を返し、
		// winPass が可視項目だけ img を実体化する。
		const el = Vw.div(null, { class: 'ir-thumb', 'data-h10': it.h10 }); // 寸法は --ir-thumb（room_app が設定値から注入）
		el._irc = { it, key: null, img: null, prog: null, badge: null, built: false };
		this.mounts.set(++this.seq, el);
		this.paintGray(el);
		this.paintProg(el);
		Vw.click(el, () => {
			// 画像クリック→fetchBody→Blob 返却（objectURL・ビューアは呼び出し側。onBody に橋渡し）
			this.fetchBody(it.h10).then(b => { if (b && typeof this.onBody === 'function') this.onBody(it.h10, b); });
		});
		if (this.badgeOn) this.paintBadges(el); // v2.24 §51: サムネイル下のタグバッジ
		this.schedulePass();
		return el;
	}

	// ---- v2.24 §51: リスト表示モード（画像のみモードとは別のトグル）----
	setListMode(on) {
		on = !!on;
		if (this.dead || on === !!this.listOn) return;
		this.listOn = on;
		if (this.swL) this.swL.checked = on;
		Vw.tC(this.bar, 'ir-lhide', on); // リスト中は日/週/月・ピックアップを隠す
		if (this.cal) this.cal.setMode(on ? 'list' : this.md);
		for (const [k, b] of this._modeBtns) Vw.tC(b, 'on', !on && k === this.md);
		this.bindScroll();
		this.schedulePass();
	}
	setBadge(on) {
		on = !!on;
		if (this.dead || on === !!this.badgeOn) return;
		this.badgeOn = on;
		if (this.swT) this.swT.checked = on;
		for (const t of this._thumbsOf()) this.paintBadges(t); // v2.24 §51: list 行でも内側サムネイル
		this.schedulePass();
	}
	setCols(cols) {
		this.cols = { ...RoomCalendar.LIST_DEF, ...(cols || {}) };
		if (this.dead) return;
		if (this.listOn && this.cal) {
			this.cal.setItems(this.view()); // 行 DOM 再構築（新しい列構成で renderItem 再実行）
			this.bindScroll();
			this.schedulePass();
		}
	}
	// v2.24 §51: mounts（list では行）から _irc を持つサムネイル要素を解決
	_thumbsOf() {
		const out = [];
		for (const el of this.mounts.values()) {
			if (!el.isConnected) continue;
			const t = el._irc ? el : el.querySelector ? el.querySelector('.ir-thumb') : null;
			if (t && t._irc) out.push(t);
		}
		return out;
	}
	listCols() {
		const c = this.cols || RoomCalendar.LIST_DEF;
		return RoomCalendar.LIST_KEYS.filter(k => c[k] !== 0 && c[k] !== false);
	}
	colNote() {
		return this.listCols().map(k => I18N.t('col.' + k)).join(' ');
	}
	paintBadges(el) {
		const r = el._irc;
		if (!r) return;
		if (r.tgEl) {
			Vw.rm(r.tgEl);
			r.tgEl = null;
		}
		if (!this.badgeOn) return;
		if (!r.built) return; // v2.59 §100: 未実体化（可視帯外）のバッジは作らない（上の除去で窓外解除も兼用）
		const tg = r.it.tg || (r.it.meta && r.it.meta.tg) || [];
		if (!tg.length) return;
		const ln = Vw.add(el, 'div', { class: 'ir-tgline' });
		for (const g of tg.slice(0, 4)) {
			const b = Vw.add(ln, 'span', { class: 'ir-tgb', text: g });
			b.title = g;
		}
		if (tg.length > 4) Vw.add(ln, 'span', { class: 'ir-tgb', text: '+' + (tg.length - 4) });
		r.tgEl = ln;
	}
	renderListRow(it) {
		const row = Vw.div(null, { class: 'ir-lrow', 'data-h10': it.h10, 'data-ts': String(it.ts || 0) });
		const m = it.meta || {},
			cols = this.listCols();
		if (cols.includes('th')) {
			const th = Vw.add(row, 'div', { class: 'ir-thumb ir-lth', 'data-h10': it.h10 });
			th._irc = { it, key: null, img: null, prog: null, badge: null, built: false, tgEl: null };
			Vw.sS(th, { width: `${LIST_TH_H}px`, height: `${LIST_TH_H}px` });
			Vw.click(th, () => {
				this.fetchBody(it.h10).then(b => {
					if (b && typeof this.onBody === 'function') this.onBody(it.h10, b);
				});
			});
			this.paintGray(th);
			this.paintProg(th);
		}
		if (cols.includes('nm')) {
			const nm = it.nmP || '',
				e = Vw.add(row, 'span', { class: 'ir-lcell ir-lc-nm', text: nm });
			e.title = nm;
		}
		if (cols.includes('uid')) {
			const uc = Vw.add(row, 'span', { class: 'ir-lcell ir-lc-uid', text: String(it.uid || m.u || '') });
			if (it.mine) Vw.add(uc, 'span', { class: 'ir-lme', text: I18N.t('lbl.me') }); // v2.25: 投稿者が自分の表記
		}
		if (cols.includes('dt')) {
			const t0 = Number(it.ts) || Number(m.ts) || 0,
				d = new Date(t0),
				nn = x => (x < 10 ? `0${x}` : `${x}`),
				e = Vw.add(row, 'span', { class: 'ir-lcell ir-lc-dt', text: t0 ? `${nn(d.getHours())}:${nn(d.getMinutes())}:${nn(d.getSeconds())}` : '—' });
			e.title = t0 ? String(t0) : '';
		}
		if (cols.includes('tg')) {
			const e = Vw.add(row, 'div', { class: 'ir-lcell ir-lc-tg' });
			for (const g of (it.tg || m.tg || []).slice(0, 8)) Vw.add(e, 'span', { class: 'ir-tgl', text: g });
		}
		if (cols.includes('hs')) {
			const h = String(it.h10 || ''),
				e = Vw.add(row, 'span', { class: 'ir-lcell ir-lc-hs', text: h });
			e.title = h;
		}
		this.mounts.set(++this.seq, row);
		this.schedulePass();
		return row;
	}
	_mkSwitch(key, val, cb) {
		const lb = Vw.add(this.bar, 'label', { class: 'ir-sw' }),
			i = Vw.ipt(lb, { type: 'checkbox' });
		i.checked = !!val;
		i.dataset.sw = key;
		Vw.add(lb, 'span', { class: 'ir-swtrack' });
		Vw.add(lb, 'span', { class: 'ir-swtxt' }).textContent = I18N.t(key);
		Vw.ael(i, 'change', () => cb(i.checked));
		return i;
	}

	buildThumb(el) {
		const r = el._irc;
		if (r.built) return;
		r.built = true;
		const g = this._gen || 0; // v2.70 §111: この実体化の世代。窓外解除（releaseThumb）や再構築で -1／進んだ世代になると作業を放棄する
		r.gen = g;
		r.retryAt = 0;
		const stale = () => this.dead || r.gen !== g || !r.built || !el.isConnected;
		if (this.badgeOn) this.paintBadges(el); // v2.59 §100: タグバッジ（.ir-tgline + 最大 5 子）も可視帯のみで生成
		const t = r.it.thumb;
		if (t && t.uid != null && t.idx != null && t.cell != null && this.sl && typeof this.sl.slicesOf === 'function') {
			const key = this._srcKey(r.it); // irc:uid.idx.cell（§95: _softSync と同一定義）
			const url = this.sc.get(key);
			if (url) { this.setSrc(el, url, key); return; }
			this.wanted.add(key);
			Promise.resolve(this.sl.slicesOf(t.uid, t.idx, { stop: stale })).then(async blobs => {
				if (stale()) {
					this.wanted.delete(key);
					return;
				}
				const b = blobs && blobs[t.cell];
				if (b) {
					this.wanted.add(key);
					this.setSrc(el, await this.sc.set(key, b), key);
					return;
				}
				// v2.70 §111: シート未着・分解中断で [] が返ったコマは **空白固定にしない**。
				// built を戻して 4 秒後に再試行する（M→T→S の到着順や世代変更で取りこぼしても
				// 自力で埋まる。従来の救済は sheets イベントと soft 反映頼みだった）
				r.built = false;
				r.retryAt = Date.now() + 4000;
				this.wanted.delete(key);
			}).catch(() => { /* 空白のまま（再試行予約には入れない） */ });
		} else {
			this.genFromBody(el); // thumb 索引なし: body から ImgProc.thumb 遅延生成
		}
	}

	async genFromBody(el) {
		// img.bodyOf（注入）で本体 Blob が取れる場合のみ遅延生成。取れなければ空白 placeholder
		const r = el._irc;
		const g = this._gen || 0;
		r.gen = g;
		const stale = () => this.dead || r.gen !== g || !r.built || !el.isConnected;
		const key = `irb:${r.it.h10}`;
		try {
			if (!this.img || typeof this.img.bodyOf !== 'function') return;
			// v2.70 §111: 同じ h10 の生成を繰り返さない（①表示 cache、②部屋単位の 128px thumb を流用）
			const cu = this.sc.get(key);
			if (cu) {
				this.wanted.add(key);
				this.setSrc(el, cu, key);
				return;
			}
			if (this.sl && typeof this.sl.thumbOf === 'function') {
				const tb0 = await this.sl.thumbOf(r.it.h10);
				if (tb0) {
					if (stale()) return;
					this.wanted.add(key);
					this.setSrc(el, await this.sc.set(key, tb0), key);
					return;
				}
			}
			if (stale()) return;
			const body = await this.img.bodyOf(r.it.h10);
			if (stale()) return;
			const tb = body && await ImgProc.thumb(body, this.cfg.THUMB_BASE_PX || 128); // v1.6 §20: 基準 128 で生成し表示は --ir-thumb で縮小
			if (stale() || !tb) return;
			if (this.sl && typeof this.sl.setThumb === 'function') this.sl.setThumb(r.it.h10, tb); // 次回とシート再構築で使い回す
			this.wanted.add(key);
			this.setSrc(el, await this.sc.set(key, tb), key);
		} catch (e) { /* 空白のまま */ }
	}

	setSrc(el, url, key) {
		const r = el._irc;
		r.key = key;
		if (r.img) r.img.setAttribute('src', url);
		else r.img = Vw.add(el, 'img', { src: url, alt: '' }); // 寸法は .ir-thumb img
	}

	releaseThumb(el) {
		// <img> 除去 + objectURL revoke（窓外）。placeholder 化
		const r = el._irc;
		if (r.tgEl) {
			Vw.rm(r.tgEl); // v2.59 §100: バッジも実体化対象。可視帯外へ出たら DOM を戻す
			r.tgEl = null;
		}
		if (!r.built && !r.img && !r.key) return;
		r.built = false;
		r.gen = -1;
		r.retryAt = 0; // v2.70 §111: 窓外＝ユーザーがそこを見なくなった。走っているデコード／スライスは捨てる
		if (r.img) { Vw.rm(r.img); r.img = null; }
		if (r.key) { this.wanted.delete(r.key); this.sc.release(r.key); r.key = null; }
	}

	// ---- グレースケール + Badge（§5.5） ----
	paintGray(el) {
		const r = el._irc;
		if (r.badge) { Vw.rm(r.badge); r.badge = null; }
		el.classList.remove(GRAY_CLS); // filter: grayscale は .ir-gray（CSS）
		const ho = this.col && typeof this.col.holdersOf === 'function' ? this.col.holdersOf(r.it.h10) : null;
		if (ho && ho.allDeparted) {
			el.classList.add(GRAY_CLS);
			r.badge = Badge(el, 'ir-badge-off ir-graybadge', I18N.t('msg.offline.gray'));
		}
	}

	// ---- 取得インジケーター（Progress: 当該サムネイルの下。クラス ir-prog + data-h10） ----
	setProg(h10, n, m) {
		const total = Number(m) || 0;
		const ratio = total ? Math.max(0, Math.min(1, (Number(n) || 0) / total)) : 0;
		this.progs.set(h10, ratio); // 窓外でも Map に保持
		for (const t of this._thumbsOf()) if (t._irc.it.h10 === h10) this.paintProg(t); // v2.24 §51: list 行対応
	}

	clearProg(h10) {
		this.progs.delete(h10);
		for (const t of this._thumbsOf()) if (t._irc.it.h10 === h10) { // v2.24 §51: list 行対応
			t.classList.remove(PROG_CLS);
			if (t._irc.prog) { Vw.rm(t._irc.prog.el); t._irc.prog = null; }
		}
	}

	paintProg(el) {
		const r = el._irc;
		const ratio = this.progs.get(r.it.h10);
		if (typeof ratio !== 'number') {
			el.classList.remove(PROG_CLS);
			if (r.prog) { Vw.rm(r.prog.el); r.prog = null; }
			return;
		}
		el.classList.add(PROG_CLS); // data-h10 は renderItem 生成時 att
		if (!r.prog) {
			r.prog = Progress({ parent: el });
			Vw.aC(r.prog.el, 'ir-progbar');
		}
		r.prog.set(ratio);
	}

	// ---- 本体取得（ユーザー操作 prio。objectURL・ビューアは呼び出し側） ----
	fetchBody(h10) {
		if (this.dead || !h10) return Promise.resolve(null);
		const run = async () => {
			if (this.keep && this.img && typeof this.img.bodyOf === 'function') { // v2.13 §40: 保持済みは転送せずローカルから（全保持者不参加でも表示可）
				const b1 = await this.img.bodyOf(h10);
				if (b1) {
					if (this.afterBody) Promise.resolve(this.afterBody(h10, null)).catch(() => {}); // v2.14 §41: 自動保存済みの本文も manifest 採用（表示を遅延させない）
					return b1;
				}
			}
			// v2.58 §99: 本体が bodies/<h10> に存在すればモード共通で取得済み扱い（transfer を通さない）。
			// ビューア自動保存・一括 DL・同期モードの自動取得で残った分が再取得される経路を塞ぐ（spec §9.9/§9.4）
			if (this.img && typeof this.img.bodyOf === 'function') {
				const bL = await this.img.bodyOf(h10);
				if (bL) {
					if (this.afterBody) Promise.resolve(this.afterBody(h10, null)).catch(() => {});
					return bL;
				}
			}
			if (this.online && !this.online()) { // v2.21 §48: 接続断 — 画像は OPFS 実在分のみ表示（転送経路に行かない。メッセージ表示は現状のまま）
				if (this.img && typeof this.img.bodyOf === 'function') {
					const bl = await this.img.bodyOf(h10);
					if (bl) return bl;
				}
				if (!this.dead) Toast(I18N.t('msg.fetch.fail'));
				return null;
			}
			const ho = this.col && typeof this.col.holdersOf === 'function' ? this.col.holdersOf(h10) : null;
			if (ho && ho.allDeparted) { // 全保持者不参加: 取得不能（§5.5/§12）
				if (!this.dead) Toast(I18N.t('msg.offline.gray'));
				return null;
			}
			// v1.3.1 perf: 自タブの自宛エコーは session で無視されるため自画像の P2P 取得は永久に
			// REQ_TIMEOUT（作成者が自分の画像を開けないバグ）。自が保持者はローカル store から直接返す
			// （r マージ等で本体未保持なら null → 下の transfer 経路へフォールバック）。低スペック機でも即時。
			if (ho && ho.uids && this.col && ho.uids.includes(this.col.uid) && this.img && typeof this.img.bodyOf === 'function') {
				const b0 = await this.img.bodyOf(h10);
				if (b0) return b0;
			}
			if (!this.tr || typeof this.tr.fetch !== 'function') {
				if (!this.dead) Toast(I18N.t('msg.fetch.fail'));
				return null;
			}
			this.setProg(h10, 0, 1);
			try {
				const ab = await this.tr.fetch({ h10, holders: ho && ho.uids ? ho.uids.filter(u => u !== (this.col && this.col.uid)) : [], prio: USER_PRIO }); // v2.58 §99: 自己宛は session が echo を無視するため除く（STALL 回避）
				this.clearProg(h10);
				if (this.dead) return null;
				if (!ab) { Toast(I18N.t('msg.fetch.fail')); return null; } // 失敗: null + Toast
				if (this.keep && this.afterBody) await Promise.resolve(this.afterBody(h10, ab)).catch(() => {}); // v2.13 §40: 永続化+manifest 採用（失敗は注入側でログ）
				return new Blob([ab], { type: ImgProc.sniff(ab) || 'image/jpeg' }); // transfer.fetch は ArrayBuffer 解決（v2.23 §50: FF 対策で MIME スニッフ） → Blob 化
			} catch (e) {
				this.clearProg(h10);
				const wm = String((e && e.message) || ''); // v2.69 §110: 理由を分けて出す（スリープと非保持では取る行動が違う）
				if (!this.dead) Toast(I18N.t(/: nf/.test(wm) || /(^| )no holders\b/.test(wm) ? 'msg.fetch.nf' : /A なし|総当り/.test(wm) ? 'msg.fetch.silent' : 'msg.fetch.fail')); // v2.71 §112: 幽霊除去後は「保持者なし」で落ちるため no holders も非保持扱い
				return null;
			}
		};
		const p = run().then(b => { this.fetches.delete(h10); return b; }, e => { this.fetches.delete(h10); throw e; });
		this.fetches.set(h10, p);
		return p;
	}
}
