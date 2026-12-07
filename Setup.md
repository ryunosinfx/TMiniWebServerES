# ImageRoom セットアップガイド

> 📄 閲覧用 HTML 版（ワンクリックコピー付き・自動生成）: [setup.html](./setup.html) — 正はこのファイルです。変更後は `node tools/setup_html.mjs` で再生成

**前提（コンセプト）**: アプリ本体（HTML/JS）は **GitHub Pages の静的配信**で公開します。
あなたが自宅に用意するのは **WebSocket 中継サーバー 1 台だけ** —
Raspberry Pi **Pico W** でも、普通の **Node.js**（PC / NAS / Raspberry Pi 等）でも動きます。
写真はすべて参加者の端末内ストレージとブラウザ間同期に留まり、中継サーバーは「橋渡し」だけです。

```
ブラウザ（GitHub Pages のアプリ）
   │  ①https: 静的ファイルだけ Pages から読む
   │  ②ws(s)://あなたのLANサーバー:8080/ws/chat/<部屋ID>  ← 中継のみ
   ▼
自宅 LAN サーバー（Node.js 版 または Pico W 版）
```

> 仕様の全体像: [docs/img_room_spec.md](docs/img_room_spec.md)（v2.30）
> 新規利用者の紹介ページ: [landing.html](landing.html)
> Pico 2 W のセットアップ案内（紹介調）: [landing-pico2.html](landing-pico2.html) — 詳細手順は本書 B 節が正

---

## 0. アプリ本体を GitHub Pages に公開（共通・1 回だけ）

1. このリポジトリを自分の GitHub に push する。
2. リポジトリの **Settings → Pages** で **Deploy from a branch** を選び、
   ブランチ `main` / フォルダ **`/ (root)`** を指定して保存。
3. 保険としてリポジトリ直下に空ファイル `.nojekyll` を置く（Jekyll 処理による
   `modules/` 等のファイル除外を防ぐ）。
4. アプリ URL は次の形になります:

   ```
   https://<あなたのユーザー名>.github.io/TMiniWebServerES/wwwroot/img_room.html
   ```

Pages 側は静的ファイルしか配信しません。**接続先の LAN サーバーアドレスは
アプリ内の「⚙️ 接続設定」で指定**します（§A5 / QR でも反映可）。

---

## A. Node.js 版（推奨 — PC・NAS・Raspberry Pi 等）

### A1. 起動

前提: **[Node.js](https://nodejs.org/) 18 以上**（ESM / クラス静的フィールド使用）。ランタイム依存パッケージなし。

```bash
git clone https://github.com/<あなたのユーザー名>/TMiniWebServerES.git
cd TMiniWebServerES
npm run server        # = TMiniWebServerES/SampleServer.js start
```

これだけで `0.0.0.0:8080` に **静的配信 + WebSocket 中継**（`/ws/chat/<roomId>`）が立ちます。
LAN 上の IP は `hostname -I` 等で確認。ファイアウォールで **8080/tcp**（下記 wss を使うなら 8443/tcp も）を LAN 向けに開放。

### A2. つなぎ方は 2 とおり

| 形態 | アプリ URL | 接続先 | 備考 |
|---|---|---|---|
| **ワンボックス（最速）** | `http://<LAN-IP>:8080/img_room.html` | 同一 origin なので**接続設定は不要** | Pages を使わない最小構成 |
> ⚠️ `http://<LAN-IP>` は**セキュアコンテキストではない**ため、この形のままでは部屋作成/ログインが動きません（A2.1 参照）。ワンボックスも https（下記 A2.1 の Caddy）で行ってください。
| **GitHub Pages アプリ** | `https://<user>.github.io/.../img_room.html` | `wss://<LAN-IP>:8443` | https ページは `ws://`（非 TLS）をブラウザが遮断するため **A3 の wss 終端が必要** |

### A2.1 セキュアコンテキストの必須条件（重要・全ブラウザ共通）

ImageRoom は認証（WebCrypto: SHA-256 ハッシュ・ECDSA 署名）と保存（OPFS）を**ブラウザ標準 API** で行います。これらの API は**セキュアコンテキスト（https または localhost）でのみ利用可能**です。

- `http://192.168.x.x:8080` のような **LAN IP 直結の http では、アプリは警告を表示し、部屋作成・ログイン・保存は動作しません**（Chromium/Firefox/Safari 実測。ブラウザは localhost と https 以外のオリジンではこれらの API を無効化します）。
- LAN 内ワンボックスでも https が使えます — [Caddy](https://caddyserver.com/) が TLS 終端を兼ねます:

```bash
caddy reverse-proxy --from <LAN-IP>:8443 --to 127.0.0.1:8080 --disable-redirects
# アプリ URL: https://<LAN-IP>:8443/img_room.html  ← 静的+ws が同一 https origin（接続設定も不要）
# ※ --from の「ホスト/IP 部」が TLS の ON/OFF の鍵。`:8443` のように host 無しで書くと
#    Caddy は **丸ごと平文 HTTP** で配信し、ブラウザは https 接続で
#    「SSL received a record that exceeded the maximum permissible length」を受信します。
#    IP を付けると internal CA（root.crt 1 本で全端末信頼）で https 化します。
# ※ --disable-redirects は非 root 起動の必須オプション（既定の :80 への中継が
#    permission denied で Caddy 自体が起動しません）。root 起動なら省略可。
```

- GitHub Pages 経由なら https が既定なので、接続先だけ `wss://<LAN-IP>:8443`（A3）にします。
- 端末では初回に Caddy の自己証明書を信頼設定してください（http://localhost 開発は常に OK）。 手順の詳細は [CertTrust.md](./CertTrust.md)（[HTML 版](./CertTrust.html)）に別立てしました。 QR 一発配布（root.crt をフラグメントで届けて [landing-ca.html](./wwwroot/landing-ca.html) で DL・`--pass` 暗号化・`--name` 変更・受信側は同一 URL の QR 画像を再表示）は `node tools/caddy_ca_qr.mjs` — 詳細は CertTrust.md §1。

### A2.2 Caddy なしの直接 https/wss（SampleServerTLS.js・オレオレ証明書）

リレー本体（SampleServer.js）は無変更のまま、**TLS 版を横に**用意しました。起動するとオレオレ証明書を自動生成し（SAN にその機械の LAN IPv4 を全て・有効 825 日＝iOS 上限）、同じポートで https 静的配信 + wss を提供します。

```bash
cd TMiniWebServerES && node SampleServerTLS.js 8443   # 既存 certs/ は再利用。--regen で再生成
# アプリ URL: https://<LAN-IP>:8443/img_room.html    ← 静的と wss が同一ポート・同一信頼
```

1. 各端末のブラウザで初めて `https://<LAN-IP>:8443/` を開き、「信頼しないで続行」→証明書を確認して信頼設定（または OS の証明書信頼設定に入れる）
2. それだけで `wss://<LAN-IP>:8443/ws/chat/<roomId>` も同じ信頼で通ります（https ページなのでセキュアコンテキスト条件も満たします）
3. LAN アドレスが変わったら `--regen`（SAN 更新）。[OpenSSL](https://www.openssl.org/) が必要（[Ubuntu](https://ubuntu.com/)/[Raspberry Pi OS](https://www.raspberrypi.com/software/operating-systems/) 標準）
4. アプリは **v2.42 から ws 接続先を LAN アドレスに限定**します（192.168.x / 10.x / 172.16-31.x / 169.254.x / *.local / *.lan / localhost。wss 初回失敗時はオレオレ証明書の信頼案内トーストを表示）

### A2.3 サーバーの LAN IP アドレスしか分からない場合（ホスト名・CA なしでも https/wss）

ブラウザが http をセキュアコンテキストとして扱うのは `localhost`（ループバック）だけの特例で、**LAN IP 直結の http は特例になりません**。サーバーの IP（例 `192.168.2.14`）しか分からない環境でも、**IP を SAN に含む自己署名証明書**なら https/wss にできます — 上で挙げた 2 とおりの実装はいずれも IP 対応済みです:

- **SampleServerTLS.js**: LAN IPv4 を全て SAN に含めて自動生成するので、`https://<LAN-IP>:8443/` がそのまま通ります（A2.2）
- **[Caddy](https://caddyserver.com/)**: `caddy reverse-proxy --from <LAN-IP>:8443 --to 127.0.0.1:8080 --disable-redirects` は IP ホスト用の証明書も internal CA 名義で発行します（--from に IP を書くこと — host 無しは平文 HTTP になる）。信頼は Caddy ルート CA 1 本で全端末に配れます（ファイル: サーバー上の `~/.local/share/caddy/pki/authorities/local/root.crt`）

**各端末での信頼設定（初回 1 度だけ）:**（詳細版は [CertTrust.md](./CertTrust.md)）

| 端末 | 手順 |
|---|---|
| Windows（Chrome / Edge） | `imgrm.crt`（TLS 版）または `root.crt`（Caddy）をダブルクリック → 証明書のインストール → 「ローカル マシン」→ 「記憶する証明書の種類」を**信頼されたルート証明機関**に指定 ※ Chrome/Edge に恒久的な「続行」ボタンはないため、この導入が必須 |
| macOS（Safari / Chrome） | 「キーチェーンアクセス」で `imgrm.crt` を追加 → 証明書を開いて「信頼」→**常に信頼** |
| iPadOS / iOS Safari | `imgrm.crt` を AirDrop / ファイルアプリ / `scp` で受け取り → タップでプロファイルインストール（設定 → 一般 → VPN とデバイス管理）→ 設定 → 一般 → 情報 → **証明書信頼設定**でその証明書を「完全信頼を有効」に |
| Android Chrome | 設定 → セキュリティとプライバシー → **証明書を管理 → インストール → CA 証明書**（`imgrm.crt` を選択） |
| Firefox（全 OS） | 設定 → プライバシーとセキュリティ → 証明書 → **検証用証明書**としてインポート。またはサイト側で「例外を追加」（Firefox はサイト単位例外が wss にも効きます） |

信頼設定後は `https://<LAN-IP>:8443/img_room.html` がセキュアコンテキストになり、wss も同一 origin 接続設定不要で通ります。IP が変わった場合は証明書再生成（TLS 版: `--regen`／Caddy: 自動）と**再信頼**が必要です — LAN 側は DHCP 固定予約を推奨します。

補足: LAN 内に mDNS（[avahi](https://avahi.org/)、Linux 標準／RasPi OS 既定）があれば `http://<hostname>.local` の名前解決も使えますが、**http のままではセキュアコンテキストにならない**点に注意（名前の有無と https は別問題）。アプリの LAN ゲート（§71）は IP 直結・`.local` 名いずれも許可します。

### A3. wss 終端を 1 行（Caddy の例）

```bash
sudo apt install caddy
caddy reverse-proxy --from <LAN-IP>:8443 --to 127.0.0.1:8080 --disable-redirects
```

`--disable-redirects` は **Caddy v2 の安定版なら 2.0.0 から 2.11 まで全版で通ります**（バイナリ実測）。もし `Error: unknown flag: --disable-redirects` が出るなら、それは安定版 v2 ではないビルド（2.0 公開前の beta/rc・フォーク・再パッケージ）です。まず `caddy version` と `which caddy` を確認し、その場合は次の Caddyfile 法へ — 全 v2 で同じ構成になります（2.0 系の `run` には `--adapter caddyfile` が必要）:

```bash
cat > ImgrmCaddyfile <<'EOF'
{
	auto_https disable_redirects
	local_certs
}
<LAN-IP>:8443 {
	reverse_proxy 127.0.0.1:8080
}
EOF
caddy run --config ImgrmCaddyfile --adapter caddyfile
```

**よくある落とし穴（v2.11 で実測）**：`--from :8443`（host 部なし）は automatic HTTPS の対象にならず、そのポートが**平文 HTTP** で配信されます。https で叩いたブラウザ/Firefox には `SSL received a record that exceeded the maximum permissible length`（curl では `wrong version number`）が出ます — 証明書の信頼以前に TLS が成立していないサインです。host/IP を付けると internal CA 名の https になり、`--disable-redirects` を付けると非 root でも張れる :80 中継サーバを諦めて起動します。

[Caddy](https://caddyserver.com/) が自己 CA の TLS 証明書を自動取得します（IP ホスト用も発行可・各端末で初回に Caddy ルート証明書を信頼 → A2.3）。

**中継フレーム自体はアプリ層では無暗号（LAN 前提の設計・spec §6.5）** です。wss 終端を通すとブラウザ↔サーバー間 TLS で転送秘匿も得られます。家庭 LAN を超えた見知らぬ端末が同一ネットワークに居る環境では wss 運用を推奨します。
[nginx](https://nginx.org/) を使う場合は `Upgrade`/`Connection` ヘッダを透過する設定で同じ ports 構成にできます
（`location /ws/ { proxy_pass http://127.0.0.1:8080; proxy_http_version 1.1; proxy_set_header Upgrade $http_upgrade; proxy_set_header Connection "upgrade"; }`）。

### A4. 常時起動（[systemd](https://systemd.io/) の例）

```ini
# /etc/systemd/system/imgroom.service
[Unit]
Description=ImageRoom LAN WebSocket relay
After=network-online.target
[Service]
ExecStart=/usr/bin/node %h/TMiniWebServerES/TMiniWebServerES/SampleServer.js start
WorkingDirectory=%h/TMiniWebServerES/TMiniWebServerES
Restart=always
[Install]
WantedBy=multi-user.target
```

```bash
systemctl --user enable --now imgroom   # または /etc/systemd/system に置いて system で
```

### A5. アプリ内の接続設定

- トップページ（ログイン画面）または部屋ヘッダーの **⚙️ 接続設定** を開き、
  `ws://<LAN-IP>:8080`（Pages 経由なら `wss://<LAN-IP>:8443`）を入力して **適用**。
  設定は端末に保存され、以降の部屋作成/参加で使われます。
- ダイアログに併記される **QR（内容 `TMIWS1:<アドレス>`）をスマホのログイン画面のスキャンカメラで読み込む**と同じ設定が即反映します。
- **v2.42（§71）**: 接続先は LAN アドレス限定（`CFG.WS_LAN_ONLY`、user_settings で `false` にすると解除）。LAN 外はエラートーストで拒否されます
- リンク配布でも伝わります: `#部屋名:b64url(wsアドレス)` 形式（§42）。
- **サイト既定**ボタンは「アプリと同じ origin（http://…:8080 配置時の同一 origin）」に戻ります。
- 部屋パスワードの認証ソルトは**月次で自動切替**（月末をまたいだセッションは再ログインになります）。
- データの保存エリア（OPFS / IndexedDB / localStorage / sessionStorage）と**確実な消し方**の一覧は [landing.html](landing.html) の「保存エリアと消し方」節にあります。

---

## B. Raspberry Pi Pico W 版（基板 1 枚で完結）

Pico W（Kaluma 1.2.1）でも同一の中継＋静的配信が動きます。
Pico 版は **http（LAN 内）のみ**の構成です — GitHub Pages（https）からの `ws://` 接続は
ブラウザの mixed-content 遮断で使えないため、**アプリ URL は Pico W 自身の静的配信**
（`http://<pico-ip>:8080/img_room.html`）を使います。接続設定は不要です。

> ⚠️ **ただし A2.1 の制約がそのまま効きます**: Pico 直結の http はセキュアコンテキストでないため、WebCrypto/OPFS が使えず **部屋作成・ログインは動作しません**（アプリが画面上に警告を出します）。Pico 版を実運用するには、LAN 内の別マシン（PC/NAS/Raspberry Pi）に https リバースプロキシを置き、Pico を https で噛ませてください:
>
> ```bash
> caddy reverse-proxy --from <proxy-ip>:8443 --to <pico-ip>:8080 --disable-redirects
> # 各端末からは https://<proxy-ip>:8443/img_room.html を開く（静的+ws ともプロキシ経由）
> ```

### B1. Kaluma のフラッシュ

[Kaluma 公式サイト](https://kalumajs.org/) から Pico W（または Pico2 W）用の `.uf2` をダウンロードし、
BOOTSEL ボタン押しっ放しで USB 接続 → ストレージにコピーしてフラッシュ。

### B2. ビルド

```bash
git clone https://github.com/<あなたのユーザー名>/TMiniWebServerES.git
cd TMiniWebServerES
npm install          # rollup と @kaluma/cli を導入
npm run build        # TMiniWebServerES/main.js → bundle.js（1 ファイル化）
```

### B3. Wi-Fi 設定（初回のみ・kaluma shell）

```bash
sudo npx kaluma shell
```

REPL 内で:

```js
storage.setItem('WIFI_SSID', 'あなたのSSID');
storage.setItem('WIFI_PASSWORD', 'パスワード');
storage.setItem('WIFI_SECURITY', 'WPA2_WPA_PSK');
```

`Ctrl + z` で抜ける。

### B4. 書き込み

```bash
sudo npm run build_flash   # サーバープログラム（bundle.js）をフラッシュ
sudo npm run wwwload       # wwwroot 配下（約 680KB・46 ファイル）を転送
```

※ REPL 側のディレクトリが未作成なら `sudo npx kaluma shell` → `.mkdir wwwroot` を先に。
（README の手順どおり。`wwwload` は `kaluma put` のラップです。）

### B5. IP 確認とアクセス

```bash
sudo npx kaluma shell
> .load             # [log] ####1#getConnection ip:192.168.x.y と出れば OK
```

ブラウザで **`http://<pico-ip>:8080/img_room.html`** を開くと起動確認ができます（この段階では http なので A2.1 の警告が出てログインは不可）。実運用は上の https プロキシ経由 **`https://<proxy-ip>:8443/img_room.html`** で部屋を作る/参加する。

### B6. 注意（Pico 版）

- IP は DHCP 割当。**ルーターの MAC 固定**などでアドレスを固定して共有しやすくしてください。
- 中継は小フレーム分割で動作しますが RAM/スループットが小さいため、
  **数人・数百枚規模の軽量利用**向けです。大規模（〜10 万枚・複数部屋）は A の Node.js 版を推奨。
- カメラでの QR スキャンは https/localhost のみの制約（LAN http では PNG ファイル選択で代替）。

---

## C. 仲間への共有

1. Pages 版ならアプリ URL、Pico/ワンボックス版なら `http://<LAN-IP>:8080/img_room.html` を渡す。
2. 接続設定 QR（または `#部屋名:b64url(ws)` リンク）をスキャンしてもらう。
3. 同じ LAN の人はパスワードだけで部屋に参加できます。作成者端末（秘密鍵を保管中の端末）には
   「（本人・署名一致）」と部屋設定ボタンが出ます。秘密鍵の引っ越しはログイン画面右下の
   「秘密鍵の移動（ダウンロード）」→ 移行先で同じファイルを読み込ませます。

## トラブルシュート

| 症状 | 対処 |
|---|---|
| 「（Websocketサーバーに接続不能）」 | IP/ポート違い・ファイアウォール・サーバー停止を確認。接続設定でアドレス再指定 |
| https ページで接続できない | `ws://` は遮断されます。`wss://` 終端（A3）を使うか http 配置を使う |
| 部屋パスワードが通らない（月初） | 認証ソルトの月次ロールオーバー。一度再ログイン |
| IP が変わった | 接続設定を「サイト既定」→ 再指定、または新しい QR/リンクを共有 |

## 任意: 毎日の自動バックアップ

ブラウザ拡張 **imgroomCompanion**（Native Messaging + Node ホスト）で、ログイン不要・
停止しない bulkDl ランタイムが部屋全体を毎日定時に差分取得・7 世代バックアップします。
手順: [browserExtention/imgroomCompanion/README.md](browserExtention/imgroomCompanion/README.md)
