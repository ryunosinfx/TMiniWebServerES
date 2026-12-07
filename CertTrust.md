# ImageRoom — Caddy / オレオレ証明書の信頼設定ガイド

> 📄 閲覧用 HTML 版（自動生成）: [CertTrust.html](./CertTrust.html) — 正はこのファイルです。変更後は `node tools/setup_html.mjs` で再生成
> 関連: [Setup.md](./Setup.md)（A2.1〜A2.3） · [landing.html](./landing.html)

ImageRoom を LAN の https/wss で使うと、初回は**サーバーの証明書が「信頼できない」と表示されて開けません**。これはエラーではなく正常な動作です — このガイドでは [Caddy](https://caddyserver.com/) の自己 CA と、同梱 TLS 版（`SampleServerTLS.js`）の**オレオレ証明書**を各端末で一度だけ信頼に通す手順をまとめます。

## 1. 証明書は 2 通り、信頼の形も 2 通り

| サーバー構成 | 証明書の正体 | 信頼するのは |
|---|---|---|
| [Caddy](https://caddyserver.com/) リバースプロキシ（Setup.md A2.1/A3） | Caddy が自動生成する **internal CA が署名した証明書**（IP ホスト用も発行可） | Caddy **ルート CA 1 本**（`root.crt`）。以後 Caddy が出す証明書はすべて無設定で通る |
| `SampleServerTLS.js`（Setup.md A2.2） | **オレオレ（自己署名）証明書**。SAN にその機械の LAN IPv4 全て・有効 825 日（iOS 上限） | サーバー 1 台につき**その証明書 1 本**（`imgrm.crt`） |

- Caddy の CA ファイル（Linux 既定）: `~/.local/share/caddy/pki/authorities/local/root.crt`（同期用 `root.key` は**サーバーから絶対持ち出さない**）（`$XDG_DATA_HOME/caddy/...` で格納場所を変更可）
- TLS 版のファイル: `TMiniWebServerES/certs/imgrm.crt`（公開鍵証明書のみ配布して可。`imgrm.key` は private）
- 配布は `scp`・USB・AirDrop など。**https 上で配ると鶏と卵になるので注意**（まず http 中継外の手段、または Caddy なら `http://<LAN-IP>:8080` の平文サーバーで配ってもよい）

### QR で端末へ届ける（推奨・鶏卵問題の回避）

`root.crt` の中身を deflate 圧縮 + base64url にした文字列を URL の **フラグメント（# 以降）** に載せ、その QR をこのリポジトリの [wwwroot/landing-ca.html](./wwwroot/landing-ca.html) へ向けます。フラグメントはサーバーへ送信されないので、LAN サーバーでも Pages でも同じページが使え、読み取った端末がその場で **root.crt をダウンロード** します（SHA-256 指紋表示つき・他端末と照合可）。

```bash
cd <リポジトリ> && node tools/caddy_ca_qr.mjs
# 既定: ~/.local/share/caddy/pki/authorities/local/root.crt を探し、LAN IP の
# http://<ip>:8080/landing-ca.html 向けリンクを出力して端末に QR を描画（jsQR 往復検証内蔵）
# Pages 経由: --base https://<user>.github.io/TMiniWebServerES/wwwroot/landing-ca.html
# 受け取り名: --name myca.crt（既定 root.crt・名前も QR 内に同封）
# passphrase: --pass <pw> または --pass で対話（TTY だと何もなければ任意で質問、Enter=なし）
#             設定時は AES-256-GCM（PBKDF2-SHA256 150000 反復）で暗号化され、
#             受け取りページで passphrase を入力するまで証明書は取り出せません（e モード・https 必須）
# PNG 保存: --png ca.png ／ 圧縮しない平文 mode: --plain
```

受信ページは受信後、**いま開いた URL（証明書データ込み）そのものを QR PNG として画面表示**します — それを読み取った別端末でも同じ受信画面（同じ挙動）がひらきます。passphrase 付きの場合はその QR にも passphrase は含まれないので、端末間で合言葉を別に共有してください。

```bash
# 配布例（Caddy ルート CA を iPad へ）
scp ~/.local/share/caddy/pki/authorities/local/root.crt <あなた>@<Mac>:~/Downloads/
# 中身確認（SAN に LAN IP が入っていることを目視）
openssl x509 -in root.crt -noout -subject -enddate -ext subjectAltName
```

## 2. 端末別の信頼設定

### 2.1 Windows 10/11（Chrome / Edge）

```powershell
certmgr.msc   # ユーザーストア。全端末共通にするなら certlm.msc（ローカルマシン）を推奨
```

1. `root.crt` / `imgrm.crt` をダブルクリック → **証明書のインストール**
2. 「証明書を格納するストアを選択する」→ **信頼されたルート証明機関**（一覧になければ「参照」で選択）
3. 完了後ブラウザ再起動 → `https://<LAN-IP>:8443/` の南京ロックが正常になる
4. Chrome / Edge には**恒久的な「続行」ボタンがありません**。この導入が必須です（一時的例外は WebSocket まで通らないことがあります）

### 2.2 macOS（Safari / Chrome）

1. `open root.crt` →「キーチェーンアクセス」に登録
2. キーチェーンアクセスで証明書を検索 → 二重クリック → **信頼**を展開 → **この証明書を使用する時: 常に信頼**
3. Safari / Chrome とも同じシステム信頼を参照します

### 2.3 iPadOS / iOS（Safari）

1. `root.crt` / `imgrm.crt` を AirDrop・ファイルアプリ・メール添付などで受け取り、**タップしてインストール**（設定 → 一般 → VPN とデバイス管理 にプロファイル出現 → インストール）
2. **設定 → 一般 → 情報 → 証明書信頼設定** → 該当証明書の「**完全信頼を有効にする**」を ON（ここを忘れると https は開けません）
3. 有効期間 825 日超の証明書は iOS が信頼しないため、TLS 版は 825 日で生成しています

### 2.4 Android（Chrome）

1. 設定 → セキュリティとプライバシー → **証明書を管理 → 信頼できる認証局を追加（インストール）** → `root.crt` / `imgrm.crt` 選択
2. 「ユーザーがインストールした認証局」扱いになるアプリがあります（Chrome は OK。一部のアプリはシステム CA のみ参照）
3. 削除は同じメニューの「ユーザーの認証局を表示」から

### 2.5 Firefox（全 OS・ストア独自ストア）

- Firefox は OS とは**別の証明書ストア**を持ちます: 設定 → プライバシーとセキュリティ → 証明書 → **検証用証明書**タブで `root.crt` / `imgrm.crt` をインポート（「この CA が Web サイトを特定するために使用できる」にチェック）
- 一時回避: サイトの「例外を追加」。Firefox はサイト単位例外が**同一 host:port の wss にも効きます**（Chrome ではこの方法では wss が通らないことがあります）

## 3. 効いているかの確認

```bash
# サーバー側: SAN に LAN IP が入っているか
openssl x509 -in certs/imgrm.crt -noout -ext subjectAltName   # TLS 版
# 端末側: 証明書エラーなしで 200 が返るか（curl は OS とは別の CA 束を使うので端末信頼とは別検証）
curl -vI https://<LAN-IP>:8443/img_room.html
```

- ブラウザで `https://<LAN-IP>:8443/img_room.html` が**警告なしに開ける**こと
- 開発者ツール Console に `WebSocket connection to 'wss://…' failed: …ERR_CERT…` が出ないこと（出続ける場合 → 下のトラブル表）

## 4. トラブル表

| 症状 | 原因 | 対処 |
|---|---|---|
| `Error: unknown flag: --disable-redirects` | その caddy は安定版 v2 ではないビルド（2.0 beta/rc・フォーク。`caddy version` / `which caddy` で確認） | Setup.md A3 の Caddyfile 法（`auto_https disable_redirects` + `local_certs` + `--adapter caddyfile`）へ。または公式の v2 安定版を入れ直す |
| Firefox「**SSL received a record that exceeded the maximum permissible length**」（curl: wrong version number） | Caddy の `--from :8443` に **host/IP 部がなく、そのポートが平文 HTTP 配信**になっている（TLS 以前の問題） | `--from <LAN-IP>:8443` と host を明記＋`--disable-redirects`（A2.1/A3）。`curl -v http://<ip>:8443/` で 200 が返れば平文 HTTP の証左 |
| `NET::ERR_CERT_AUTHORITY_INVALID` が消えない | 信頼導入ストア違い（ユーザー vs システム / Firefox 独自） | 2.1 は `certlm.msc`（ローカルマシン）で再導入、Firefox は 2.5 |
| https は開けるのに **wss だけ失敗** | 一時例外では ws が通らないブラウザがある／SAN に IP が無い | 恒久信頼へ変更。`--regen`（TLS 版）や Caddy 再起動で SAN 更新後、**再信頼** |
| iOS で証明書タップ後に何も開けない | 「証明書信頼設定」の完全信頼 ON 忘れ | 2.3 の 2 を実行 |
| LAN IP 変更後すべて赤表示 | 証明書 SAN と実際の IP が不一致 | TLS 版: `node SampleServerTLS.js 8443 --regen`。Caddy: 自動再発行。いずれも**端末の再信頼**が必要。DHCP 固定予約推奨 |
| 「有効期間が長すぎる」等で iOS が拒否 | 825 日超の証明書 | TLS 版は 825 日生成。自作時は `openssl req -x509 ... -days 825` |
| 別の Caddy 環境（NAS など）でも赤 | ルート CA は環境ごとに別物 | 環境ごとに `root.crt` を信頼 |
| macOS 「常に信頼」が選べない | iCloud キーチェーン同期の制限 | `sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain <crt>` |

## 5. 削除・更新の心得

- 端末の信頼設定は**残ったままサーバーが消えても無害**です（CA/証明書そのものを消したい場合は、端末側の削除メニューから）
- 秘密鍵（`root.key` / `imgrm.key`）はサーバー内にのみ保持。`certs/` ごとバックアップすれば再構築時に同じ信頼が続きます
- 組織的な正規 CA は不要です — ImageRoom の設計（spec §6.5/§71）は LAN 内信頼を前提とし、認証（パスワード seed・ECDSA クレーム）は証明書とは独立に効いています

---

[OpenSSL](https://www.openssl.org/) コマンドを含む手順の全体像は [Setup.md](./Setup.md)（A2.1〜A2.3）を参照してください。
