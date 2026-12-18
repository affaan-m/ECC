---
description: エピックの依存関係を確認し、結果を調整ステートへ記録します。
---

# /epic-validate

公開やレビュー引き継ぎの前に、1件のエピックIssueを検証します。

ソースのみのプラグイン環境で `sql.js` が見つからない場合は、`npm --prefix "<ecc-runtime-root>" ci --omit=dev --ignore-scripts` でECCのロック済み本番依存関係を導入します。`<ecc-runtime-root>` はECCのインストール先です。

ロック済み依存関係の導入先には、ECC自身の `package.json` と `package-lock.json` を含む信頼済みチェックアウトまたはプラグインのディレクトリを指定します。OpenCodeの設定ディレクトリは使いません。コピーしたOpenCodeスクリプトを実行する場合は、ホスト環境で `export NODE_PATH="<ecc-runtime-root>/node_modules"` で環境へ公開します。信頼済みのECCチェックアウトやプロジェクト内インストールを使う場合は、`export CLAUDE_PLUGIN_ROOT="<trusted-ecc-root>"` でそのディレクトリを環境へ公開します。作業ディレクトリだけでは実行スクリプトは選択されません。

```bash
IFS= read -r ECC_ROOT <<'ECC_PLUGIN_ROOT_LITERAL'
${CLAUDE_PLUGIN_ROOT}
ECC_PLUGIN_ROOT_LITERAL
if [ -z "$ECC_ROOT" ] || [ "$ECC_ROOT" = '$''{CLAUDE_PLUGIN_ROOT}' ] || [ ! -f "$ECC_ROOT/scripts/github-coordination.js" ]; then
  ECC_ROOT="$(node -e "console.log((function(){var p=require('path'),f=require('fs'),o=require('os');var d=(process.env.CLAUDE_CONFIG_DIR||'').trim()||p.join(o.homedir(),'.claude');if(d==='~')d=o.homedir();else if(d.charAt(0)==='~'&&(d.charAt(1)==='/'||d.charCodeAt(1)===92))d=p.join(o.homedir(),d.slice(2));try{if(o.platform()==='linux'){var v=f.readFileSync('/proc/version','utf8').toLowerCase();if(v.includes('microsoft')){var b=String.fromCharCode(92),m=d.match(/^([A-Za-z]):/);if(m&&(d.charAt(2)==='/'||d.charAt(2)===b)){var dl=m[1].toLowerCase();d='/mnt/'+dl+d.slice(2).split(b).join('/')}}}}catch(_){}d=p.resolve(N(d));function N(d){if(o.platform()==='win32'&&d.charAt(0)==='/'&&/^[A-Za-z]$/.test(d.charAt(1))&&(d.length===2||d.charAt(2)==='/'))return d.charAt(1).toUpperCase()+':/'+d.slice(3);if(/^[A-Za-z]:/.test(d)){try{if(o.platform()==='linux'){var v=f.readFileSync('/proc/version','utf8').toLowerCase();if(v.includes('microsoft')){var b=String.fromCharCode(92),m=d.match(/^([A-Za-z]):/);if(m&&(d.charAt(2)==='/'||d.charAt(2)===b)){var dl=m[1].toLowerCase();d='/mnt/'+dl+d.slice(2).split(b).join('/')}}}}catch(_){}}return d}function F(x){try{return f.statSync(x).isFile()}catch(_){return false}}function L(x){x=(x||'').trim();if(x==='')return null;x=p.resolve(N(x));return F(p.join(x,p.join('scripts','github-coordination.js')))?x:null}var x=(process.env.OPENCODE_CONFIG_DIR||'').trim(),z=N((process.env.XDG_CONFIG_HOME||'').trim()),oc=x||(z?p.join(z,'opencode'):p.join(o.homedir(),'.config','opencode'));var r=L(process.env.CLAUDE_PLUGIN_ROOT)||L(process.env.ANTIGRAVITY_PLUGIN_ROOT)||L(process.env.GEMINI_PLUGIN_ROOT);if(r)return r;if(x){r=L(oc);if(r)return r}r=L(d)||L(p.join(o.homedir(),'.gemini','config','plugins','ecc'));if(r)return r;var s=['ecc','ecc@ecc','marketplaces/ecc','everything-claude-code','everything-claude-code@everything-claude-code','marketplaces/everything-claude-code'];for(var i=0;i<s.length;i++){r=L(p.join(d,'plugins',s[i]));if(r)return r}function D(x){try{return f.readdirSync(x,{withFileTypes:true}).filter(function(z){return z.isDirectory()}).map(function(z){return z.name})}catch(e){if(['ENOENT','ENOTDIR','EACCES','EPERM'].includes(e.code))return [];throw e}}var g=['ecc','everything-claude-code'];for(var j=0;j<g.length;j++){var c=p.join(d,'plugins','cache',g[j]);var O=D(c);for(var k=0;k<O.length;k++){var q=p.join(c,O[k]);var V=D(q);for(var m=0;m<V.length;m++){r=L(p.join(q,V[m]));if(r)return r}}}return L(oc)||''})())")" || {
    echo 'Could not inspect the ECC install directories.' >&2
    exit 1
  }
fi
if [ -z "$ECC_ROOT" ] || [ ! -f "$ECC_ROOT/scripts/github-coordination.js" ]; then
  echo 'ECC command script not found. Check the ECC plugin or install directory.' >&2
  exit 1
fi
node "$ECC_ROOT/scripts/github-coordination.js" validate <issue-number> --repo <owner/repo>
```

確認内容：

- 宣言された依存関係がクローズ済みかを確認し、結果を調整ステートへ記録します。
- 調整ブロックが存在しない場合や不正な場合は既定値にフォールバックします。パースの成功を保証する検査ではありません。
- `policy.validation` やCIの成功は検証しません。既存の検証ステートも結果で上書きされ得ます。リリースやレビューの承認ゲートとして単独で使用しないでください。

依存関係の検査は既定で先頭200件のIssueを走査します。その範囲外の依存Issueは、クローズ済みでも見つからない扱いになります。対象が多い場合は `--limit <N>` で検査範囲を増やしてください。この指定はvalidateとpublishの両方で利用できます。

関連ワークフロー（エイリアスではありません）：

- `/quality-gate`
