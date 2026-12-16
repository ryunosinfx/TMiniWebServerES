/** @module modules/imgroom/keep_awake.js @version 0.1.0 @see docs/img_room_spec.md */
// v2.64 §105: スマホの自動スリープ（ロック）を抑止する手段。ImageRoom のロゴ下に帯状の動画を置き、
// 「再生中の動画」と「超音域（20kHz 以上）のホワイトノイズ」で端末に使用中を示す。
// 方針（仕様 §105）:
//  1. 第一手段は Wake Lock API（navigator.wakeLock）。未対応（iOS Safari 等）の端末向けの代替が動画+音声で、
//     効果は端末依存の best-effort（仕様 §105 注意）。ロック解除（生体/PIN）を回避する機能ではない。
//  2. 超音波は**セッションごとに明示タップでのみ**開始する（自動開始しない）。音量は上限 clamp、帯域は
//     20kHz 未満の指定を受け付けない。人の耳には聞こえないが犬猫等には聞こえるため、帯内に常時表示する。
//  3. タブが非表示の間は動画・音声とも停止（ポケットの中で超音波を出し続けない）。復帰時に再要求・再開。
//  4. 帯（動画）そのものが ON の可視インジケーター。帯の表示のみ設定 KA_ON=false で常時無効化できる。
//  5. v2.65 §106: これはオプションで既定 OFF。設定 KA_ON=true（表示設定のcheckbox）を
//     有効にした端末だけが起動時に帯を出す。ヘッダーの 🔅 でもセッション限定で ON に
//     できるが、その場合は帯に「今回限りの ON」と出す（設定は変えない）。
import { ef, T, F, N } from '../../Y.js';
import { Vw } from '../../Vw.js';
import { AppSettings } from '../app_settings.js';

export const KA_GAIN_MAX = 0.06; // 音量（利得）の上限。これ以上の指定は clamp する（約 -24 dBFS）
export const KA_GAIN_DEF = 0.02; // 既定の利得（約 -34 dBFS。「小さな音量」）
export const KA_HZ_MIN = 20000; // 帯域下限の下限。20kHz 未満（可聴域）へは下げてくれない
export const KA_REC_MS = 2000; // ループ録画の長さ（キャンバス描画の周期と揃え、継ぎ目なくループさせる）
export const KA_DRAW_MS = 100; // キャンバス更新間隔（10fps。録画 fps と揃える）

export const kaGain = v => {
	const g = +v;
	if (!isFinite(g) || g < 0) return 0;
	return Math.min(KA_GAIN_MAX, g);
};
export const kaHz = (v, sr) => {
	const ny = (sr || 48000) / 2 - 500; // ニュキスト直前は biquad が不安定なので空ける
	const h = +v;
	const c = isFinite(h) && h >= KA_HZ_MIN ? h : KA_HZ_MIN;
	return ny > KA_HZ_MIN ? Math.min(ny, c) : KA_HZ_MIN;
};

export class KeepAwake {
	constructor(o = {}) {
		this.t = o.t || (k => k);
		this.cfg = o.cfg || {};
		this.onState = o.onState || (() => {}); // ヘッダーボタン等の再描画コール
		this.el = N;
		this.stat = N; // 帯内の状態行（paint で作り直す唯一の要素）
		this.cv = N;
		this.g2d = N;
		this.vid = N;
		this.stream = N;
		this.url = N;
		this.wake = N; // WakeLockSentinel（対応端末のみ）
		this.actx = N;
		this.srcN = N;
		this.filt = [];
		this.gainN = N;
		this.an = N;
		this.wakeErr = ''; // Wake Lock 不許可の理由（不許可は通常の帰結。帯の手段表示にだけ出す）
		this.quick = N; // 畳んだ状態でも帯に出す最小表示（超音波 ON など）
		this.tog = N; // 詳細の展開/収納ボタン（既定収納）
		this._bandTap = F;
		this.open = F; // 詳細パネルの展開状態（§107: 既定は畳んだ状態。クリックで出す）
		this.usLbl = N; // 超音波の状態ラベル（音量変更で全体を作り直さないため保持する）
		this.hz = 0;
		this.warn = ''; // 超音波不可等の注記（帯内に表示する。隠さない）
		this.on = F; // 抑止（帯）が ON か
		this.us = F; // 超音波を出力中か
		this.mode = ''; // 'wake' / 'video' / 'canvas'（実際に効いている手段）
		this._tm = N;
		this._hid = F;
		Vw.ael(document, 'visibilitychange', () => {
			if (document.visibilityState === 'hidden') this._suspend();
			else if (this.on) this._resume();
		});
		Vw.ael(window, 'pagehide', () => this.disable());
	}
	// ---- 設定（user_settings に KA_GAIN / KA_HZ。ON 自体は永続化せず毎回タップで始める） ----
	prefGain() {
		return kaGain(this.cfg.KA_GAIN === undefined ? KA_GAIN_DEF : this.cfg.KA_GAIN);
	}
	prefHz() {
		return Math.max(KA_HZ_MIN, +this.cfg.KA_HZ || KA_HZ_MIN);
	}
	persist(k, v) {
		try {
			Promise.resolve(AppSettings.set(k, v)).catch(e => ef(e, 'keep_awake.persist.' + k));
		} catch (e) {
			ef(e, 'keep_awake.persist.' + k);
		}
	}
	mount(band) {
		this.el = band;
		Vw.aC(this.el, 'off');
	}
	// ---- ON/OFF ----
	async enable(withUs) {
		if (this.on) {
			if (withUs) await this.startUs();
			return T;
		}
		this.on = T;
		this._buildBand();
		this._draw();
		this.mode = (await this._wake()) ? 'wake' : '';
		if (!this.recLoop()) this.mode = this.mode || 'canvas'; // 録画が成功すると 'video' に入る
		if (withUs) await this.startUs();
		this.paint();
		return T;
	}
	disable() {
		this.open = F; // 次回 ON のときはまた畳んだ状態から（§107）
		this._stopUs();
		this._stopDraw();
		this._stopStream();
		try {
			if (this.vid) {
				this.vid.pause();
				this.vid.removeAttribute('src');
			}
		} catch (e) {
			ef(e, 'keep_awake.disable.vid');
		}
		this._revoke();
		this._releaseWake();
		this.on = F;
		this.us = F;
		this.mode = '';
		if (this.el) Vw.aC(this.el, 'off');
		this.paint();
	}
	// ---- 帯（ロゴ下の動画レイヤー）----
	_buildBand() {
		if (!this.el) return;
		Vw.rC(this.el, 'off');
		if (!this.cv) {
			this.cv = Vw.add(this.el, 'canvas', { class: 'ir-kacv', width: 640, height: 96 });
			this.g2d = this.cv.getContext ? this.cv.getContext('2d') : N;
		}
		if (!this.vid) {
			this.vid = Vw.add(this.el, 'video', { class: 'ir-kavid', playsinline: '', muted: '' });
			this.vid.muted = T;
			this.vid.loop = T;
			Vw.sS(this.vid, { display: 'none' });
		}
		if (!this.quick) this.quick = Vw.add(this.el, 'span', { class: 'ir-kaquick' }); // 畳んでも出す最小表示
		if (!this.tog) {
			this.tog = Vw.btn(this.el, { class: 'ir-katog', type: 'button' }); // 詳細の展開/収納（既定収納）
			Vw.click(this.tog, () => this.toggleOpen());
		}
		if (!this.stat) this.stat = Vw.add(this.el, 'div', { class: 'ir-kastat' }); // 詳細パネル（説明・音量・停止）
		if (!this._bandTap) {
			// 帯そのものをタップしても詳細が出る（12px の帯はタップ目標が小さいので帯いっぱいで扱う）
			this._bandTap = T;
			Vw.click(this.el, ev => {
				const tg = ev && ev.target, path = (ev.composedPath && ev.composedPath()) || [];
				if (!tg) return;
				if (this.tog && (tg === this.tog || path.includes(this.tog))) return; // トグル自身に任せる
				// 詳細の中の操作は展開操作にしない。操作で詳細の中身が作り直されると target の親鎖は
				// 外れて closest では判別できないので、ディスパッチ時の path で見る
				if (this.stat && (path.includes(this.stat) || (tg.closest && tg.closest('.ir-kastat')))) return;
				this.toggleOpen();
			});
		}
		// 二度目の ON で前回の表示状態を引き継がない（録画ソースのキャンバスに戻し、動画は外して作り直す）
		Vw.sS(this.cv, { display: 'block' });
		Vw.sS(this.vid, { display: 'none' });
	}
	_draw() {
		if (!this.g2d || this._tm) return;
		const tick = () => {
			try {
				this._frame(this.cv, this.g2d, performance.now());
			} catch (e) {
				ef(e, 'keep_awake.draw');
				this._stopDraw();
			}
		};
		tick();
		this._tm = setInterval(tick, KA_DRAW_MS);
	}
	_stopDraw() {
		if (this._tm) {
			clearInterval(this._tm);
			this._tm = N;
		}
	}
	_frame(cv, g, now) {
		const w = cv.width,
			h = cv.height,
			ph = ((now % KA_REC_MS) / KA_REC_MS) * Math.PI * 2; // 録画長と同一周期 → ループの継ぎ目が見えない
		const gr = g.createLinearGradient(0, 0, w, 0);
		gr.addColorStop(0, '#1b212a');
		gr.addColorStop(0.35 + 0.15 * Math.sin(ph), '#23435f');
		gr.addColorStop(0.7, '#20262e');
		gr.addColorStop(1, '#1b212a');
		g.fillStyle = gr;
		g.fillRect(0, 0, w, h);
		g.lineWidth = 1.5;
		for (let k = 0; k < 3; k++) {
			g.strokeStyle = 'rgba(232,236,242,' + (0.18 + 0.1 * k).toFixed(2) + ')';
			g.beginPath();
			for (let x = 0; x <= w; x += 4) {
				const y = h / 2 + Math.sin(ph + x / 13 + k * 0.8) * h * 0.16 + (k - 1) * 10;
				if (x) g.lineTo(x, y);
				else g.moveTo(x, y);
			}
			g.stroke();
		}
		// 搬送の包線（音量の状態を目でも確認できるようにする）
		const amp = this.us ? 1 : 0.25;
		g.strokeStyle = this.us ? 'rgba(93,214,120,.55)' : 'rgba(154,166,178,.4)';
		g.beginPath();
		for (let x = 0; x <= w; x += 8) {
			const y = h - 6 - Math.abs(Math.sin(ph + x / 60)) * h * 0.22 * amp;
			if (x) g.lineTo(x, y);
			else g.moveTo(x, y);
		}
		g.stroke();
	}
	// ---- 録画してループ動画にする（canvas.captureStream + MediaRecorder。不可ならキャンバス表示のまま） ----
	recLoop() {
		if (!this.cv || !this.cv.captureStream || typeof MediaRecorder === 'undefined') return F;
		let mime = '';
		for (const m of ['video/webm;codecs=vp8', 'video/webm;codecs=vp9', 'video/webm', 'video/mp4']) {
			try {
				if (MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(m)) {
					mime = m;
					break;
				}
			} catch (e) {
				ef(e, 'keep_awake.mime');
			}
		}
		let rec = N;
		try {
			this._stopStream();
			this.stream = this.cv.captureStream(Math.round(1000 / KA_DRAW_MS));
			rec = new MediaRecorder(this.stream, mime ? { mimeType: mime, videoBitsPerSecond: 120000 } : undefined);
		} catch (e) {
			ef(e, 'keep_awake.rec');
			return F;
		}
		const chunks = [];
		rec.ondataavailable = ev => {
			if (ev.data && ev.data.size) chunks.push(ev.data);
		};
		rec.onerror = ev => ef(ev && ev.error ? ev.error : new Error('MediaRecorder'), 'keep_awake.rec.err');
		const done = new Promise(res => {
			rec.onstop = () => res(T);
		});
		try {
			rec.start();
		} catch (e) {
			ef(e, 'keep_awake.rec.start');
			return F;
		}
		setTimeout(async () => {
			try {
				rec.stop();
			} catch (e) {
				ef(e, 'keep_awake.rec.stop');
			}
			await done;
			if (!chunks.length || !this.on) return;
			this._revoke();
			const blob = new Blob(chunks, { type: mime || 'video/webm' });
			this.url = URL.createObjectURL(blob);
			this._stopStream();
			this.vid.src = this.url;
			this.vid.load();
			try {
				await this.vid.play();
				Vw.sS(this.cv, { display: 'none' });
				Vw.sS(this.vid, { display: 'block' });
				this.mode = this.wake ? 'wake+video' : 'video';
				this._stopDraw(); // ループ動画に切り替わったのでキャンバス描画は止める（帯の CPU 負荷を下げる）
				this.paint();
			} catch (e) {
				ef(e, 'keep_awake.play'); // 再生できなければキャンバス表示のまま（抑止は効かない経路）
				this.warn = this.t('ka.note.noplay');
				this.paint();
			}
		}, KA_REC_MS + 120);
		return T;
	}
	_stopStream() {
		try {
			if (this.stream) this.stream.getVideoTracks().forEach(tk => tk.stop());
		} catch (e) {
			ef(e, 'keep_awake.stopStream');
		}
		this.stream = N;
	}
	_revoke() {
		try {
			if (this.url) URL.revokeObjectURL(this.url);
		} catch (e) {
			ef(e, 'keep_awake.revoke');
		}
		this.url = N;
	}
	// ---- Wake Lock ----
	async _wake() {
		if (!navigator.wakeLock || !navigator.wakeLock.request) return F;
		try {
			this.wake = await navigator.wakeLock.request('screen');
			Vw.ael(this.wake, 'release', () => {
				this.wake = N;
				if (this.on && !this._hid) this._wake().then(() => this.paint()); // 自動解放されたら取り直す
				else this.paint();
			});
			return T;
		} catch (e) {
			// 不許可（headless・非安全コンテキスト・ブラウザ設定）はフォールバックで扱う既知の帰結。
			// console を汚さず、理由として保持して帯の手段表示に出す（スイートの noPageErrors を汚さない）
			this.wakeErr = (e && e.name) || 'WakeLock';
		}
		return F;
	}
	_releaseWake() {
		try {
			if (this.wake) this.wake.release();
		} catch (e) {
			ef(e, 'keep_awake.releaseWake');
		}
		this.wake = N;
	}
	// ---- 超音波（20kHz 以上のホワイトノイズ。明示タップでのみ開始） ----
	hzOk(sr) {
		return (sr || 0) / 2 > KA_HZ_MIN + 500; // 44.1k/48k なら成立。低レート端末は出せない
	}
	async startUs() {
		if (!this.on) await this.enable();
		if (!this.actx) {
			const AC = window.AudioContext || window.webkitAudioContext;
			if (!AC) {
				this.warn = this.t('ka.note.noaudio');
				this.paint();
				return F;
			}
			try {
				this.actx = new AC({ latencyHint: 'interactive' });
			} catch (e) {
				ef(e, 'keep_awake.actx');
				this.actx = new AC();
			}
		}
		if (!this.hzOk(this.actx.sampleRate)) {
			this.warn = this.t('ka.note.sr') + ' (' + this.actx.sampleRate + 'Hz)';
			this._stopUs();
			this.paint();
			return F;
		}
		if (this.actx.state !== 'running') {
			// 音声出力の開始を待って無限に止まらない（音声デバイスを持たない環境では resume が解決しない）。
			// 1.5 秒で打ち切り、out できなかったことは帯に正直に出す（動画のみで維持する）。
			try {
				await Promise.race([this.actx.resume(), new Promise(res => setTimeout(res, 1500))]);
			} catch (e) {
				ef(e, 'keep_awake.resume');
			}
		}
		this.warn = '';
		this._buildNoise(); // 回路（highpass×2 → gain）は作る。context が running でなければ音は出ない
		this.us = this.actx.state === 'running';
		if (!this.us) this.warn = this.t('ka.note.noresume');
		this.paint();
		return this.us;
	}
	_buildNoise() {
		this._stopUs();
		const c = this.actx,
			sr = c.sampleRate,
			n = Math.max(2, Math.floor(sr * 0.5)),
			b = c.createBuffer(1, n, sr),
			d = b.getChannelData(0);
		for (let i = 0; i < n; i++) d[i] = Math.random() * 2 - 1; // ホワイトノイズ（1/2 秒をループ）
		const src = c.createBufferSource();
		src.buffer = b;
		src.loop = T;
		const hz = kaHz(this.prefHz(), sr);
		const f1 = c.createBiquadFilter(),
			f2 = c.createBiquadFilter();
		for (const f of [f1, f2]) {
			f.type = 'highpass'; // 20kHz 未満を落とす（可聴成分を混ぜない）
			f.Q.value = 0.707;
			f.frequency.value = hz;
		}
		const g = c.createGain();
		g.gain.value = this.prefGain(); // 上限 clamp 済み（kaGain）
		const an = c.createAnalyser();
		an.fftSize = 2048;
		an.smoothingTimeConstant = 0.85;
		src.connect(f1);
		f1.connect(f2);
		f2.connect(g);
		g.connect(c.destination);
		g.connect(an);
		try {
			src.start();
		} catch (e) {
			ef(e, 'keep_awake.src');
		}
		this.srcN = src;
		this.filt = [f1, f2];
		this.gainN = g;
		this.an = an;
		this.hz = hz;
	}
	_stopUs() {
		try {
			if (this.srcN) this.srcN.stop();
		} catch (e) {
			ef(e, 'keep_awake.stopUs');
		}
		for (const arr of [this.filt, [this.gainN, this.an]]) for (const x of arr) {
			try {
				if (x) x.disconnect();
			} catch (e) {
				ef(e, 'keep_awake.disconnect');
			}
		}
		this.srcN = N;
		this.filt = [];
		this.gainN = N;
		this.an = N;
		this.us = F;
	}
	setVol(pct) {
		const g = kaGain(((+pct || 0) / 100) * KA_GAIN_MAX);
		this.cfg.KA_GAIN = g;
		if (this.gainN) this.gainN.gain.value = g;
		this.persist('KA_GAIN', g);
		return g;
	}
	// 実測スペクトル（超音域が実際に超音域かを検査するための読み出し。UI にも出す）
	measure() {
		if (!this.an || !this.gainN) return N;
		const c = this.actx,
			n = this.an.frequencyBinCount,
			f = new Float32Array(n),
			ny = c.sampleRate / 2;
		this.an.getFloatFrequencyData(f);
		let hs = 0,
			hc = 0,
			ls = 0,
			lc = 0;
		for (let i = 0; i < n; i++) {
			const hz2 = (i / n) * ny,
				v = f[i];
			if (!isFinite(v)) continue;
			if (hz2 >= this.hz) {
				hs += v;
				hc++;
			} else if (hz2 <= 10000) {
				ls += v;
				lc++;
			}
		}
		if (!hc || !lc) return N;
		return { hi: hs / hc, lo: ls / lc, gap: hs / hc - ls / lc, hz: this.hz, sr: c.sampleRate, gain: this.gainN.gain.value, state: c.state };
	}
	// ---- 非表示タブ中は止める（復帰時に再取得・再開） ----
	_suspend() {
		if (!this.on) return;
		this._hid = T;
		this._stopDraw();
		this._stopStream();
		try {
			if (this.vid) this.vid.pause();
		} catch (e) {
			ef(e, 'keep_awake.susp.vid');
		}
		if (this.srcN) this._stopUs(); // 非表示中に超音波を出し続けない（回路そのものを取り下げる）
	}
	async _resume() {
		this._hid = F;
		if (!this.on) return;
		let vidOk = F;
		try {
			if (this.vid && this.vid.src) {
				await this.vid.play();
				vidOk = T;
			}
		} catch (e) {
			ef(e, 'keep_awake.resum.vid');
		}
		if (!vidOk) this._draw(); // 動画が戻らないときだけキャンバスを動かし続ける
		if (this.wake === N) await this._wake();
		if (this._usWant) await this.startUs(); // ON のあいだタブを離れていた場合のみ、明示開始の意思を受けて再開
		this.paint();
	}
	usText(m) {
		const g = m && m.gain !== undefined ? Math.round(m.gain * 1000) / 10 + '%' : '';
		return this.t('ka.us.on') + ' ' + (this.hz / 1000).toFixed(1) + 'kHz+ ' + g;
	}
	// ---- 帯内の状態行（ON の表示・超音波の開始/停止・音量・注意書き。隠さない） ----
	toggleOpen() { // §107: 詳細（説明・音量・停止ボタン）は既定収納。タップで出す
		this.open = !this.open;
		this.paint();
	}
	paint() {
		this.onState();
		if (!this.stat || !this.el) return;
		Vw.tC(this.el, 'open', this.open && this.on);
		Vw.rc(this.stat);
		Vw.rc(this.quick);
		if (this.tog) {
			Vw.sT(this.tog, this.open ? '▾' : '▸');
			this.tog.title = this.t(this.open ? 'ka.detail.hide' : 'ka.detail.show');
			this.tog.setAttribute('aria-expanded', this.open ? 'true' : 'false');
			this.tog.setAttribute('aria-label', this.t('ka.detail.aria'));
		}
		if (!this.on) return;
		// 畳んだ状態でも「超音波を出している」ことは伏せない（帯いっぱいの収納では状態表示が切れるため）
		if (this.us && this.quick) Vw.add(this.quick, 'span', { class: 'ir-kaus on', text: this.t('ka.us.badge') });
		Vw.add(this.stat, 'span', { class: 'ir-kaon', text: this.t('ka.on') });
		Vw.add(this.stat, 'span', { class: 'ir-kamode', text: (this.mode || '-') + (this.mode && this.wakeErr ? ' (no ' + this.wakeErr + ')' : '') });
		if (this.us) {
			const m = this.measure();
			this.usLbl = Vw.add(this.stat, 'span', { class: 'ir-kaus on', text: this.usText(m) });
			const st = Vw.btn(this.stat, { class: 'ir-kab', text: this.t('ka.us.stop') });
			Vw.click(st, () => {
				this._usWant = F;
				this._stopUs();
				this.paint();
			});
		} else {
			Vw.add(this.stat, 'span', { class: 'ir-kaus', text: this.t('ka.us.off') });
			const b = Vw.btn(this.stat, { class: 'ir-kab', text: this.t('ka.us.start') });
			Vw.click(b, () => {
				this._usWant = T;
				this.startUs();
			});
		}
		const vol = Vw.add(this.stat, 'label', { class: 'ir-kavolw' });
		Vw.add(vol, 'span', { class: 'ir-mut', text: this.t('ka.vol') });
		const i = Vw.ipt(vol, { type: 'range', name: 'ir-kavol', min: 0, max: 100, class: 'ir-kavol', 'aria-label': this.t('ka.vol') });
		i.value = String(Math.round((this.prefGain() / KA_GAIN_MAX) * 100));
		// 音量の変更で帯全体を作り直すとスライダーを掴んだまま消える（操作が途切れる）。表示中の数値だけ書き換える
		Vw.input(i, () => {
			const g = this.setVol(i.value);
			if (this.usLbl && this.gainN) this.usLbl.textContent = this.usText({ gain: g });
		});
		const off = Vw.btn(this.stat, { class: 'ir-kab warn', text: this.t('ka.off') });
		Vw.click(off, () => this.disable());
		// 既定 OFF のオプション（§106）。設定で有効化していない「今回限りの ON」であることを帯に出す
		let nt = this.warn || (this.us ? this.t('ka.note.pet') : this.t('ka.note.best'));
		if (this.cfg.KA_ON !== true) nt += ' ' + this.t('ka.note.session');
		Vw.add(this.stat, 'span', { class: 'ir-kanote', text: nt });
	}
}
