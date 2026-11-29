# iPadOS / iPhoneOS Safari 非互換洗い出し（ImageRoom v2.36・2026-11-29）

丁符（A〜I）付き。電話サポート時も landing.html と同じ「文字+番号」で参照できます。

調査方法: コード grep 棚卸し + Chromium 実測（LAN IP origin / localhost）。**iOS 実機での検証は未実施**（項目 I に一覧）。

---

## A. 致命的（iOS 以外のブラウザでも該当）

- **A1. LAN 直の http（`http://192.168.x.x:8080`）ではアプリの中核が動かない**
  - `crypto.subtle` は Secure Context 限定。実測で LAN IP origin では `isSecureContext=false` / `crypto.subtle=undefined`（[Y.js](../wwwroot/Y.js#L3) `cy = crypto.subtle` が undefined になり、[room_app boot](../wwwroot/modules/imgroom/room_app.js#L49) は OPFS 縮退トーストを出すだけで、部屋作成/ログインは `TypeError: … reading 'digest'` でクラッシュ）。
  - OPFS（`navigator.storage.getDirectory`）・`storage.persist` も Secure Context 限定で同時に消える。
  - つまり「Pico W/2 W に直接 `http://<pico-ip>:8080` でアクセス」構成は **iPhone だけでなくデスクトップ Chrome/Firefox でも認証が成立しない**（Setup.md B 節・landing-pico2.html の記述は実態とズレ → 警告追加を推奨）。
  - iOS で使う現実解: GitHub Pages(https) + Node.js サーバー + **wss 終端（A3 の Caddy）**。Pico 単体（TLS 不可）では iPhone 用途は成立しない。

- **A2. iOS 15.0〜15.3 では起動しない（実質サポート下限 iOS 15.4）**
  - `structuredClone` が [app_settings.js の static フィールド](../wwwroot/modules/app_settings.js#L12) でモジュール評価時に走る → 非対応環境では import 時点で落ちる。
  - CSS `:has()`（[imgroom.css:494,921,927](../wwwroot/css/imgroom.css#L494)）も 15.4+。

## B. 縮退するがガード済み（機能一部失われたり見た目が崩れる）

- **B1. Compression/DecompressionStream（iOS 16.4+）** — 部屋作成のデフォルト値保存のみ使用（[room_app.js:1074,1089](../wwwroot/modules/imgroom/room_app.js#L1074)）。`typeof` ガードで生 JSON（'R'）にフォールバック → 動作は続く（localStorage 容量はやや増）。
- **B2. `storage.persist()` 非対応（iOS 16.4 未満）** — [OPFS.js:16](wwwroot/OPFS.js#L16) は 3 秒タイムアウト付きで失敗扱い → 後述 C2 の退避リスクが上がるだけで起動はする。
- **B3. カメラ QR スキャン** — Secure Context 必須。Pages(https) では iPhone でも OK、LAN http では不可 → すでにアプリ側ガード＋PNG 選択フォールバックあり（[qr_scan.js:40-48](wwwroot/modules/qr_scan.js#L40)）。

## C. iOS 固有の運用上の落とし穴（API は動くがデータが消える/止まる）

- **C1. バックグラウンドタブの凍結・破棄** — iOS は非前面タブのタイマーを停止、メモリ逼迫でタブ自体を破棄する。**「サーバーモードノード」や同期常時稼働を iPhone/iPad でやるのは保証できない**（12h 退避機能は「生存している間」のみ有効）。サーバーモードノードは PC/NAS/Pi 推奨。
- **C2. ITP 7 日規則** — 7 日間アクセスのないサイトの OPFS/IndexedDB/localStorage を Safari が消去しうる。iPhone を「画像保持端末（バックアップ）」にする場合、
  - iOS 16.4+ で `persist()` 許可が出ても**破棄ゼロの約束にはならない**（ディスク逼迫時は退避対象）、
  - 未訪問 7 日以内の再訪を運用で確保するか、**ホーム画面に追加（スタンドアロン Web App）**で ITP 対象を逃れるのが有効。保持端末の数で担保する設計思想（landing G3/G7）を iOS ではより多めに。
- **C3. sessionStorage の喪失** — タブ破棄で一時退避の復鍵が消える（想定内: 再ログインで回復）。
- **C4. 複数ダウンロード** — 「一括 DL」の ZIP 連発は iOS が 2 個目以降に確認ダイアログ/遮断。1 ファイルずつ共有シート経由になる。無停止 bulkDl は PC 用拡張（imgroomCompanion）の領域。
- **C5. メモリ・Canvas 上限** — iPhone の 1 タブメモリはデスクトップより遥かに小さく、Canvas 復号にも面積上限。大量サムネイル（数万件）・超大型写真（〜1 億 px 級）はデスクトップ向け設計（perf1024 はデスクトップ実測）。iOS は閲覧中心で使う。
- **C6. HEIC 写真** — iOS Safari は HEIC をデコードできるため iPhone からは HEIC がそのまま共有されうるが、**Windows/Android の参加者には表示できない**。iPhone カメラ設定を「最も互換性（JPEG）」にするか、10MB 超縮小経路（JPEG 再圧縮）に乗せる前提で運用する。

## D. UI・CSS の差（機能は壊れないが見た目）

- **D1. `height:100vh`（[imgroom.css:539](wwwroot/css/imgroom.css#L539) ライトボックス等）** — iOS Safari の動的ツールバーにより 100vh = ツールバー込みの高さになり、下端が隠れうる。`min-height:100vh; min-height:100dvh;` 併記で緩和可（Chromium 実測では dvh サポート確認済み、iOS 15.4+ で dvh 有効）。`max-height:70vh` 系（348/355/370 行）もツールバーで上下するが見る目に影響のみ。
- **D2. シェアシート/プレビュー挙動** — `<a download>` の blob 保存は iPhone では「ファイルに保存」共有シート経由（動作はするが導線が違う）。
- **D3. 長押し** — サムネイル長押しが iOS の画像メニュー（コピー/共有）と衝突しやすい。`-webkit-touch-callout` の選択で抑止可（未実施）。
- **D4. `Vw.copy`（クリップボード）** — Secure Context + 明示的操作が必要。Pages 運用なら OK、LAN http では不可（A1 と同じ原因）。

## E. 接続・プロトコル関連

- **E1. https ページからの `ws://` は遮断（mixed content）** — iOS も当然ブロック。Pages 版は `wss://<LAN-IP>:8443`（Caddy 自己 CA）を使い、**iPhone 側で Caddy ルート証明書を「完全信頼」に設定**する手順が追加で必要（設定プロファイルのインストール＋一般→情報→フォルダの証明書信頼）。
- **E2. Pico 版は http のみ** — E1 と A1 の合わせ技で、Pico 単体構成は iOS 実用上「閲覧すら困難」。Pico を使うなら iPhone ではなく同じ LAN のデスクトップ Chrome を… ではなく、**結局どこかのマシンで wss 終端が必要**（Node.js 版 A3）。
- **E3. mDNS/ローカルホスト名** — 未使用（IP 直結）なので影響なし。iPhone の「プライベートアドレス」機能（ランダム MAC）は、サーバー側で MAC 固定している場合に環境ごとに IP がずれやすい点だけ注意。

## F. 言語・JS 構文の対応状況（棚卸し結果）

- 使用箇所なし（安全）: `OffscreenCanvas`、`requestIdleCallback`、`Object.hasOwn`、`toSorted`/`Array.prototype.at`（grep のヒットはメソッド名 `AuthChallenge.at`）、File System Access API、Web Share、Wake Lock。
- 使用あり・対応問題なし（iOS 15.4+ 前提）: `crypto.subtle`（Secure Context 条件のみ）、OPFS 非同期版、`navigator.storage.estimate`、`Intl`、class 静的フィールド、`?.`/`??=`、WebSocket、IndexedDB、`Blob.stream`+`pipeThrough`（ガード済み）、`URL.createObjectURL`。
- 結論: **動作保証ラインは iOS/iPadOS 16.4 以上**（persist・ストリームgzip が揃い、15.4 での `:has`/structuredClone 問題も消える）。15.4〜16.3 は「使えるが 7 日退避リスクと機能縮退あり」。15.3 以下は起動不可。

## G. 推奨する是正（未実施・要方針判断）

1. **A1 を docs/ページで正面から記載** — Setup.md B 節・landing-pico2.html に「http LAN では認証（crypto.subtle）が使えず縮退動作。iPhone 利用は wss 終端必須」の警告を追記（丁符付き）。
2. **boot 時の明示ガード** — `!window.isSecureContext` の場合にログイン/作成ボタンを無効化し警告トースト（`TypeError` クラッシュを UX として先回り）。
3. **`100vh` → dvh 併記**（D1）。
4. **iOS 向け運用ガイド追記** — 「ホーム画面に追加」「週 1 回は開く」「サーバーモードは PC で」「カメラ設定: 最も互換性」（C1/C2/C6）。

## H. アンケート的な確認事項（サーバーモード）

- サーバーモードノードを iOS で動かす運用は **非推奨と明文化**（C1）。参加者一覧の「保持画像数」が iOS ノードで減っていく現象として現れうる。

## I. 実機で確認が必要な残課題

1. iPhone/iPad 実機での 作成→共有→他端末表示（Pages + Caddy wss + 証明書信頼の全手順）
2. HEIC 共有の実挙動（`accept="image/*"` で実際に JPEG 変換されるか）
3. 一括 DL の 2 個目以降の遮断挙動と回復手順
4. ITP 7 日消去と `persist()` 許可の実効果（OPFS 保持率）
5. 大容量（数千枚）部屋の iPhone での表示性能（img-mobile スイートは Chromium エミュレーションのみ）

---
生成: browserTest 実測（Chromium・LAN IP origin で `crypto.subtle`/OPFS 消失を実証、dvh/`:has`/structuredClone サポート確認）。WebKit（iOS 相当エンジン）は当該環境に未インストール。
