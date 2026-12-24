# ImageRoom 実装契約（モジュール間インターフェース固定）

対象仕様: [img_room_spec.md](img_room_spec.md)（v1.0）。この契約は**モジュール間の結合点のシグネチャのみ**を固定する。内部実装・フレーム詳細は仕様書本文に従う（仕様と矛盾した場合は仕様書が優先、その旨を報告すること）。

## 共通ルール

- 配置: `wwwroot/modules/`（共用）と `wwwroot/modules/imgroom/`（固有）。ファイル名 snake_case。
- ESM。import は相対パス + `.js` 拡張子必須（bundler / import map 不使用）。既存ユーティリティは `../Y.js` / `../Vw.js` / `../OPFS.js` / `../const.js` として import する。
- 依存方向: `modules/*` は `modules/imgroom/*` を import しない。imgroom 内は `./xxx.js`。
- 各ファイル冒頭コメント: `/** @module <path> @version 0.1.0 @see docs/img_room_spec.md */`
- コードスタイル: タブインデント、既存 wwwroot/*.js に合わせる（極力短い命名、コメント日本語可）。
- 対応ブラウザ: 2023 年以降の Firefox / Chrome / Safari。`structuredClone`・optional chaining・`??`・クラス静的メソッドは可。**top-level await は使わない**（`.then`/async 関数で）。Worker は使わない。
- 例外処理: `Y.js` の `err()`/`ef()` でログし、UI へはコールバックで伝搬。暗黙の握りつぶし禁止。
- テスト容易性: DOM/ネットワークを触るクラスは依存（transport, cfg）をコンストラクタ注入可能にする。

## 既存 API（復習・変更禁止）

- `Y.js`: `H.d(msgOrU8, sc=1, algo='SHA-256', isAB=false)` → **base64url 文字列**（isAB=true で ArrayBuffer）。`Y.s2u/u2s/B2U/U2B/u2U/U2u/a2U/a2B/u2B/U2a/B2a/as(ab,s,e)/jus/jud/c(gzip)/d(gunzip)` すべて async か即値かは既存実装どおり。`gBl(b)`, `now()`, `crv(u8)`, `io/w/err/ef`, `T/F/N/E`。
- `OPFS.js`: `OPFS.i(name)` 初期化（ハッシュルート）、`OPFS.rd` 初期化 Promise、`OPFS.w(path, ab)/r(path)`（root 相対）、`x(n,ab,i)/y(n,h)/rmh(n,h)/rmf(p)/mkFile(p)/isEf(p)/ls(p,i)`。
- `Vw.js`: `Vw.add/ce/gi/rm/rc/sS/sT/click/change/copy/fr` 等。`C` クラスはスタイル定数。
- `const.js`: `cmds={CHAT:'C',ENTER:'E',LEAVE:'L',HB:'HB'}`（`HB` は v2.67 §108 の heartbeat。
  サーバー側 `SampleServer.js` は `HB` を**送ってきた接続へだけ** `{cmd:'HB', roomId, at}` で返す。中継しない。
  v2.71 §112: leaveRoom は socket 一致／期限切れで削除した条目を部屋へアプリ層 B（{"ir":"B","uid"}）として中継する。enterRoom の onClose no-op 上書きは撤廃済み（close→leaveRoom が常に走る）。

---

## 共用モジュール（wwwroot/modules/）

### ws_client.js — `export class WSClient`
```
new WSClient({ url, userId, cmds=cmds(from ../const.js), reconnectMs=[1000,2000,4000,8000,16000],
               hbMs=25000, idleMs=60000 })   // v2.67 §108: hbMs/idleMs は省略可（0 で無効）
  .connect()            -> Promise<void>   // open 完了で resolve。open 時に ENTER 自動送信
  .chat(msgStr)         // envelope {cmd:CHAT, userId, msg}
  .leave()              // LEAVE 送信後 close（意図的切断: 再接続しない）
  .close()              // 意図的切断
  .isOpen               // getter boolean
  .onOpen=fn .onMessage=fn(dataStr) .onClose=fn({intentional, code, reason}) .onRetry=fn(n, delayMs)
  .onStale=fn()      // v2.67 §108: idleMs の間一切受信がなかった（呼ばれた直後に自発 close して再接続へ）
  .hbOk              // v2.67 §108: HB 応答を一度見た印（room_session が HB envelope で立てる）。idleMs の
                     //            無応答見切りは hbOk のときだけ動く（HB を扱わないサーバーで誤切断しない）
  .nudge()           // v2.67 §108: バックオフの待ちを飛ばしてただちに再接続（タブ復帰・network online 用）
                     //          開いている/意図的切断時は no-op。CLOSING のソケットは閉じて待つ
  .lastRx            // v2.67 §108: 最後に入受信した時刻（heartbeat の見切り判定に使う）
  .lastClose         // v2.67 §108 追補: {code, reason, at} 直近の切断理由。1006=通信断/枠の追い出し、
                     //            1001=サーバーの keepalive 見切り、1009=1 フレーム超過、1000/1005=正常。
                     //            session._st.lc 経由でタブバッジの title に出す（原因切り分け用）
  .send(msgObj) / .mk(cmd, msgStr, extra)  // extra は §108 で {at} を足すため追加（省略可）
```
- 再接続は `reconnectMs` 指数バックオフに **±25% のジッタ**（下限 200ms）を乗じる（v2.67 §108。
  複数タブ/端末の再接続が同一時刻に集中するのを避ける）。`leave()/close()` 以降しない。open 時に `onRetry` リセット。

### store_tx.js — `export class StoreTX`
```
StoreTX.run(name, fn) -> Promise<any>  // name 単位のクロスタブ排他で fn() を実行（FIFO）
StoreTX.release(name)                  // 明示解放（セッション権放棄用）
```
- 主機構 `navigator.locks.request(name, fn)`。非対応時: BroadcastChannel `dsh.stx.<name>` ハートビート選出（2s 宣言 / 6s 失効、タブ固有 `tabId = Y.B2U(await H.d(String(now)+random,4))` の文字列比較で最小が優先宣言）。詳細は仕様 §11.1。
- Web Locks 対応判定は `!!navigator.locks`。

### app_settings.js — `export class AppSettings`
```
AppSettings.init(defaults) -> Promise<void>   // OPFS.i('imgroom') 呼び出し後。user_settings.json / app_state.json を読み既定値とマージ
AppSettings.cfg   // 同期取得: user_settings のマージ済みオブジェクト（変更しないこと。変更は set 経由）
AppSettings.state // 同期取得: app_state
AppSettings.set(key, value)        -> Promise<void>  // 500ms debounce、StoreTX.run('user_settings', ...) 内で read-modify-write
AppSettings.setNested(path, value) -> Promise<void>  // path 例 'MODE.roomA'（ドット区切り）
AppSettings.setState(key, value)   -> Promise<void>  // 同様に app_state 側（'roomLogin.<rid>', 'MODE.<rid>', 'lastSweep'）
AppSettings.flush()                -> Promise<void>
```
- JSON ファイルは OPFS ルート直下（ファイル名は `user_settings.json`, `app_state.json` 固定）。読込失敗/不存在は既定値。

### auth_challenge.js — `export class AuthChallenge`
```
AuthChallenge.saltNormal(dateMs = Date.now()) -> "YYYYMM"    // UTC
AuthChallenge.saltServer(dateMs = Date.now()) -> "YYYYMMDD"  // UTC（参加日）
AuthChallenge.originHashes(origin, rounds) -> Promise<{ho, hor}>   // hor は文字列反転のハッシュ
AuthChallenge.seed(password, ridB64U, salt, rounds) -> Promise<b64url> // 仕様 §4 の seedSaltedHash（v2.11 §38 で origin 除去）
AuthChallenge.at({ho, seed, hor, uid, salt, anonce}, rounds) -> Promise<b64url> // 仕様 §6.2
AuthChallenge.newAnonce() -> b64url        // 16B 乱数
AuthChallenge.newPw(bits = 512) -> Promise<b64url string>    // 仕様 §6.3
```
- 文字列結合の順序・区切りは仕様 §4/§6.2 と**一字一句一致**させる（相互運用上重要。実装後、仕様式をコメントに転記すること）。

### p2p_file.js — `export class FileTransfer`
仕様 §8.2〜8.6, §9.3〜9.4 準拠。フレーム（`Q,H,A,G,X?` と `~h.i.c.r`）の生成・解析はこのモジュール内部に閉じる（imgroom は生文字列を feed するだけ）。
```
new FileTransfer({
  send: fn(strFrame)->boolean,          // transport 注入（broadcast 前提。unicast 不可）
  cfg: {CHUNK_RAW, CHUNK_GAP_MS, IN_TRANSFERS, OUT_TRANSFERS, REQ_TIMEOUT, STALL_MS, MAX_RETRY, HASH_ROUNDS, BUSY_WAIT_MS},
})
  .feed(frameStr, fromUid)              // 受信フレーム供給（Q/H/A/~chunk/G を判別して処理、他は無視して false）
  .provide(h10, fromUid, size, mime, comp) // 提供要求 Q 受信時にエンジン内部から呼ばれる差し出し: 保持本体を返す
  // 応答側フック:
  .onNeedBody = fn(h10, fromUid) -> Promise<ArrayBuffer|null>  // null=保持せず(nf)。throw=busy
  // 取得側 API:
  .fetch({h10, holders:[uid...]}) -> Promise<ArrayBuffer>      // 1 ファイルずつ直列（IN_TRANSFERS）。ラウンドロビン選択、ウォッチドッグ、G 再送、失敗時 Error
  .cfg.Q_FLOOD / Q_FLOOD_JITTER      // v2.69 §110: 既知保持者が全員失敗後に to:"*" any:1 で部屋全体へ 1 回照会（保持者だけが応答、非保持は nf を返さない）
  .onFloodHit = fn(h10, fromUid)     // v2.69 §110: 総当り応答で復旧したときの実送信元（診断用。未設定可）
  .cfg.Q_SOFT_MS                   // v2.71 §112: 既知保持者への Q が無応答なら総当り Q を並走（幽霊保持者で REQ_TIMEOUT を浪費しない）
  .cfg.BUSY_WAIT_MS                // v2.75 §116: A st=busy（送出枠が満杯）への再試行を打ち切るまでの時間
  _attempt(q, holder) -> {ab,from} | {why, nf?} | {why, busy:true} // busy は「所持は確定だが送れない」
  _fetchOne(q)  // nf は即次候補。busy は同じ保持者を BUSY_WAIT_MS まで 700ms 刻み（2.5s 頭打ち）で再試行。
                // 既知保持者が全員 busy なら総当り Q は飛ばす（busy 相手は総当りにも答えない・§110 との併用）
  .mkK(to, h) / ._onK(o, fromUid)   // v2.71 §112: 受信取り下げ。送出側は _drive を打ち切って _endOut（枠解放・outDone 保持なし）
  .proms                     // h10 -> 進行中の取得 Promise（v2.72 §113: 重複 fetch は同じ Promise に相乗り、reject しない）
  // _onQ: outDone 窓（G_HOLD_MS）でも新しい Q には保持 chunk を再利用して再送出する（§113）。
  //        G 再送窓は「同一転送の欠落補完」用で、要求の再試行を無視する理由にしない。
  .cancel(h10)                            // 消滅破棄（§9.9）
  .onProgress = fn(h10, receivedBytes, totalBytes)
  .onFetchDone = fn(h10, ab) / .onFetchFail = fn(h10, reason)
```
- gzip: `Y.c/Y.d`（comp フラグで gzip ⇄ raw、伸長後に h10 検証）。chunk: `CHUNK_RAW` スライス → `Y.u2U`。

### hash_store.js — `export class HashStore`
```
new HashStore()                 // OPFS ルート（'imgroom' ドメイン）下の bodies/ meta/ を使う
  .put(ab) -> Promise<h10>            // bodies/<h10> へ（既存があれば何もしない）。h10 = Y.B2U(H.d(ab, rounds))（rounds は cfg）
  .get(h10) -> Promise<ArrayBuffer|null>
  .has(h10) -> Promise<boolean>
  .rm(h10) -> Promise<void>           // bodies 削除（メタは消さない）
  .metaPut(metaObj) / .metaGet(h10) -> obj|null / .metaAll() -> [obj]   // meta/<h10>.json
  .listTrash(nowMs, keepDays) -> [meta with d]      // d = ゴミ箱入時刻 ms
  .sweep(nowMs, keepDays) -> {deleted:[h10]}        // 期限切れ meta + 参照ゼロ bodies 削除
  .sizesOf(h10s:[..]) -> Promise<{bytes, count}>    // bodies+meta 実測（estimate 併用可）
  .usage() -> Promise<{bodies:{bytes,count}, sheets:..., meta:...}>
```

### img_proc.js — `export class ImgProc`, `export class SliceCache`
```
ImgProc.load(blob) -> Promise<ImageBitmap|HTMLImageElement>   // createImageBitmap 優先
ImgProc.thumb(blob, px) -> Promise<Blob jpeg>                  // center-crop 正方形 → px
ImgProc.collage(cellBlobs[], cols, rows, px, q) -> Promise<Blob jpeg>  // 空スロットは白
ImgProc.slice(sheetBlob, cols, rows, px, q) -> Promise<Blob[]>
  .slice(sheetBlob, cols, rows, px, q, stop) -> Promise<Blob[]|null>  // v2.70 §111: stop() で中断（中断時 null）。キャンバス使い回し・4 セルごとにマクロタスクへ譲る
ImgProc.ab2blob(ab, mime) / ImgProc.blob2ab(blob)
SliceCache: set(key, blob)->objectURL, get(key)->url|null, release(key), releaseAll()
```

### qr_tool.js — `export class QRTool`（qrcode.es.min.js + jsQR のラッパー。外部 2 モジュールはここ以外 import 禁止）
```
QRTool.make(text, {size=256, level='H', retry=8}) -> Promise<{canvas, data(finalText), passes, failed:boolean}>
  // 生成 → canvas.getImageData() → jsQR 照合 → 不一致なら text+' ' 再エンコード（§6.4）
QRTool.verifyCanvas(canvas) -> Promise<{ok:boolean, data:string|null}>
QRTool.pngBlob(canvas) -> Promise<Blob>
```
- 生成 API は `modules/qrcode.es.min.js` の実際の export を読んで使用（README 同梱。`CanvasQRCode` 等）。復号は `./jsQR/jsQR.es.min.nosjis.js` の `jsQR(data,width,height)`。

### qr_scan.js — `export class QRScan`
```
QRScan.imageFile(file) -> Promise<{data:string}|{error:string}>      // png/jpg → canvas → jsQR
QRScan.canCamera() -> boolean            // secure context & getUserMedia
QRScan.camera(onFound:string->void) -> {stop:fn} | {error:string}    // 非 secure/権限拒否は error を返す（呼び出し側がフォールバック UI）
QRScan.text(s) -> string                 // ペースト文字列そのまま（TMIWR1: 検証は呼び出し側）
```

### zip.js — `export class ZipBuilder`, `export function crc32(u8)`
```
new ZipBuilder()
  .add(name, data:Blob|ArrayBuffer|string)   // UTF-8 名。bit11 + 0x7075 extra field（§9.10）
  .build() -> Promise<Blob>                  // deflate-raw 対応なら DEFLATE/STORE 小さい方、非対応は STORE
```

### app_settings 以外に状態ファイルを書くもの
- `rooms/<rid>/room.json`, `manifest.<uid>.json`, `history.json`, `autodl.json`, `sheet/<...>`, `bodies/<h10>`, `meta/<h10>.json` → 全て `OPFS.w/r` 直（store_tx 不要。単一セッション所有者タブのみが書く、§9.12）。

### virt_list.js — `export class VirtList`
```
new VirtList({ container, page(px), winPages=3, count()->n, render(i)->HTMLElement, onWindow? })
  .refresh()   // 再計算（count 変化時）
  .destroy()
```
- スクロールで窓 ±1 ページ進め、窓外 DOM は削除（§5.5, §9）。

### cal_view.js — `export class CalView`
```
new CalView({ parent, mode='month', items=[{ts,...}], renderItem(item)->HTMLElement, onPage? })
  .setMode('day'|'week'|'month') .setItems(items, soft=false) .refresh() .destroy()
```
- 現在基準降順・日別バケット・セル内は呼び出し側が renderItem（VirtList 併用は呼び出し側、仕様 §5.5）。

### widgets.js — `export function Toggle({parent,label,onChange}) -> {el, set(b), get()}` ほか
```
Toggle, Progress({parent}) -> {el, set(0..1), text(s)}, Badge(parent, cls, textStr) -> el,
Toast(msg, ms=4000) -> void (body 固定オーバーレイ), useLabel(bytes) -> "1.2 MB" 形式文字列
```
- 文言は `I18N.t()` を使うものは key を受け取る（文言ハードコード禁止）。

### i18n.js — `export class I18N`
```
I18N.init(lang) -> Promise<void>     // lang: 'auto'|'ja'|'en'。packs: ./locales/ja.js,en.js（動的 import、既定読み込み済み可）
I18N.lang -> 'ja'|'en'               // 解決済み言語
I18N.setLang(lang) -> Promise<void>  // 'auto' は navigator.language で解決（ja→ja、それ他→en）
I18N.register(packObj)               // アプリ固有キーの追加（imgroom 用、ja/en 両方）
I18N.t(key, params?) -> string       // 欠落キーは '⚠key' + console.warn。params は {name} 置換
I18N.onChange = fn                   // 言語切替時の再描画回调
```
- `locales/ja.js`, `locales/en.js`: `export default { key: '...' }`。**キー一覧は契約附表 A に統一**（両言語で同一キー集合必須）。

---

## imgroom 固有（wwwroot/modules/imgroom/）

### ir_const.js
```
export const CFG = { GRID_COLS:4, GRID_ROWS:8, THUMB_PX:96, SHEET_FMT:'image/jpeg', SHEET_Q:0.72,
  CHUNK_RAW:10240, CHUNK_GAP_MS:20, IN_TRANSFERS:1, OUT_TRANSFERS:2, REQ_TIMEOUT:8000, STALL_MS:10000,0, BUSY_WAIT_MS:60000,
  MAX_RETRY:2, BUSY_WAIT_MS:60000, THUMB_PASS_MS:6, Q_SOFT_MS:2500, PEER_HB_MS:20000, PEER_TTL_MS:150000, SHEET_BCAST_MIN_MS:30000, SHEET_JITTER_MS:10000, TRASH_KEEP_DAYS:30, ZIP_CHUNK_MB:10,
  CAL_WINDOW_PAGES:3, MAX_IMG_BYTES:2*1024*1024, HASH_ROUNDS:10, PW_BITS:512, CAL_VIEW:'month',
  QR_SIZE_PX:256, QR_CORRECT_LEVEL:'H', QR_VERIFY_RETRY:8 }
export const IR = { W:'W', O:'O', C:'C', J:'J', B:'B', M:'M', S:'S', T:'T', Q:'Q', H:'H', A:'A', G:'G', X:'X' }
export const STORAGE = { rooms:'rooms', bodies:'bodies', meta:'meta', userFile:'user_settings.json', stateFile:'app_state.json',
  roomFile:rid=>`rooms/${rid}/room.json`, manifest:(rid,uid)=>`rooms/${rid}/manifest.${uid}.json`,
  history:rid=>`rooms/${rid}/history.json`, autodl:rid=>`rooms/${rid}/autodl.json`,
  sheet:(rid)=>`rooms/${rid}/sheet` }
export const ridOf = nameB64U -> Promise<rid>       // 仕様 §7.3 の式（Y.u2B(H.d(name,4)) 先頭16 + '-' + B2U(name b64url 先頭16)）
export const wsUrl = rid => `${location.origin}/ws/chat/${rid}`
```

### ir_protocol.js — `export class Protocol`
```
Protocol.mk(ir, obj) -> string            // {ir, ...obj} JSON（キー順固定）
Protocol.parse(str) -> obj|null           // JSON object の ir 文字列チェックのみ（Q/H/A/G/~ は p2p_file 転送用に {raw, uid?} ではない: 生文字列のまま呼び出し側で feed）
Protocol.isData(ir) / Protocol.isAuth(ir) / Protocol.chunk(str) -> {h,i,c,r}|null
Protocol.mkChunk(h10, i, comp, b64u) -> string
Protocol.pages(mEntries, max=64) -> [[...]]  // M フレームページ分割（仕様 §7.4）
```
- 各フレームの payload キー（`J{uid,gen}`, `B{uid}`, `M{rid,uid,idx,total,sheets:[{i,h}],grid}`, `S/T`, `X{h,by}` 等）は**仕様 §8.2 表と §7.4 の JSON 例に完全一致**させる。W/O/C の payload は仕様 §6.2/§6.6/§6.8（`C` に `srvOn`, `W` に `mode`,`salt` 含む）。

### room_session.js — `export class RoomSession`
仕様 §6, §8.2, §9.1, §9.7, §9.12, §6.7〜6.9 準拠。セッション所有者/ミラーの選出は `StoreTX`（lock name: `room.<rid>`）+ BC `imgroom.session.<rid>`。
```
new RoomSession({ rid, room:{nm,pw?,pwSalt?,srvOn,cr,cg,xorig,oa}, uid, mode:'normal'|'keep'|'sync'|'server', // keep=通常（取得保持）v2.13 §40、salt 等は normal と同一
                  settings(AppSettings), transfer(FileTransfer) })
  .login({password?, seed?, salt, mode}) -> Promise<boolean>   // W 送信→全採決 OK で true。seed 既定は pwSalt が有効期間内なら room.json 保管値。v2.55 §96/v2.56 §97: 採決窓(既定 3 周期)が 0 票で終わり room.json の seed が提示 pw からの再計算と一致すれば部屋を再作成（cr=自 uid/cg=現在、roomUpdate→C 再周知）して true
  .rejoin() -> Promise<boolean>                                 // §9.12 自動再参加（pwSalt 期間内のみ）
  .leave()                                                      // LEAVE + state.roomLogin null 化 + transfer 停止
  .leaveNotice()                    // v2.71 §112: ページ離脱時に退出告知 B だけ送る（接続は切らない）
  // v2.71 §112: participants 条目は ls（最終観測）を持つ。J{hb:1} を PEER_HB_MS 周期で送出、PEER_TTL_MS 無観測で sweep 除去（既知成员の全フレームが観測）
  .state -> {online:bool, authed:bool, participants:[{uid,t}], mode, mirror:bool}
  .on(evt, fn)/.off(evt, fn)   // evt: 'open','close','authOk','authFail(reason)','participants','conflict','srvOff','monthExpire','mirror','takeover'
  .sendFrame(objOrStr)          // 所有者のみ実送信。ミラーは BC 委譲
  .seenAnonce(s) -> boolean     // 処理済み anonce 判定（メンバー側）
```
- 月境界タイマ（通常/同期）: 検知→`leave()` + `on('monthExpire')`。`srvOn=false` の `C` 受信で mode=server なら強制ログアウト。`C` の cr/pw 不一致→`conflict`（§6.9）。room.json 読み書き・history.json 更新は所有者タブのみ。
- ミラータブ: 状態スナップショット（参加者・auth 状態）を BC で受信し `state`/イベントを再現、操作は `sendFrame` 委譲。

### sheet_room.js — `export class SheetRoom`
仕様 §9.2 準拠。
```
new SheetRoom({ rid, uid, store(HashStore), img(ImgProc), cfg, sendFrame })
  .rebuild(manifestEntries) -> Promise<void>  // 投稿時刻降順→32 コマ/シート→collage→bodies 相当 OPFS 保存（sheet/ 配下 <uid>_<idx>.<h10>）
  .diffMine(genPeers) -> pages[]              // M ページ（送信済み差分）
  .onM(mframe, fromUid) -> Promise<void>      // 受信→差分計算→p2p_file でシート本体交換→スライス保存→'sheets' イベント回调
  .on('sheets', fn(uid, idx, sliceBlobs[]))
  .forgetPeer(uid)                 // v2.71 §112: 退出参加者のシート索引・cells・実行中切出し（_slp）を捨てる
  .slicesOf(uid, idx, {stop}) -> Promise<Blob[]>  // v2.70 §111: 同一シートの 32 セル分解は実行中 Promise を共有（可視コマ N 個で N 回走った）。stop() が true の行で中断し []
  .thumbOf(h10) / .setThumb(h10, blob)             // v2.70 §111: 128px thumb を部屋単位で使い回す（表示の遅延生成とシート再構築が同じ源）
```

### collection.js — `export class Collection`
仕様 §7, §9.5, §9.8, §5.5 グレースケール判定, §9.9 除外。
```
new Collection({ rid, uid, store(HashStore), session(RoomSession) })
  .share(file Blob) -> Promise<{h10}>        // §9.1: 上限/検証/metaPut(rid マージ)/put/manifest 更新/M broadcast（スロットル）
  .addRid(h10, ridB64U) / .manifest() -> entries[]（自端末）
  .roomItems() -> [{h10, meta, mine, trashed, holders:[uid], offlineHolders:boolean}]  // 表示用
  .trash(h10) / .restore(h10) / .purge(h10) / .trashList() / .emptyTrash() / .sweepIfNeeded()
  .onDeleteX(xframe)                          // meta r から当該 rid 除去、自房削除通知
  .isTrashed(h10)
  .forgetPeer(uid)                 // v2.71 §112: 退出参加者の peerHolds / holdersEver / online / declined を捨てる
  .decline(h10, uid, ms=90000)       // v2.69 §110: nf と応答した参加者を暫く holdersOf から除外（同じ相手機会で待たない）
  .adopt(metaObj) -> boolean            // v2.13 §40: 既存 meta を自房 manifest に採用（keep 取得後。重複時 false）
```

### room_calendar.js — `export class RoomCalendar`
仕様 §5.5: CalView + VirtList 窓 + スライス表示 + 取得インジケーター + グレースケール + クリック→本体取得。
```
new RoomCalendar({ parent, cfg, cal(CalView), slices(SliceCache), collection, transfer, session, keep, afterBody }) // keep/afterBody v2.13 §40: 本体取得のローカル優先+取得後永続化フック
  .setItems(items)  // collection.roomItems()（v2.54 §95: 構造不変なら el・スクロール保持の soft 反映）
  // v2.70 §111: 描画世代 this._gen を setItems（作り直し）/setMode/setThumbPx/dropSlices で進める。
  // buildThumb/genFromBody は stop() として突き合わせ、releaseThumb で -1（窓外＝見なくなったコマの途中作業を捨てる）
  .fetchBody(h10)   // 優先度付き（ユーザー操作）→ transfer.fetch → viewer 表示
  .refresh()
  .dropSlices(uid, idx?)           // v2.71 §112: idx 省略でその参加者の全スライスを取り下げる
```

### sync_mode.js — `export class SyncMode`
仕様 §9.9（ゴミ箱除外）, §5.7（autodl）。
```
new SyncMode({ rid, uid, collection, transfer, session, settings, footerEls })
  .enable(bool) / .enabled
  .onManifestUpdate()          // 未所持キュー再構築（投稿時刻降順、ゴミ箱/所持除外、autodl 台帳照合）
  .pump()                      // 順次取得（IN=1）。ユーザー操作優先。フッター進捗（対象数/取得数）
  .autodlEnable(bool) / .autodlClear() / .autodlCount()   // autodl.json 台帳
```

### bulk_dl.js — `export class BulkDL`
仕様 §9.10: `new BulkDL({collection, cfg})` → `.run() -> Promise<{files:[{name,blob}]}>`（10MB 分割、命名 `<roomB64U><yyyyMMddhhmmss>-<連番>.zip`、UTF-8 名 ZIP）。

### room_app.js — `export class RoomApp`（entry point）
```
new RoomApp() .boot() // window.onload から呼ぶ
//   v2.15 §42: boot は URL アンカーの WS 部（#<部屋名 b64url>:<b64url(ws base)> → RoomApp.hashWs()）を
//   参加処理より先に適用。別ドメインの既存 WSBASE は confirm で確認。roomUrl(ctx) は逆方向（URL QR/リンク）に同形式を生成。
//   参加/作成フォームは <form class="ir-frm"> + autocomplete(username/current-password/new-password)、submit→primary click 委譲。
//   urlQrBlock に PWQR.<rid> checkbox（サーバーモードの pw QR 併記オプション、app_state 永続・メモリ即反映）。
//   v2.18 §45: CalView.daysWith()/jumpToDay(k)（セクション最上段+sticky 見出し。ページ様式は body 直下 ICB パッドで余地確保、
//   RoomCalendar は .ir-cpick ボタンと .ir-pick パネル）。Vw.rm は null 非耐性。
//   v2.19 §46: meta.tg（16 個/32 字正規化、M エントリ同載、_ingestMeta union マージ）。部屋一括管理ファイル OPFS tagreg/<rid>.json
//   （{tags:[{t,last,n}]}500 件）。同期フレーム ir='g'（**ir は 1 文字規約**・q 照会/reg 一括・加算マージ・to 宛のみ処理）。
//   ビューア .ir-tgrow/.ir-tgin/.ir-tgadd とクラウド 2 行（.ir-tgrecent=直近 10、.ir-tgfilt=残り×部分一致 10 上限）。
//   タグ変更はシート差分に出ないので broadcastMNow() 強制周知。
//   v2.20 §47: 作成者鍵=ECDSA P-256/SHA-256（RSA generateKey は本環境非対応）。OPFS keys/<rid>.json（{json,ct,uid,claim,privJwk}）。
//   クレーム `<ct>.<crB64U>.<pkB64U(spkider)>.<sgB64U>`。URL=#nm:ws:claim（hashWs は 2 節目のみ）、pwQR=TMIWR1:nm:pw#claim。
//   _crVerify（SPKI で JSON ダイジェスト検証→.ir-crinfo 表示・room.cr 空なら補完）/_crSelfCheck（再署名→検証一致で本人認定・全 cr ゲート復旧）。
//   openRoom 末尾 _creatorFlow 共通。保存 claim/<rid>.json。
//   v2.21 §48: home カード=最終参加日(state.lj.<rid>, yyyy-mm-dd-hh-mm ローカルTZ)降順+枚数(_roomImgCount=manifest 件数、先頭3件だけ isEf 安否確認。全件 isEf は 10 万件でハング禁止)+削除。
//   _purgeRoom: disposeRoom→孤児のみ bodies rmf+HashStore.delMetas(day jsonl 書換)→rooms/<rid> 再帰削除→keys/claim/tagreg→roomLogin/MODE/lj 除去。
//   共有コンテンツ(同一 h)は他部屋 manifest 参照で温存。offline: cal.online ゲートで fetchBody は OPFS のみ(メッセージは現状維持)。
//   v2.22 §49: loginForm モード行=.ir-modes(grid 4 等分,:has(input:checked) で選択色)+.ir-modesay(mode.say.<m>)。
//   ir-remember チェック=localStorage imgroom.remember.v1('1')/imgroom.last.v1({nm,uid})。tryLogin 成功時に保存、loginForm 初期値は rl>記憶。
//   ログイン提出は submit 単一入口(ボタン→requestSubmit→submit→doLogin。pw 保存検知)。ビュー出現<login 成功処理なので効果待ち waitForFunction 必須。
//   AppSettings.queue はメモリ(_cfg/_state)へ setPath 即反映(楽観)+flush で ops 再適用。テスト ck() は 3 引数目=失敗時 dbg 出力。
// —— v2.23 §50: FF 作動 + 鍵移譲 + QR 即時ログイン + モード記憶 ——
// RoomApp._rmTree(dh): FF は FileSystemDirectoryHandle.remove({recursive:true}) 非対応 →
//   entries() から [name,kind] を先に回収 → dir は再帰 → removeEntry 逐一 → rh.remove() 本体。
// ImgProc.sniff(ab): マジックバイトで MIME 推定(png/jpeg/gif/RIFF..WEBP/..ftyp)。ab2blob と
//   transfer fetch の new Blob([ab]) で既定適用(FF は octet-stream の createImageBitmap を弾く)。
//   load は blob.type が image/* 以外ならスニッフ再タイプ→bitmap。フォールバック img は data: URL
//   (FF は CSP3 の同源 blob:='self' 一致を未実装。meta CSP とサーバヘッダは交差で効く)。
// _keyDl(ctx)(作成者メニュー btn.key.dl): keys/<rid>.json を検証後 imgroom-key-<rid>.json
//   {v,rid,ct,uid,claim,json,privJwk} で DL(a[download])。検証は privJwk import(extractable=true)→
//   **pub は x/y jwk 再導入で export**(Chromium は jwk 秘密鍵の exportKey('spki') を InvalidAccessError)。
// loginForm: btn.key.pick 押下時のみ input[name=ir-key] 生成(段階開示—常置だと部屋出現待ち
//   'input[type=file]' と衝突)、読文を this._pendKey(loginForm 冒頭で pendingClaim/_pendKey クリア)。
//   tryLogin 成功→_adoptKey(ctx,txt): rid 一致/o.json 再署名=claim.sg 相当検証/claim.pk=spki(pub)一致
//   →keys/<rid>.json(uid=自機)+room.cr=ctx.uid,cg=now,_crInfo 即設定+ctx._delSig=旧鍵 sign('dlg:'+rid+':'+uid)
//   →pushC が o.del を一度だけ同載。
// room_session: _onC async。_verifyDel(p)=this._claimPk(spki) で 'dlg:'+rid+':'+p.cr を p.del 検証。
//   cr 変化フレーム: p.del 検証成立なら競合せず採用+emit 'cr'(room_app: _crInfo/renderRoom/Toast
//   msg.key.crchanged)。不能なら従来 conflict(アンカー未参加端末は妥協明記)。_claimPk は _creatorFlow で設定。
// _onScanJoin(pack)(テストフック __IRAPP._onScanJoin): nm/pw+pendingNb+pendingClaim+記憶 uid 自動記入
//   +applySel。pw+uid なら Toast msg.qr.auto で requestSubmit 即ログイン(uid 欠如 msg.qr.nouid)。
//   claim は _creatorFlow 合流(§47 と同一の再起算+鍵一致)+claim/<rid>.json 保存。
// v2.37 §65: RoomApp._insecure=!isSecureContext、_secWarn() が home/ログイン/作成の冒頭に div.ir-secwarn（i18n msg.sec.warn）。警告のみ・ボタン無効化なし。テスト secWarnOn/Off（フラグ切替+home() 再描画）。Setup.md A2.1 新設+B 節警告（Pico は caddy :8443 プロキシで https 化）、landing.html C 節 warnbox、landing-pico2.html A 節警告ブロック+G2/H 整合。docs/ios_safari_compat.md が実測レポート。
// §108 v2.67: ログイン進行表示と切断表示の整理（room_app.showBusy/busyStep/busyTick/closeBusy）。
// tryLogin() は**どんな await より前**で showBusy(rid) を呼ぶ（openRoom が IndexedDB を待つ間も無反応にしない）。
// .ir-busy（role=status, aria-live=polite）に .ir-buycard/.ir-buysp（スピナー）/.ir-buyttl/.ir-buystep/
// .ir-buyel/.ir-buyhint を出し、ステップは data-k にキーを持つ（検査は文言ではなく data-k で見る）。
// 流れ: busy.conn →（session 'open' かつ _loginPend で）busy.auth →（login 解決後）busy.load → finally closeBusy()。
// 8 秒で busy.slow（ヒント hidden を解除）、毎秒 busy.elapsed。中止ボタンは rooms.get(_busy.rid).session.cancelLogin()
// （**押された時点の** rid で ctx を引く。showBusy の時点では rid 未確定のことがある）+ Toast msg.busy.cancel。
// §109（v2.68）: サーバーの 1 フレーム上限（MAX_MSG_SIZE、TMWS_MAX_MSG_SIZE で変更可・既定 16 KiB）に
// 触れないため、(a) tag_sync.pages(tags, budget)/est() で TG をページ化（payload に pg/np を添える。
// 受信は加算マージなので旧版も互換）、(b) sheet_room の mPagePages()/mBytes()（既定 MAX_M=64 件に加え
// M_PAGE_BYTES=9000 バイトでも刻む。mPages() はこれを呼ぶ）、(c) room_session._wsTooBig(s) が
// IR.WS_MAX_BYTES（15 KiB）超を送出前に検出して送らず 'overs' を発火、(d) room_app._regLoad は
// 読み込み中プロミスを _regsP で共有（ページ同時受信で別配列にマージして後勝ち上書きされるのを防ぐ）。
// §108 追補（診断）: room_session に _wsLogOn()/_wsLog(ev, o)。URL に ?wslog があると
// open/close/retry/stale を window.__IRWSLOG（最大 400 件）と .ir-wslog パネルへ出す（現場の点滅切り分け）。
// session 側に cancelLogin()（= _loginCancel()）を追加。タブバッジは online→ON、st.reconn かつ retryN<=3→
// 「再接続中」.ir-bdgrec（title は lbl.reconn.n + st.lc があれば lbl.reconn.code で直前の close コード）、
// それ以降→OFF（OFF バッジの title にも同じコードを出す）。close 通知は 3.5 秒 offline が続いた時だけ
// msg.offline（'open'/'recovered' で取り消し）。unreach は従来通り即時。session の 'reconn'/'recovered' で
// renderTabs/Toast（recovered は down>=3000ms のみ、秒数を添える）。
// §105 v2.64: 自動スリープ抑止は modules/imgroom/keep_awake.js（KeepAwake）に集約。RoomApp は
// ロゴ（.ir-hd）直下へ .ir-kaband を差し、ヘッダーボタン data-act="ka"（🔅/🔆）で kaToggle() を呼ぶだけ。
// 契約: mount(el) → enable()（帯+ループ動画。Wake Lock があれば wake/wake+video、無ければ video、
// captureStream/MediaRecorder 非対応は canvas にフォールバックし mode に出す）/ startUs()（20kHz 以上の
// ホワイトノイズ。**セッションごとに明示タップでのみ呼ぶ。自動開始しない**。resume() は 1.5s で打ち切り、
// 出力できない環境は us=false + warn を帯に正直に表示）/ disable()（帯・動画・超音波・Wake Lock を全部停止）/
// measure()（≥20kHz と ≤10kHz の平均 dB と差。実測で帯域を検証するためテストが読む）。
// 値の契約: KA_GAIN は kaGain() で 0〜0.06、KA_HZ は kaHz() で 20000 未満へ下げない（可聴域にしない）。
// visibilitychange で非表示中は動画・超音波とも停止し、可視復帰時に動画と Wake Lock を再取得、
// 明示開始済みの超音波（_usWant）だけ再開する。
// §106 v2.65: KA_ON は既定 false（オプション）。起動時の自動開始は cfg.KA_ON === true のときだけ。
// 恒久 ON は 👁 表示設定（viewCfgForm の input[name=chk-ka-on]）で AppSettings.set('KA_ON', bool) を保存し、
// 切替の瞬間から enable()/disable() を呼ぶ。保存失敗なら楽観的に変えたメモリ値と checkbox も戻す（§49 方式）。
// ヘッダー 🔅/🔆 はセッション限定の ON/OFF で設定は変えない。設定 OFF のまま ON にしたときは帯に
// 「今回限りの ON」（ka.note.session）を出し、設定で有効化していなければ次回起動時は帯も音も出ない。
// §107 v2.66: 帯は高さ 12px の薄い一本（.ir-kacv/.ir-kavid も 12px）。詳細（.ir-kastat: ON 表記・手段・
// 超音波開始/停止・音量・抑止 OFF・注意）は既定収納で、button.ir-katog（▸/▾, aria-expanded）または帯いっぱいの
// タップで開閉する（.ir-kaband.open で display:flex）。詳細は margin-top:12px で帯の下に流すこと（覆うと
// トグルのタップが通らない）。超音波出力中は畳んでいても .ir-kaquick に「超音波 ON」を出す（状態を隠さない）。
// 帯タップの詳細除外は ev.composedPath() で判断する（closest は paint で中身が作り直されると外れる）。
// §104 v2.63: 作成者特権は「room.cr==自 uid かつ鍵自認（keyCr）」でなければ発動しない（鍵なしで
// 作成者名でログインした端末は一般参加者）。RoomSession.keyCr（既定 false＝fail-closed）と isCr() を
// 用意し、login の作成者特権（§103-B）・updateSettings・新規参加者への C 再配信（§8.3）・§6.9 の競合
// 押し付け検知を isCr() ゲート化。keyCr は RoomApp が _crSelfCheck（§57 strict self）結果を同期して
// 立てる（openRoom / _creatorFlow / _paintSelf / crLearn / ログイン uid 変更時）。アプリ側の作成者 UI
// （部屋設定メニュー・作成者専用サブタブ・pushC）は crSelf(ctx)。room レコードは ctx.room と同一参照を
// 保ち in-place 更新する（参照差し替えでアプリ側の cr 判定が古い値を見るのを防ぐ）。cr 初学習で crLearn。
// §104 付随: 参照共有化で room.cg が配信側に先読みされるため、自セッション反映 adoptConfig→_onC(p,self,force) は
// force=true で cg 古いをスキップする（受信経路の cg 判定は不変）。パスワード再発行後の seed 反映（§98）に必須。
// §103 v2.62: 作成者特権（room.json の cr==自 uid）は在室確認窓 CFG.CR_PROBE_MS(既定2500ms,0で無効) 後に発動。
// login() の cc 判定で W を配信し _armProbe() が待機、O/J が届けば _armVoteTimer() で通常採決（§6.2）へ移る
// （在室者が拒否権＝部屋名だけの takeover 入室を NOK で止める）。無応答時のみ _authOk（§96 と同じ終端判定）。
// cr を変える C は §50 の del または crat（seed 知識証明。crAttest/_verifyCrat、anonce="cr:"+rid+":"+cr+":"+cg）が
// 通った時だけ _cPend（採用候補）。同一 (cr,cg) はキャッシュ済み証明を再周知時にも必ず同封する。証明なき宣言は
// room.json の cr を書き換えない。crChange emit → room_app ctx._crNote（.ir-tabcr / .ir-tabcr.bad、msg.cr.proven/unproven）。
// pw ログイン送信中（_login.pwGiven）の競合 C は退場させず _markConflict のみ、採用は _authOk（§102）へ委ねる。
// 検査: img-spec §103（takeoverBlocked103 ほか 7）。
// _login.pwGiven）でのみ解除。保管 seed だけの rejoin/_reauth/tryResume/login({seed}) は解除しない。
// 解除と同時に再作成後の cr/cg を採用（_cPend 記録 + _pwLogin セッションの C 採用）。leave() で _cPend/_pwLogin を捨てる。
// 0 票再作成認証（§96）は conflict 中のまま禁止。検査: img-spec §102（pwLoginClears102 ほか 7）。
// §101 v2.60: 節内スロットの行窓化（CalView.rewindow / needWin / _rowGeo）。帯外の行は .cal-rsp spacer で
// 代替し、節高さ（VirtList の secPx）とページ総スクロール距離は変えない。窓化は「帯外に 4 行以上残る」
// 節と節ごと帯外の場合のみ。行幾何は実測（CSS 68px。secPx 導出値 72px で組むと項目がずれる）。
// list モードでは使わない。無効化: CFG.CAL_VIRT_ROWS=false。winPass（80ms）から rewindow を呼ぶ。
// 検査: img-spec §101（slotWin101/slotBand101/slotReach101/slotBack101/slotLayout101）。
// §100 v2.59: サムネイル実体化の帯 = ビューポート ∩ 箱 ∩ セクション（winPass）。
// §19 の箱高さ非拘束レイアウトでは box 矩形が全項目を覆い（10 万件で 64,046px）、ページ窓内
// スロットを全て実体化していた。スロット自体（.ir-thumb 空 div）は secPx/節間隔契約のため残す。
// タグバッジ（.ir-tgline）は buildThumb で生成・releaseThumb で除去（paintBadges は !r.built で作らない）。
// innerHeight が取れない環境のみ従来の箱矩形へ退避。検査: img-spec §100（bandImgOnly100 ほか 5）。
// §99 v2.58: OPFS 実在＝受信済み。room_app._heldAdopt(ctx, cap, only) は metas∖mset（ゴミ箱除く）を游標で巡回し、
//   store.has(h) が true の項目を collection.adopt で採用 → saveManifest → sheet.rebuild → setItems → sync.onManifestUpdate。
//   呼び出しは部屋起動（HELD_SCAN_CAP=2000・非同期）／§90 の 15 秒巡回（HELD_TICK_CAP=500）／ビューア store.put 直後（only=[h]）／一括 DL 後。
//   sync_mode: _fetchOne 先頭で store.has を見て _held に記憶し取得しない（_fetched に数えない）。取得完了はモード共通で onAdopt（keepAdopt 相当）。
//   _holders は自 uid を除外（自宛 Q はセッションが echo を無視して STALL するため）。room_calendar.fetchBody は bodyOf を先に試し、transfer の holders からも自 uid を除外。
//   保持者化（manifest 採用）は RoomApp.HELD_MODES=['keep','sync','server'] のときだけ（keepAdopt と _heldAdopt 先頭で判定。§41 の normalNoAdopt を維持）。
// §98 v2.57: 部屋設定の分裂修正。room_app.pushC(ctx) は sendFrame 前に ctx.session.adoptConfig(o) を呼ぶ。adoptConfig は受信側と同じ _onC(o, self=T)（self では roomUpdate を再 emit しない＝pushC⇄roomUpdate 聴取による C 二重配信の防止）。採用条件（cg 単調・xorig 一致・§50 del 検証・§6.9 競合扱い）が配信元にも掛かり、_pw/_pwSalt（月塩へ正規化・§6.5）と room.srvOn/oa/mx/claim/cg がセッション側へ反映され _saveRoom で room.json と一致する。修正前の不具合: 「パスワード発行」(§6.3)は ctx.room だけ更新して C 配信+room.json 書き込み、採決(§6.2 検証 3)・J 検知時の _sendC 再周知・§6.8 srvOn 判定はセッション側の古い値を使い、発行後の新 pw を作成者自身が gate=pw で拒否（在室者 ok:true／作成者 ok:false の間歇失敗＝img-spec §40）。img-spec 検査4件(cfgSrvOnSession98/pwSeedAdopt98/issuedPwJoin98/oldPwReject98)、監査は §35 の deny ログ。
// §97 v2.56: 採決の遅到着救済。_armVoteTimer(mult) は REQ_TIMEOUT 周期で W を 2 回再送(2 回目以降は _resendW で at/ho/hor 再計算)し、lg.late で REQ_TIMEOUT×2 の遅延採決窓を開ける(既定 3 周期=32s)。窓終端で _endVote: 0 票かつ §96 条件なら _recreateAuth で認証、それ以外は従来どおり _failLogin(auth.fail/noMember)。ok:false は従来どおり即不 OK。
// §96 v2.55: 空部屋での再参加成立（判定は §97 で採決窓終端へ移動）。room_session は従来どおり W を配信したうえで _recreateAuth(lg): got 0 名・roster 空・平文 pw 提示・proven(room.json の seed==lg.seed)・!_cDiff・room.conflict なし・cr!=自 uid なら cr=自 uid/cg=現在 で再作成→_authOk 前に roomUpdate(cr/cg/nm/pw/pwSalt/srvOn/xorig/oa/mx)を emit し room_app の authOk で C 再周知。login 前半でも採決窓前でも判定しない(在室者いる部屋で cg が進み他機が §6.9 で強制ログアウト、§50/§57 検査で実測)。rid は部屋名ハッシュで pw を含まない(§8.4)ため proven を必須化(部屋名だけの cr 奪取防止)。room_app は online&&!authed&& !_loginGave の間 .ir-authwait 帯(msg.auth.waitMembers 再利用)を paintAuthWait で表示、tryLogin は ctx._loginGave を管理。img-spec 検査7件(aloneRecreate96/aloneCr96/aloneJoiner96/aloneJoinerThumb96/wrongPwGuard96/authWaitShown96/emptyRoomNoProof96、authWaitShown96 は NOK 応答が速いため空部屋で確認)+§40 に keepAuthed40/normAuthed40(認証実検査、採決は負荷下で 1 分近くかかるため 90s 許容)、kDiag に a/cr、診断は activeCtx() null でも落ちない
// §95 v2.54: setItems の soft 反映(表示DOM・スクロール保持)。CalView.setItems(items,soft) が構造同一(モード+セクション单元列+单元内h10列の同順同数)なら it/bk/sec[].v の項目オブジェクトだけ差し替え true、单元増減/並び变化/窓未生成なら従来 reb で false。日バケット算出は bkt() と共用の _buckets(arr) に抽出。RoomCalendar は soft 適用時 _softSync() で mounts の _irc.it を差替え、添付源が変わったコマだけ releaseThumb(<img>/objectURL のみ開放・el 保持)→winPass が再実体化、grey/badge/prog は再評価、el と項目が対応しない場合は従来再構築へ退避。添付源キーは _srcKey(it) に単一化(irc:<uid>.<idx>.<cell> / irb:<h10>、buildThumb と共通)。list 様式は行→内側 .ir-thumb。シート再交換では dropSlices(uid,idx)(irc:<uid>.<idx>. 接頭辞の cache 回収+表示コマ窓外化)を sheets イベントで setItems 前に呼ぶ(soft 化で暗黙 release が消えた対策)。img-spec 検査6件(softMade95/softKeepScroll95/softNoThumbChurn95/softSwapInner95/softSliceReplace95/hardRebuild95、CH/FF 実測)。既定レイアウトはページ全体スクロール(§19)で箱は不動のため検査は list 様式+window.scrollY
// §94 v2.53: 保持者不参加→サムネ添付解除(attachThumb: peerMap 保持者が collection.online に無ければ未添付→genFromBody が OPFS bodies/<h10> 一発取得で生成)+pull() は offline holder へ P 要求せず即生成(6s タイムアウト廃止)。participants→setItems で復帰
// §93 v2.52(docs): landing.html H2 に Caddyfile 法(ImgrmCaddyfile 生成+caddy run --config)追記。Setup.md/setup.html A3 は既出で変更不要
// §92 v2.52: 結合低減。private 到達排除(session.state/claimPk/sync.pumping/cal.onModeRequest 複数購読)、Hibernate は capability 注入、thumb_pull.js(§66 要求/応答+台帳)と tag_sync.js(TG ビルダー+merge 純関数)を新設、room_app はブリッジのみ(3141→3057 行)
// §92 補記: http-10m の http10ChunkedLowMem は連続スイート実行時の GC 時期で Δrss が揺れる(閾値15MB、単独3走で4.9/-0.1/5.3MB)。失敗時は単独再走で確認
// §91 v2.51: OPFS.ap をパス単位 promise チェーンで直列化(並行追記の seek 衝突で meta 行消失→後参加の M 再周知 4 件中 1〜2 件しか残らない不具合修正)。img-spec metaLateJoinAll/thumbLateJoin4 追加
// §90 v2.50: 本体所持画像のサムネイル欠落を ctx.thumbScan で定期補完(15s/回、3件ずつ、manifest 游標巡回・60項目上限)。setThumb→rebuild(送出)→setItems。dispose で clearInterval
// §89 v2.49: +N 件=CSS .cal-more(明色--ir-btn/角丸8)。末尾の空月/週のみ _trailEmpty で secPx=0・非描画（+N 下 101→50px≈2 行）。本日・day/list 空日は従来維持(img-sec 契約)。fitTail 実験は撤去
// §88 v2.48: 複数登録は collection.beginBatch/endBatch で share の changed を末尾 1 回に合成（サムネイル更新 setItems・同期 pump を 1 回へ）。finally で必ず解く。img-spec batchChangedOnce
// §87 v2.47: 一括DL/サムネだけ取得/タグ同期=フォント50%・pre-line 2 行化（locale \n）・高さ維持(min-height 40)+data-act フック。スマホ幅は左スペース 16→2px(media ≤767)
// §86 v2.46: 縦長画像モーダルは fit 時の画像高さ上限を「モーダル高さ−その他行の実測値」(--fit-h, JS 計測) に変更、下端をスクロールなしで視界へ。native/zoom は従来通り。img-mobile tallModalFits
// §108 v2.67 サーバー側（TMiniWebServerES.js）: 接続枠を HTTP と WS で分離。MAX_CONN は HTTP のまま
// （§80/§85 の「古い HTTP から閉じる」は維持）で、tMWS を持つ接続は LRU 対象から除外し TMWS_MAX_WS（既定 64、
// 0 で無制限）で最後に受信した古い順に閉じる。WS 側の整理（無応答見切り＋上限超過）は TMWS._wsSweep に集約し、accept/close 時と周期巡回の両方から呼ぶ。周期巡回が触るのは WS だけ（_wsKeepAlive + _wsSweep）で、HTTP の MAX_CONN 追い出しは accept/close 時のみにして従来のタイミングを維持する（周期で実行すると待ち受け中の転送を切る恐れがある）。周期巡回（start() で setInterval、stop() で解除、
// 間隔 max(5000, TMWS_WS_PING_MS/2)）で TMWS_WS_PING_MS（既定 20000、0 で無効）ごとに PING を送り、
// TMWS_WS_STALE_MS（既定 60000）応答のない WS を close(1001) で解放する。TMiniWebSocket.lastRx は
// receive/_bufferMessage/バイト到着で更新。クライアントの CLOSE には同じコードで応答してから閉じる
// （RFC 6455 §7.1.1。sendCore は _closed 後送らないので**応答→_closed=true→socket.close()** の順が必須。
// 応答しないとブラウザが CLOSING のまま留まり再接続も枠解放も進まない）。検査は browserTest/tests/ws-conn108.mjs。
// §85 v2.45: 転送中断根因 = MAX_CONN の LRU 追い出しが応答送信中接続を destroy。既定 10 維持+TMWS_MAX_CONN ノブ（npm server 系は既定 256、スイート fixture は 10 上書き）+送出完了 2s 無活動ゾンビ接続の自前解放。close 遅延 100ms・ガードは chat POST 喪失のため元運用。Caddy 側設定は変更不要
// §84 v2.45: HTTP 送出保証 = 新規スイート browserTest/tests/http-10m.mjs（:8123 自前起動・4KiB チャンク配信の 48 回送出ハッシュ一致/平均 0.16s、RSS プラトー判定・6 並列低メモリ・abort 後 _conns=0・fd 増減なし）。**サーバー修正 1 箇所（ユーザー承認）**: TMiniWebServerUtil.rfNode の fs.open 失敗時に r() 未呼び出しで await が永久ハング→接続/Promise 残留リーク、return r() で解消（検査 rfNodeErrResolves で固定）。dev サーバー反映には再起動。
// §83 v2.45: 10MiB 転送保証 = 新規スイート browserTest/tests/img-10m.mjs（8 検査・固定シードノイズ PNG 9.9MB・ビューア P2P 取得でバイト一致/OPFS 保持/再読即応、~3 分）。境界契約: WS 1 メッセージ MAX_MSG_SIZE 16KiB（サーバー）に対し p2p_file MAX_FRAME 15000B で自粛（CHUNK_RAW は 8192 既定・増やさない）。受信 budget=REQ+STALL+c×(GAP+60)（§44）が遅い回線で不足時は ir_const 側（GAP/budget）で吸収、サーバー無変更。
// §82 v2.45: QRTool.withCaption(src, text) — QR canvas 直下へ 1 行(fs)空けて中央 1 行キャプションを描く新 canvas を返す（DL PNG のみ焼付: qrInto の PNG ボタンと _qrOffer の 2 枚、text=`IR.APP_NAME + ' ' + ファイル名`）。不可時 src 返却。画面 QR は無変更。img-spec §66 +3 検査（IHDR 高さ>幅・y≥w 帯の黒点・焼付 PNG の verifyCanvas 復号）。
// §81 v2.44: QRScan.camera(onFound, opts={mount?}) — mount 指定時は video をその要素内の可視プレビュー(ir-campv/ir-camon)として接続、未指定は従来の画外接続のまま。stop は mount 有無に関わらず video 除去+track 解放。room_app.scanFlow は .ir-camwrap 枠と scan.cam.hint（試行時表示/camFail で隠す）を持ち camWanted で連打ガード。CSS に目標枠・走査線（reduced-motion 配慮）。img-sec +5 検査（fake camera・chromium のみ）。
// §80 v2.43: offload モード（OffloadMode: サーバーモード参加者の manifest 宣言確認後に Collection.release(h10)=manifest 解除+bodies 実削除・meta 保持・他部屋参照は entryOnly・transfer touch 除外・done 台帳）。トリガ=M burst/J/authOk/participants/モード切替。thumbs ボタン syncHdr 参加_dependent 化+mkShell 末尾 syncHdr 即実行。潜在 3 修正: SyncMode._holders が holdersOf の {uids,offline,allDeparted} を配列扱いで常に空だった(§9.9/§5.7 の自動同期が従来不動)、uids 参照へ・onManifestUpdate 末尾に自動 pump + room_app の refreshMetas 完了後 250ms デバウンス再構築(syncRebuildSoon)・サーバー取得後に本体保存+manifest adopt の欠落(SyncMode.onAdopt=null フック追加, room_app で keepAdopt 接続)。ログイン radio 5 番目 offload, select ir-hmode に offload。MODE.<rid> に keep/offload。
// §79 docs: --disable-redirects は v2 全安定版(2.0.0-2.11.9 実測)で有効。unknown flag 報告は beta/rc・フォーク征兆 → caddy version 確認 + Caddyfile 代替(auto_https disable_redirects/local_certs・--adapter caddyfile 必須例・両端実測 200)を Setup A3/CertTrust 表/landing に。
// §78 docs: ガイド中文混除去（开关→鍵・信任→信頼・署名的→署名した・则是→場合は・復建→再構築・全ファイル 0 確認）。setup_html.mjs 丁符正規表現修正（A2.x 完全一致）再生成。
// §77 docs fix: caddy reverse-proxy --from :8443 は平文 HTTP 配信（Firefox 'SSL received a record…' の原因・v2.11.9 実測再現）。正 = --from <LAN-IP>:8443 + --disable-redirects（非 root で :80 bind 失敗回避・internal CA・wss 101 透過実測）。Setup A2.1/A2.3/A3/A5・landing/pico2・CertTrust 表に反映、生成 HTML 再生成。
// §76 tools: 受信ページ QR 再表示（location.href→canvas→PNG img・Blob URL 追加 export）・e モード（PBKDF2 150k+AES-256-GCM、--pass/--no-pass/TTY 対話 hidden）・n=（--name、b64url、既定 root.crt・後方互換）。img-ca 20 検査（QR 復号=href 一致・誤 pass 拒否・非 TTY 無聞）。
// §75 tools: tools/caddy_ca_qr.mjs（root.crt→deflateRaw→b64url→<base>#d=…、QR=同一ライブラリ data:URL 追加 export・jsQR 往復内蔵・--png/--plain/--base/--level/--quiet）+ wwwroot/landing-ca.html（#d/#p 受信・DS 優先内蔵 inflate 代替・SHA-256 指紋・root.crt DL・hashchange）。e2e img-ca.mjs 14 検査（file://）。CertTrust §1/Setup A2.1 導線。
// §74 docs: CertTrust.md 新規（Caddy root.crt/オレオレ imgrm.crt の端末別信頼手順・トラブル表）→ tools/setup_html.mjs 汎用化（TARGETS 既定 2 対象、md→html リンク張替+h1 標題化）。Setup.md(3)/landing(1)→CertTrust.html、CertTrust.html→setup.html(2)。バランス検査済。
// §73 追補: landing.html から Setup.md 参照を全廃し setup.html へ（7 箇所・A2.1/A2.2〜A2.3 見出し参照も setup.html 表記。Setup.md 自体の正は不変、pico2/footer の Setup.md 導線は維持）。
// §73 docs: tools/setup_html.mjs 新規（Setup.md→setup.html 自動生成、mini md 変換+landing style 流用+pre.cmd 📋、丁符 18・表 4・cmd 10）。landing C 節図を ASCII→CSS .flow/.fnode/.farrow 化（900/390px DOM 計測 OK、box-art 0）。相互導線 Setup.md 先頭/landing/pico2。
// §72 docs: Setup.md にミドルウェア公式リンク（Node.js/Caddy/OpenSSL/nginx/systemd/Ubuntu/RasPiOS/avahi）と A2.3「LAN IP のみ」IP SAN 証明書信頼手順（端末別表・--regen 注意）。landing/pico2 の H 節・warnbox にもリンク+A2.3 導線。アプリ無変更。
// v2.42 §71: 新ファイル TMiniWebServerES/SampleServerTLS.js（net→tls 実行時差し替え、既存サーバー無変更。openssl 自動生成 SAN=LAN IPv4 全部・825 日・--regen・certs/ 0600、port 既定 8443）。クライアント isLanHost/wsLanOk+CFG.WS_LAN_ONLY（wsForm/viewCfg/#ws= の 3 ゲート、msg.ws.notlan。リンク LAN 外は無確認で無視）。session certHint→msg.ws.cert（wss 初回失敗のみ 1 度）。テスト lan71Hosts/anchorWsNotLan(Toast)/anchorWs は 192.168.97.7 へ、img-tls.mjs 新規 11 検査（TLS 自前起動 18443+ignoreHTTPSErrors）。Setup A2.2/A5・landing H2 TLS 1 行。
// v2.41 §70: css fit ビューア中央寄せ+非スクロール（.ir-imgwrap.fit flex/overflow hidden/max-height max(160px,92vh-260px)、img 同上限+margin auto）。native/zoom は従来（inspect 用スクロール可）。テスト fitCentered/fitNoScroll。
// v2.40 §69: RoomSession.msToUtcMonth(ts)/monthPlan(nx) を静的公開（_armMonth はこれを使用）。img-spec §69: mo69Year（12/31→1/1 nx=6000）/mo69LeapFeb（2028-02-29→3/1=12h+余裕、平年と同式）/mo69Salt（202612→202701, 202802→202803）/mo69Plan（fire 境界と ms 安全域 5 点）/mo69Wired（実 _monthNext）。
// v2.39 §68: _armMonth 段階再設定（nx>2^31-60000 は 86400000ms で再計測 step、以内で実タイマ）。session._monthNext 公開。テスト month68（>24.8日環境で 3s 後も authed）。viewCfgForm に接続設定節（ir-wsb2/適用/サイト既定、WSBASE 保存）。テスト wsCfgApply/wsCfgDefault。
// landing §67: landing.html に H 節（H1 Ubuntu / H2 RasPiOS / H3 ufw+systemd+検証、NodeSource・Caddy・npm install 禁止の各ワンライナー、丁符 H*）。pre.cmd に copybtn 📋（clipboard→execCommand フォールバック、✅/⚠️）を JS で全自動付与（landing-pico2 も）。footer/仕様表 v2.38。書き込みは encode 先行→tmp→os.replace 運用化。
// v2.38 §66: doCreate→_qrOffer（confirm→URL QR+PW QR の PNG 2 枚 DL、imgroom-qr-{url,pw}-<nm>.png）。IR.P='p' フレーム（q 依頼/h,i,n,d 断片 b64url 5500・40ms 間隔）、保持者が本体→ImgProc.thumb 即時生成、room_app._thumbSync（6 件バッチ+6s、roomItems の inManifest=false 対象、peerHolds から holder、sheet.setThumb）+ ヘッダ btn.thumbs.get。Y.B2U は文字列変換（bytes→b64 は Y.u2B）。テスト §66。
// docs/ios_safari_compat.md: iPadOS/iPhoneOS Safari 非互換棚卸し（丁符 A-I）。実測: LAN http origin では crypto.subtle/OPFS/persist 消失→認証クラッシュ（iOS 限らず）。structuredClone(static フィールド)=iOS<15.4 で起動不可、:has()=15.4+、CompressionStream ガード済み縮退、persist()=16.4+。保証ライン iOS 16.4+。是正案4件+実機残課題5件。
// landing-pico2.html: Pico 2 W/Kaluma 1.2.1 セットアップ紹介（A-I 丁符、landing.html と同 CSS・同電話サポート規約）。手順の正は Setup.md B 節。landing.html CTA と Setup.md 冒頭に相互リンク。
// landing.html 丁符: 全 h2 に A〜G、h3/h4/手順行に 文字+番号（A1-3・B1-6・F1・G1-3・G4-7=4 シチュエーション）、.tally バッジ・.supnote 電話サポート注記。口頭で 3 文字以内の参照場所を示す（v2.36 §64 追補）。
// landing.html（ルート・静的公開用）: 「バックアップのとり方とレストアのしかた」節 = 備え 3 種 card + シチュエーション 4 種の行動手順 table.st（home ガイド txt.help と対応）。footer/仕様表の版表記 v2.36。
// v2.36 §64（追補）: home() 末尾に details.ir-help（summary=t(lbl.help), 本文=t(txt.help) を innerHTML）。ロケール ja/en に lbl.help/txt.help 追加（備え 3 種=鍵ファイル・URL/パスワード記録・保持端末/一括DL、レストア 4 situ=スマホ交換・サーバー機材交換・故障読出可・故障読出不可＋最後の保持者消失で画像復旧不可の明記）。テスト helpBackup（waitForSelector 付き）。正は分割ファイル（wwwroot/one/ は §63 の生成物、要再生成）。
// v2.36 §63: share() の newEntry=false で重複（同一部屋再投稿）判定 → Toast(msg.dup) + .ir-thumb.ir-dup を 3.2 秒付与（@keyframes ir-dupblink saturate 1↔2.6 .55s×6）。i18n msg.dup。ビルドは tools/imgroom_bundle_lib.mjs（rollup inlineDynamicImports + terser minify, 依存は tools/deps/ 隔離, npm --cache ./.npm-cache）→ tools/imgroom_one.mjs が wwwroot/one/imgroom.one.js + img_room_one.html、tools/imgroom_allinone.mjs が wwwroot/one/img_room_allinone.html（CSS/JS インライン）を生成。正は分割ファイル、one/ は派生物。project.json に imgone/imgallinone/imgbuild。
// v2.35 §62: join フォーム各入力の直前に span.ir-flbl（小さな左上ラベル・i18n 既存文言）。ir-keylbl flex-basis:100%（ラベル独行・鍵 2 ボタン同一行保証）+ lbl.key.delegate=「部屋作成者の移譲」。ログイン行=ir-row ir-loginrow、.ir-loginrow .ir-btn:not(.ir-bigbtn){align-self:stretch}（QR=ログイン同一高さ）。lbl.mode=データ取得モード、msg.session.mirror=…既に一度参加…。テスト: fldLbls/qrBtnH 追加、keyRowLine アンカー「部屋作成者の移譲」へ。
// v2.34 §61: CalView.secPx は全モード実行数高さ（list: HH+10+4+rows*lrh+HH(+N24)、grid: HH+ceil(shown/per)*(ts+8)+HH(+N24)）。vl.page 全モード関数化、jumpToDay は vl._off[i] 基準。room_app: 作成者表示はタブ .ir-tabt/.ir-tabcr（.ir-crsub 廃止）、参加者バッジ click で .showt→.ir-ptm 参加時刻+作成者「部屋作成者」トグル。登录画面 ir-keyrow（lbl.key.delegate+鍵選ぶ+秘密鍵移動・.ir-keybtn 濃背景同一行）、.ir-frm .ir-remline flex-row+checkbox min-height:0 で同一行・行背景 .07。テスト: l51SecFit 26±8、pickTarget/pickJumpTop は _off 基準。VirtList.upd pgFn: lo=min(lo,visF)・後方延長基準 cur→lo（低セクション×高 viewport で可視ページ未マウント防止、img-sec scanAllSlots で露見）。作成導線=landing の部屋作成ボタン→ir-cn/ir-cuid/ir-cpw。
// v2.33 §60: VirtList.page は関数可（セクション可変高さ: 前置和 _off・pageAt 二分探索・窓の後方延長・refresh(force) 窓内再作成）。CalView list=secPx 実件数+0.5lrh 間隔、+N は vl.refresh(true)、buildSec list は空单元除外。room_app: paintCr=ヘッダー .ir-crsub「作成者 xxx」のみ（.ir-crinfo バッジ廃止・self 判定は ⚙️ 条件として内部維持）、paintParts は room.cr に 👑(.ir-pc)。emoji は \u{1F451}（\U は無効）。テスト: l51SecFit(48±8)/crSubShown/crBadgeInParts/crInfoGone、joinTimes・crBadgeHdr は装飾除去比較へ更新。
// v2.32 §59: landing に保存エリア節（挙動不変）。表は実パス準拠（OPFS: bodies/meta/trash/room.json/keys/claim/tagreg、IDB: imgroom_tagidx のみ、LS: 設定・参加日時・退避暗号文、SS: 復鍵）。Cookie/SW 不使用。消去=サイトデータ削除/DevTools Clear site data/アプリ内ゴミ箱完全削除・部屋削除（trash 30 日 §9.8）。他端末所持での復活・オリジン単位・鍵退避を注記。版数表示 v2.32 同期。
// v2.31 §58: 紹介導線（アプリ挙動不変）。landing.html=単一 HTML・外部依存ゼロ・href は実ファイルのみ。Setup.md=Node 版（npm run server・8080・wss 終端 Caddy 例・systemd）と Pico W 版（Kaluma・storage.setItem WIFI_*・build_flash/wwwload・http 直結 same-origin）の 2 系統。原理: https ページ+ws:// は mixed-content 遮断→Pages 併用は wss 必須、Pico 版は http LAN。検証 verify-landing.mjs（file://・href 実在・overflow なし）。
// v2.30 §57: _crSelfCheck(ctx, roomClaim) 厳格化＝鍵.uid===ctx.uid + 鍵 claim と部屋公式 claim 同一源(pk/sg/ct) + 再計算署名の公開鍵検証（ECDSA 非決定署名ゆえ sg バイト一致は不可）。pushC に claim 欄、_onC が room.claim 保存、_creatorFlow は room.claim 最優先＋確定時 pushC 再配信。_paintSelf（authOk/cr 受信/renderRoom(partsEl 生成直後)/_creatorFlow 末尾）で async 再評価→paintCr+syncHdr。⚙️ 部屋設定=room.cr===uid かつ (_crInfo 無きか self)。参加フォーム末尾 .ir-keyrow 右寄せ btn.key.move→_keyDl。submit は .ir-bigbtn(1.9em/#4a9eff)。テスト §57 は前寄せ（§56 の WSBASE はサイト既定で復元必須・hash goto は reload 要・署=\u7f72）。
// v2.29 §56: room_session._onWSClose は intentional 除外後 _everOnline 偽（初回接続不能）なら _emit('close',{unreach:1})+_snap+return（WSClient の再試行連鎖は継続）。room_app close ハンドラは d.unreach で msg.offline+msg.ws.unreach（『（Websocketサーバーに接続不能）』）連結。onJoinScan 冒頭 _qrRedirect(d)：http(s)+pathname 終端 img_room.html の URL QR のみ confirm→location.href（同パス hash 差のみは location.reload()）、中止=true で qrUnpack に進まない。テストは ir-wsb で死ポート 9443 適用再現+console 誤検知フィルタ。
// v2.28 §55: browserExtention/imgroomCompanion（MV3・background 二重宣言+content_scripts 2 本[アイソレ+MAIN world bridge]+bg.js[定期 reload/alarms when 式 daily job/downloads 収集/nativeMessaging)+options.js[TMIWR1 解釈・QR PNG 復号は内蔵 jsQR(jsqr/・await 形・type=module)で CH/FF 共通])。native-host/host.mjs=zip 中央目录解析(method0/8)→SHA-256 重複排除(.imgroom-hashcache.json)→extractDir→gen1..7 の差分コピー（削除同期なし）、stdio 4 バイト前置り+--cli。install.mjs で登録 JSON。テスト ext-companion.mjs は 3 層等価検証（A 実 zip+host/B addInitScript 文字列版で content+bridge 注入+C bg.js API スタブ）。headless shell は拡張不可・full chrome は環境 SIGTRAP。
// v2.27 §54: room_app ヘッダー e.tgs(タグ同期・部屋 views のみ)/e.help(?・常設)+helpForm()。フレーム IR.TY='y': q 依頼→各参加者が a {to,id,seq,la,v:[[h10,tg]]} 150 件/断片でタグのみ応答→依頼側は la 全達 or 6s で _tgFinish→_tgMerge(union・max16・未所持無視)→setTags(保存+M 中継+索引再生成)。単独参加は alone トースト。room_session _onFrame に case 'y' 透過必須。ir_const APP_NAME/APP_VER。既知 UX: ログイン失敗直後は部屋シェル+再試行ボックス残留→テスト joinOpen5x はログアウトで home 復帰から参加。
// v2.26 §53: cal_view pgPx list=HH+10+4+min(cap,max(bk.v.length))*lrh（一律高さ維持）。pgEl list は hdEl.style.marginBottom='10px'。CSS .cal-list{flex:1 1 100%}・.ir-lme。room_calendar uid セルは it.mine で span.ir-lme=t('lbl.me')（ja （自分）/en ' (me)'）。テスト l51Gap・l51Cells の全角括弧は \uXXXX エスケープ。
// v2.25 §52: TagIndex(wwwroot/modules/imgroom/tag_index.js)=IndexedDB imgroom_tagidx::tags keyPath['rid','tag','h10'] 索引 rid/ridtag。room_app.tagIdx が ctx.setItems 経由で参加/タグ変化をデバウンス500ms rebuild(全行再構築)=消失時自己修復。操作失敗は _heal(deleteDatabase→再生成)だが DataError/SyntaxError/TypeError では heal しない。絞り込み=hashesForTags(ridtag only([rid,tag]))→ctx._tgHashes→setItems filter。renderRoom の ctx.tfr(.ir-tfilter)+_tagPaintFilter、chip OR・_tgSkip でループ防止。_purgeRoom で dropRoom。IDB 不可時のみ _tagTagsMem/_tagHashesMem フォールバック。
// v2.24 §51: RoomCalendar.setListMode/setBadge/setCols + _mkSwitch(cal.bar)。CalView md に 'list' 追加(日ユニット・headNote=列名ラベル・pgPx は lrh 固定高)。mounts の要素が行になりうるため _irc 走査は必ず _thumbsOf() 経由。items は collection.viewEnrich で ts/uid/nmP/tg 補強。cfg: LIST_VIEW/TAG_BADGES(既定 false)/LIST_COLS(既定全 1) は AppSettings.setNested でブラウザ保存・全部屋共通。renderRoom の setMode(CAL_VIEW) は !ctx.cal.listOn のときのみ。room_app.viewCfgForm() が chk-lc-<key> 6 種。
// createForm 初期値(§27 lastDef+withTs)は **フィールド空のときのみ**適用(v2.23: 非同期解決後に入力を消すレース修正)。
// MODE 記憶: tryLogin 成功/.ir-hmode 変更で setNested('MODE.<rid>') と 'MODE.nb.'+nb。読み取りは
//   **cfg.MODE[rid] / cfg.MODE.nb[nbK](ネスト)**。applySel は記憶があるときのみ radio 触る
//   (記憶なしの手動選択上書き禁止—keepAdopt 崩した実例)。MODES は room_session ローカル(room_app 不可)。
//   v2.16 §43: viewer は .ir-navz 帯（左右 1/3）で全項目 ts 降順の前後切替（未保有は fetchBody、周回）、
//   単クリック 300ms 遅延／連続クリックと中央 2 クリック（320ms 以内）で enterFs。←/→ は全画面でなくても navStep。
```
- 起動順: `OPFS.i('imgroom')` → `AppSettings.init(CFG)` → `I18N.init(state LANG)` → i18n pack 登録（`./locales.js` に ja/en 辞書同梱可）→ ヘッダー（使用量/モード/言語/ゴミ箱/一括DL）→ ルーム一覧（ホーム）または hash 部屋指定ならログイン画面 → 認証後タブ + RoomSession/各モジュール生成。
- URL クエリ上書き: `GRID_COLS/GRID_ROWS/CAL_VIEW` のみ（非永続）。
- `img_room.html` は最小構成: `<script type="module">import {RoomApp} from './modules/imgroom/room_app.js'; new RoomApp().boot()</script>` に相当する 1 行。

---

## 附表 A: i18n キー（最低限・両言語必須）

app.title / hdr.usage / hdr.mode.normal / hdr.mode.sync / hdr.mode.server / hdr.lang / btn.trash / btn.bulkdl / btn.logout / btn.login / btn.create / btn.qr / btn.pw.issue / btn.oa.manage / btn.srv.toggle / lbl.username / lbl.password / lbl.mode / msg.auth.waitMembers / msg.auth.fail / msg.auth.noMember / msg.auth.srvDisabled / msg.creator.otherAdmin / msg.room.recreated / msg.conflict.blocked / msg.month.expire / msg.offline / msg.fetch.progress({n},{m}) / msg.fetch.fail / msg.share.tooBig / msg.share.ok / lbl.trash.empty / btn.trash.purge / btn.trash.empty / msg.trash.sweep / lbl.sync.footer({total},{fetched}) / btn.autodl / btn.autodl.clear / msg.autodl.cleared / lbl.participants / lbl.pastParticipants / lbl.opfs.total / lbl.opfs.room / msg.offline.gray / msg.zip.part({n}) / msg.qr.verify.fail / msg.scan.cameraUnavail / msg.scan.paste / msg.settings.saved

実装で追加キーが必要な場合: **ja/en 両方に同時追加**し、追加キー一覧を実装報告に含めること。

## 実装報告ルール（各担当）

1. 担当ファイル一覧と行数
2. この契約からの逸脱（あれば理由と、仕様/契約のどちらを合わせたか）
3. 追加 i18n キー一覧
4. 未実装の TODO とその理由

---

## Node.js 常駐ノード（nodeClient/） — v2.73 §114

ブラウザ版のサーバーモード（§5.7）と同等の動きをする画面なしクライアント。ブラウザ側モジュールを
そのまま Node で import して wire 互換を保つ（独自の通信・転送実装は持たない）。

### ir_node_shim.mjs
```
import するだけで global に self / window{btoa,atob} / location{origin,href} を用意する。
CompressionStream/DecompressionStream/WebSocket が無ければ import 時に throw（Node 22 以上を要求）。
location は wwwroot/const.js がモジュールスコープで読むだけのプレースホルダ。実接続先は
ir_const.setWsBase() で決める（--base から正規化して呼ぶ）。
```

### ir_node_store.mjs
```
class NodeStore {
  constructor(root)                      // 保存ルート（既定 ./srvdata）
  p(rel) -> 絶対パス                      // root 外への脱出は throw
  isEf/read/readText/readJson(rel,dflt)   // 不存在は null / dflt
  write(rel, data|u8|string)              // mkdir -p 後、`<path>.tmp<pid><n>` → rename（原子的）
  writeJson/del/list(rel)/mkdirp
  heldH10() -> string[]                   // bodies/ 直下のファイル名（= h10）
}
```
- 保存レイアウトは `STORAGE` と同じ相対語彙: `rooms/<rid>/manifest.<uid>.json`, `bodies/<h10>`,
  `meta/<h10>.json`。ブラウザの OPFS と**ディスク共有はしない**（相互運用は wire 上のみ）。

### ir_node_qr.mjs（§115: canvas 抜きで QR を作り、復号まで検証する）
```
qrMatrix(text, level='H') -> QRCodeModel   // qrcode.es.min.js の makeCode 内部モデルを drawer 差し替えで取得
toSvg(md, cell=8, quiet=4) -> string       // 自前 SVG（path で黒モジュール）
toAscii(md, quiet=2) -> string             // 端末表示用（モジュール 1 行=1 行、横 2 文字）
toRgba(md, scale=4, quiet=4) -> {data, width, height}
verifyQr(text, level='H', scale=4) -> Promise<{ok, decoded, modules}>   // jsQR で復号して原文照合（この jsQR ビルドは Promise）
```

### ir_node_client.mjs（CLI。export なし）
```
内部関数契約:
  connect()                        // WSClient + ENTER/HB/HB 破棄 + 再接続（ws_client 標準）
  startAuth()/sendW(again)/maybeEndVote()/authOk()/fail()   // §6.2 参加側。need は認証窓で見た J の uid
  voteFor(o, fromUid)              // §6.2 採決側。mode/salt/srvOn/origin/pw を審査して O{to,anonce,ok}
  announce()/mPages()              // §7.4 M（1 ページ 64 件。sheets は空=スライス非配送）
  queueAutodl()/holdersOf(h)/pumpDl()  // 自動 DL は直列（IN_TRANSFERS に従う）
  onMsg(envelope)                  // transfer.feed() で処理済みを除外後、J/B/M/X/W/O/C をここで処理
  shutdown(code)                   // B 送出 → LEAVE → manifest 保存 → exit（SIGINT/SIGTERM でも同じ）
  emitQr()                         // §115: qrPack ペイロードで qr.svg + invite.txt を書き、復号検証して ASCII QR を出す
  sendC(again)                     // §115: 手元に部屋記録があるときだけ C を配信（§103 の crat/ho/hor/anonce/cratSalt 付き）
```
- **設定ファイル**: `--config <path>`（JSON）。解決順は CLI > ファイル > 環境変数。キー一覧は README と仕様 §115。
  `data`/`qrOut` の相対パスは設定ファイルのディレクトリ基準で解決する。
- **部屋作成**（`create`）: 部屋名・pw が無ければ生成し、`room.json`（ブラウザ版 doCreate と同じ形）と
  `created.json`（0600、`{rid,nm,nmRaw,pw,at}`）を書く。次回以降は `created.json` を再利用して同じ部屋に入る
  （`force` で作り直し）。作成時の `srvOn` 既定は ON。
```
- `FileTransfer` へは `send = s => ws.mk('C', s)`（アプリ層=chat）。`transfer.feed(msg, fromUid)` が
  Q/H/A/G/K/`~chunk` を吸収し、残りを `onMsg` が見る。`transfer.onNeedBody(h10) -> 'nf' | {ab,n,t}`。
- `h10` の再検証は `Y.B2U(H.d(u8, rounds))`（ブラウザと同一実装。rounds=CFG.HASH_ROUNDS）。
- **seed は `AuthChallenge.seed(pw, 部屋名b64url, salt)`**（実コード room_app:1347 / room_session:1306 に合わせた。
  仕様 §4 の `ridB64U` 表記との差は仕様 §114 に注記済み。`--rid` 単独では認証不可）。
- サーバーモード参加の可否は既存メンバーの採決（`room.srvOn`）で決まる。ノード側の既定は
  `--srv-on on`（部屋の `C` で知るまで暫定）。採決者 0 名のときは `--allow-empty`（既定 on）で単独認証。

## リレー側の起動時設定（v2.76 §117）

```
TMWS_LOG=on            Utils.js の STATE.d を true にして D() を復活させる（既定は OFF。
                       1 フレームに複数回のログ＝中継スループットのおよそ 35〜40% を使っていた）
TMWS_MAX_MSG_SIZE=…    WebSocket の受信 1 メッセージ上限（既定 64*1024。超過は close(1009)）
TMWS_MAX_WS / TMWS_WS_STALE_MS / TMWS_MAX_CONN（従来どおり・§108 の接続整理）
```
- クライアント側の送出上限は `IR.WS_MAX_BYTES`(15360) と `p2p_file.MAX_FRAME`(15000) のまま。
  chunk 素 10240 バイトならアプリフレーム約 13.7 KB・信封込みで約 13.8 KB なので、
  **サーバーを 16 KiB 上限のまま動かしている古いデプロイでも §117 の pacing はそのまま動く**（実測）。
- HTTP 静的配信の毎リクエストログ（`at parseFirstRow:`、`ファイルです Stats{…}` など）は `D()` 側へ降格した。
  `L()`（警告・エラー）は常時出力のまま。

## 総当たりスイート img-spec の運用（v2.77 §118）

- `browserTest/tests/img-spec.mjs` は節ごとに `SECTION <label>` を出力し、最後に
  `SPEC OK` / `SPEC CHECKS <到達検査数> FAILED <失敗数>` / `PARTIAL-FAILS:` を出す。
  結果を見るときは `SPEC OK` の有無と `FAILED 0` を基準にする。
  基準は chromium 実行とする（firefox は v2.77 時点で §48 と v2.45 節に未達項があり、仕様 §118 既知に記録）。
- トップレベルの `await` が落ちると `uncaughtException` ハンドラが
  「停止した節名 + 直近 6 ページのテキスト状態（URL・`ir-nm` の個数と可視矩形・ボタン一覧・
  `activeCtx()` の rid/authed/mode）」を `DUMP[…]` として出してから `exit(1)` する。
  新しい検査を追加分で例外を投げやすい箇所（フォーム待ち・参加手順）に入れるときは、
  `ck(...)` で失敗を記録して **節をまたいで throw しない**こと（§46/§51 の `joinOpen5x` 参照）。
- 参加フォームが一瞬開かないレースは既知で残る（§118 のガードで節単位に分離し、
  `DBG51` / `DBG52` に状態を残す）。アプリ側の真因を追う場合はそのダンプを使う。

## ユーザー向け説明の置き場所（v2.78 §119）

- 紹介（LP）: `landing.html`。節番号 tallies（A〜I）で構成し、`#secI` に
  「サーバーモードと Node.js 常駐ノード」を置く。相対リンクは実在ファイルに限る
  （`browserTest/verify-landing.mjs` が `miss` として検査）。
- アプリ内マニュアル: ホームの `details.ir-help`（`summary` = `lbl.help`、本文 = `txt.help`）。
  **`txt.help` は `wwwroot/modules/locales/ja.js` と `en.js` の両方**に同じ見出し構成で入れる
  （片方だけ足すと英語表示で情報が欠落する）。サーバーモード／Node.js 常駐ノードの説明もここにある。
- 運用マニュアル: `README.md`（サーバー起動設定 §117 と常駐ノード §119 の節）、
  常駐ノードの詳細は `nodeClient/README.md`。
- 検査: `node browserTest/verify-landing.mjs` が `srv-ok`（本文に サーバーモード／常駐ノード／
  `ir_node_client.mjs`）、`secI`、`stor-ok`、`overflowX`/`mobileOverflow` が false、`errs` 空を検査する。
  節や語を変えたらこの検査も更新すること。
- 節番号 tallies は末尾に増やす（v2.79 で I・J）。モードの選び分け図は `#secJ-cards` の `.fnode` 4 枚と
  `verify-landing.mjs` の `secJ` 検査で結合している。カードの文言はアプリのモード表示
  （`mode.normal.fetch` / `mode.normal.keep` / `mode.sync` / `hdr.mode.server`）と揃える。

## 一覧の再構築方針（v2.80 §121）

- `CalView.fill` は節内行窓のスライドでは**全消ししない**。展開状態を `_rng` に持ち、
  行幾何・項目配列・件数が同じで全ノードが `isConnected` のあいだは `_fillDiff`（差分のみ）で
  項目ノードを保つ。条件を崩した時だけ `Vw.rc(host)` からの全再構築へ戻る。
- 「+N 件」ボタン（`.cal-more`）は再利用し、`_exp` はクリック時に現在の表示数から計算する。
  表示数の差分だけ `textContent` を更新する。
- 行 spacer（`.cal-rsp`）は既存ノードの `style.height` だけ更新する（`_rsp` は必要なときだけ挿入）。
- `RoomCal.winPass` の実体化（±`WIN_PAD_PX`）と解除（±`THUMB_REL_PX`、既定 1400）は非対称。
  二つの余白の間の項目は何もしない（見えている `<img>` を捨てない）。
- スクロール時の DOM 作り直しは `browserTest/tests/img-flick121.mjs` が検査する
  （`liveStable` / `noWinPassImgRelease` / `noItemNodeChurn` / `spacerChurnBounded` / `noMoreBtnChurn`）。
  窓機構を変えるときはこの検査の閾値も一緒に見直すこと。

## ビューアモーダルの寸法（v2.81 §122）

- ビューアのモーダルは `.ir-mbx.ir-vbx` で **固定高 `height: 92%`**（幅は従来の `max-width: min(680px,100%)`）。
  画像の縦横比で高さを伸縮させない。画像枠 `.ir-imgwrap.fit` を `flex: 1` にして残り高さを取り、
  `align-items: center` で画像を縦方向にも中央に置く。
- `--fit-h` は固定高の `box.clientHeight − padding − 他行実測` から出る（全画像で同値）。
- `.ir-mbx.ir-fs { height: 100vh }` がこの固定高を上書きする（全画面表示は従来どおり）。
- 検査: `browserTest/tests/img-mdl122.mjs`（枠の高さ/幅/上端の一定・下端内・縦中心・縦横比・全画面）。
  モーダル寸法を変えるときはこの検査の閾値も一緒に見直すこと。
