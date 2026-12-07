#!/usr/bin/env bash
set -eu
cd "$(dirname "$0")"
root=$PWD
jar=${TLA2TOOLS_JAR:-$root/.tools/tla2tools.jar}
pin=936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88
if [[ ! -f "$jar" ]]; then
  mkdir -p "$(dirname "$jar")"
  curl -fsSL --max-time 90 https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar -o "$jar"
fi
[[ $(shasum -a 256 "$jar" | cut -d' ' -f1) = "$pin" ]]
scratch=$(mktemp -d "$root/.tlc.XXXXXX")
trap 'rm -rf "$scratch"' EXIT
cp EccSteerNodes.tla "$scratch/"
cd "$scratch"
for target in "${@:-safety}"; do
  expected=''
  cp "$root/safety.cfg" check.cfg
  case "$target" in
    safety) ;;
    receiver) cp "$root/receiver.cfg" check.cfg ;;
    rx-no-node) sed 's/CheckNode = TRUE/CheckNode = FALSE/' "$root/receiver.cfg" > check.cfg; expected=RxFreshNode ;;
    rx-no-pair) sed -e 's/CheckPair = TRUE/CheckPair = FALSE/' -e 's/RxOrdered RxOnce/RxOrdered/' "$root/receiver.cfg" > check.cfg; expected=RxOrdered ;;
    no-node) sed 's/CheckNode = TRUE/CheckNode = FALSE/' "$root/safety.cfg" > check.cfg; expected=FreshNode ;;
    no-pair) sed 's/CheckPair = TRUE/CheckPair = FALSE/' "$root/safety.cfg" > check.cfg; expected=FreshPair ;;
    no-fence) sed 's/Fence = TRUE/Fence = FALSE/' "$root/safety.cfg" > check.cfg; expected=YielderOff ;;
    holder) echo 'INVARIANT HolderUnreachable' >> check.cfg; expected=HolderUnreachable ;;
    *) echo "Unknown target $target" >&2; exit 2 ;;
  esac
  rc=0
  timeout 900 java -XX:+UseSerialGC -Xmx512m -jar "$jar" -workers 1 -fp 0 -config check.cfg EccSteerNodes.tla > "$target.log" 2>&1 || rc=$?
  echo "target=$target exit=$rc"
  if [[ -n "$expected" ]]; then
    if [[ $rc != 12 ]] || ! grep -Fq "Invariant $expected is violated." "$target.log"; then cat "$target.log"; exit 1; fi
    awk '/^Error: Invariant/{trace=1} trace && /^State [0-9]+:|^Error: Invariant|^\/\\ (incarnation|epoch|winner|stage|packet|observation|localNode|issued|seen|delayed|accepted) = |states generated,/ {print}' "$target.log"
  else
    if [[ $rc != 0 ]] || ! grep -q 'Model checking completed. No error has been found.' "$target.log"; then cat "$target.log"; exit 1; fi
    grep -E 'Model checking completed|states generated,|depth of the complete' "$target.log"
  fi
done
