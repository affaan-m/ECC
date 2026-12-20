---
description: Check epic dependencies and record the result in coordination state.
---

# /epic-validate

Validate a single epic issue before publishing or review handoff.

If a source-only plugin install reports missing `sql.js`, install ECC’s locked production dependencies once with `npm --prefix "<ecc-runtime-root>" ci --omit=dev --ignore-scripts`. Replace `<ecc-runtime-root>` with the installed ECC directory.

Use a trusted ECC checkout or plugin directory with ECC’s own `package.json` and `package-lock.json` for the locked install, not the OpenCode config directory. When running a copied OpenCode script, use `export NODE_PATH="<ecc-runtime-root>/node_modules"` in the host environment so it can use those installed dependencies. For an ECC checkout or a project-scoped install you trust, use `export CLAUDE_PLUGIN_ROOT="<trusted-ecc-root>"` with that directory; the working directory alone does not select executable scripts.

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

What this checks:

- Checks whether declared dependencies are closed and records the result in coordination state.
- Missing or malformed coordination blocks fall back to defaults. This is not a successful-parse guarantee.
- Does not enforce `policy.validation` or verify CI success. It can overwrite an existing validation state with its result. Do not use it alone as a release or review approval gate.

Dependency checks scan the first 200 issues by default. A closed dependency outside that window is treated as missing. Increase the window with `--limit <N>` for larger repositories; both validate and publish honor this option.

Related workflows (not aliases):

- `/quality-gate`
