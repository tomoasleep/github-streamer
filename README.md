# github-streamer

GitHub Events API を定期取得して SQLite に貯め、「どの Issue / PR に動きがあったか」を API を使わずに引けるようにする CLI。

## Install

```sh
bun install
./scripts/install.sh
```

`install.sh` は次を行う。

- `~/.local/bin/github-streamer` へ symlink を張る
- `github-streamer init` で設定ファイルを作る（既にあれば何もしない）
- launchd job を登録する（60 秒おきに `sync`）

## Config

`~/.config/github-streamer/config.yaml`（`--config` / `$GITHUB_STREAMER_CONFIG` で変更可）。
`github-streamer init` は、所属しているすべての org の feed を並べた推奨の設定を書き込む。

```yaml
user: octocat
# db: ~/.local/share/github-streamer/events.db
feeds:
  - org: acme         # users/<user>/events/orgs/acme（private を含む org 全体）
  - received: true          # users/<user>/received_events（watch / follow している repo・人）
    repos: ["example-oss/*"]  # この feed で保存する repo。省略すると全部
  - repo: rails/rails       # repos/rails/rails/events
  - path: users/octocat/events
exclude:                    # どの feed から来た event でも保存しない
  - "noisy-org/*"
```

`repos` / `exclude` は保存時に効く。除いた event は DB に入らないため、後から設定を広げても戻らない。
`cursor` / `feeds` / `gaps` は、設定に書かれた feed だけで計算する。

launchd の log は `~/Library/Logs/github-streamer{,.err}.log`。止めるときは `launchctl bootout gui/$(id -u)/com.tomoasleep.github-streamer`。

## Usage

```sh
# 取得。feed を省略すると設定ファイルの feed。X-Poll-Interval 内は skip、変化がなければ 304 で rate limit を消費しない
github-streamer sync [<feed>...]

# 指定時刻以降に新しく観測された event がある Issue / PR の一覧
github-streamer changed --since 2h
github-streamer changed --since 2026-11-18T09:00:00Z --repo acme/webapp --json

# イベント単位の検索
github-streamer search --repo acme/webapp --number 123
github-streamer search --text 不具合 --since 1d
```

`--json` の出力は `{ cursor, feeds, gaps, threads }`（`search` は `threads` の代わりに `events`）。
`feeds` は各 feed を最後に巡回した時刻、`gaps` は取りこぼした可能性のある期間。text 出力では同じ情報を stderr に出す。
`cursor` は次回の `--since` に渡す値。巡回する側は自分の時計ではなく、必ずこの値を保存して次回に渡す
（sync の書き込み中に読むと、自分の時計を cursor にした場合はその分を取りこぼすため）。

PushEvent は PR 番号を持たないため、同じ repo で同じ head branch を持つ PR event を保存済みなら、その PR の更新として扱う。
PR を開いた event などを観測する前の PR には紐づかない。merge / close を観測済みの PR にも紐づけない（同じ branch 名が後から再利用されたときに、終わった PR を「更新あり」としないため）。

`--since` は event の `created_at` ではなく、この tool が初めて観測した時刻（`first_seen_at`）と比べる。
Events API は遅延が 30 秒〜6 時間あり、`created_at` 自体が実際の操作時刻とずれる event もあるため。
前回の応答の `cursor` を `--since` に渡せば、遅れて届いた event も届いた時点で拾える。

DB は `--db` / `$GITHUB_STREAMER_DB` / `~/.local/share/github-streamer/events.db` の順で決まる。
token は `$GITHUB_TOKEN`、なければ `gh auth token` を使う。

## Events API の性質（2026-11-18 に実測）

- `users/<you>/events/orgs/<org>` は private repo を含む org 全体のイベントを返す。`orgs/<org>/events` は public のみ。
- 1 feed あたり最新 300 件まで（per_page=100 で 3 ページ）。acme org の日中だと約 6 時間分。
  前回取得した event に届かないまま最後のページまで来たら `gaps` に記録し、`changed` / `search` 実行時に stderr へ警告する。
- `If-None-Match` による 304 は rate limit を消費しない。`X-Poll-Interval` 秒が経つまでの `sync` は API を呼ばずに skip する。
  60 秒おき・3 feed で、日中は約 70 リクエスト/時（rate limit を消費する 200 応答のみ）。
- 保存量は 1 event あたり約 8KB（payload の JSON が平均 4.7KB）。
- feed の並びは `created_at` 順でも id 順でもない。PushEvent / CreateEvent などは遅れて現れることがある。
  実測では、push が約 30 時間後の feed に現れた例があった（repo の activity API で push 時刻を確認）。
  `PullRequestEvent:closed` の `created_at` は close 時刻ではなく PR の作成時刻だった。
- `PullRequestEvent` / `PullRequestReviewEvent` の `pull_request` は `number, url, base, head` しか持たない（title / state / labels なし）。
- org feed には `PullRequestReviewEvent:updated`（review の編集）が出ない。
- PR の timeline と比べた結果:
  - feed に出る: comment、review、review comment、opened / merged / closed / labeled
  - 出ない: review_requested、renamed、mentioned
  - PR branch への push は `PushEvent` として出るが PR 番号を持たないため、`changed` には載らない
