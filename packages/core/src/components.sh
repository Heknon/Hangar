# hangar-components: which bundle components the environment image already provides.
#   detect <out|-> <name>=<command>...  "<name> <version|-> <path|->" for each; the login shell's PATH counts, the bundle's dirs do not
#   copy <bundle> <dst> <name>[=image|=bundle]...
#                                       the bundle's core, then each named component the image lacks (per <dst>/.image)
#   node                                the Node to run init with: the bundle's, else the image's if compatible
set -f
home=${HANGAR_HOME:-/opt/hangar}

vge() {
  a=${1%%[-+]*} b=${2%%[-+]*}
  while [ -n "$a$b" ]; do
    x=${a%%.*} y=${b%%.*}
    [ "${x:-0}" -gt "${y:-0}" ] && return 0
    [ "${x:-0}" -lt "${y:-0}" ] && return 1
    case $a in *.*) a=${a#*.} ;; *) a= ;; esac
    case $b in *.*) b=${b#*.} ;; *) b= ;; esac
  done
}

# fits <version|-> <range>: range is *, >=X or =X (pre-release suffixes ignored)
fits() {
  case $2 in "" | "*") return 0 ;; esac
  [ "$1" != - ] || return 1
  case $2 in
    ">="*) vge "$1" "${2#>=}" ;;
    "="*) vge "$1" "${2#=}" && vge "${2#=}" "$1" ;;
    *) return 1 ;;
  esac
}

# lookup <file> <name>: the rest of the line that starts with <name>
lookup() {
  [ -r "$1" ] || return 1
  while read -r n rest; do
    [ "$n" = "$2" ] && { printf '%s' "$rest"; return 0; }
  done < "$1"
  return 1
}

search_path() {
  login=$(sh -lc 'printf "\nHANGAR_PATH=%s\n" "$PATH"' < /dev/null 2> /dev/null | while IFS= read -r line; do
    case $line in HANGAR_PATH=*) printf '%s' "${line#HANGAR_PATH=}" ;; esac
  done)
  found= IFS=:
  for dir in $PATH $login; do
    case $dir in "" | "$home" | "$home"/*) continue ;; esac
    case ":$found:" in *":$dir:"*) continue ;; esac
    found=${found:+$found:}$dir
  done
  unset IFS
  printf '%s' "$found"
}

version_of() {
  line=$($timeout "$1" --version < /dev/null 2> /dev/null | { IFS= read -r l; printf '%s' "$l"; })
  for w in $line; do
    w=${w#"${w%%[0-9]*}"} w=${w%%[!0-9.]*}
    case $w in *[0-9].[0-9]*) printf '%s' "${w%.}"; return ;; esac
  done
  printf -
}

each() {
  for spec do
    name=${spec%%=*}
    path=$(command -v "${spec#*=}" 2> /dev/null) || path=
    case $path in
      /*) printf '%s %s %s\n' "$name" "$(version_of "$path")" "$path" ;;
      *) printf '%s - -\n' "$name" ;;
    esac
  done
}

detect() {
  out=$1
  shift
  PATH=$(search_path)
  export PATH
  timeout=
  command -v timeout > /dev/null 2>&1 && timeout="timeout 20"
  if [ "$out" = - ]; then each "$@"; else each "$@" > "$out.tmp" && mv "$out.tmp" "$out"; fi
}

# needs <bundle> <dst> <name> <force>: does the environment need the bundle's copy?
needs() {
  [ "$4" = bundle ] && return 0
  info=$(lookup "$2/.image" "$3") || info="- -"
  [ "${info#* }" = - ] && { [ "$4" != image ]; return; }
  [ "$4" = image ] && return 1
  range=$(lookup "$1/components.txt" "$3") || range="*"
  ! fits "${info%% *}" "$range"
}

copy() {
  src=$1 dst=$2
  shift 2
  if [ ! -f "$src/components.txt" ]; then
    cp -R "$src/." "$dst/"
    return
  fi
  set +f
  for entry in "$src"/* "$src"/.[!.]*; do
    [ -e "$entry" ] && [ "${entry##*/}" != components ] || continue
    cp -R "$entry" "$dst/" || exit 1
  done
  set -f
  mkdir -p "$dst/components"
  : > "$dst/.copied"
  for want do
    name=${want%%=*} force=
    case $want in *=*) force=${want#*=} ;; esac
    [ -d "$src/components/$name" ] && needs "$src" "$dst" "$name" "$force" || continue
    cp -R "$src/components/$name" "$dst/components/" || exit 1
    echo "$name" >> "$dst/.copied"
  done
  echo "hangar: copied the bundle's core and: $(echo $(cat "$dst/.copied"))"
}

node_path() {
  if [ -x "$home/components/node/bin/node" ]; then
    printf '%s\n' "$home/components/node/bin/node"
    return
  fi
  set -- $(detect - node=node)
  range=$(lookup "$home/components.txt" node) || range=">=22.18"
  [ "$3" != - ] && fits "$2" "$range" && printf '%s\n' "$3"
}

command=$1
shift
case $command in
  detect) detect "$@" ;;
  copy) copy "$@" ;;
  node) node_path ;;
  *) echo "usage: hangar-components detect|copy|node ..." >&2; exit 2 ;;
esac
