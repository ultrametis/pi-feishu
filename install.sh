#!/bin/sh
# pi-feishu one-line installer for Linux and macOS
#
#   curl -fsSL https://raw.githubusercontent.com/ultrametis/pi-feishu/main/install.sh | sh
#
# Environment variables:
#   PI_FEISHU_REF           Git ref to install (default: main; e.g. v0.0.1)
#   PI_FEISHU_PREFIX        Install prefix (default: ~/.local)
#   PI_FEISHU_NODE_DIR      Portable Node.js directory when Node is missing (default: ~/.local/share/pi-feishu/node)
#   PI_FEISHU_NODE_MIRROR   Node.js download mirror (default: https://nodejs.org/dist)
#   PI_FEISHU_NPM_REGISTRY  npm registry (default: npm config)
#   PI_FEISHU_TARBALL       Local path or URL of a source .tar.gz (instead of GitHub)
#   PI_FEISHU_NO_MODIFY_PATH=1  Do not edit shell rc files

set -eu

REPO="${PI_FEISHU_REPO:-ultrametis/pi-feishu}"
REF="${PI_FEISHU_REF:-main}"
PREFIX="${PI_FEISHU_PREFIX:-$HOME/.local}"
NODE_DIR="${PI_FEISHU_NODE_DIR:-$HOME/.local/share/pi-feishu/node}"
NODE_MIRROR="${PI_FEISHU_NODE_MIRROR:-https://nodejs.org/dist}"
NODE_MIRROR="${NODE_MIRROR%/}"
TARBALL="${PI_FEISHU_TARBALL:-}"
NO_MODIFY_PATH="${PI_FEISHU_NO_MODIFY_PATH:-0}"
NPM_REGISTRY="${PI_FEISHU_NPM_REGISTRY:-}"
MIN_NODE="22.19.0"

usage() {
  cat <<'EOF'
pi-feishu 安装脚本（Linux / macOS）

用法：
  curl -fsSL https://raw.githubusercontent.com/ultrametis/pi-feishu/main/install.sh | sh
  curl -fsSL .../install.sh | sh -s -- --ref v0.0.1 --prefix "$HOME/.local"

选项：
  --ref <ref>         要安装的 git 分支 / 标签（默认 main）
  --prefix <dir>      安装目录（默认 ~/.local，命令安装到 <dir>/bin）
  --registry <url>    npm registry（默认使用 npm 自身配置）
  --no-modify-path    不修改 shell 配置文件（~/.bashrc 等）
  -h, --help          显示本帮助

环境变量：PI_FEISHU_REF / PI_FEISHU_PREFIX / PI_FEISHU_NODE_DIR /
          PI_FEISHU_NODE_MIRROR / PI_FEISHU_NPM_REGISTRY / PI_FEISHU_TARBALL /
          PI_FEISHU_NO_MODIFY_PATH=1 与上面的选项等价。
EOF
}

log() { printf '==> %s\n' "$*"; }
note() { printf '    %s\n' "$*"; }
warn() { printf '提示：%s\n' "$*" >&2; }
die() { printf '错误：%s\n' "$*" >&2; exit 1; }
has() { command -v "$1" >/dev/null 2>&1; }

while [ $# -gt 0 ]; do
  case "$1" in
    --ref)
      [ $# -ge 2 ] || die "--ref 需要一个参数"
      REF="$2"; shift 2 ;;
    --prefix)
      [ $# -ge 2 ] || die "--prefix 需要一个参数"
      PREFIX="$2"; shift 2 ;;
    --registry)
      [ $# -ge 2 ] || die "--registry 需要一个参数"
      NPM_REGISTRY="$2"; shift 2 ;;
    --no-modify-path)
      NO_MODIFY_PATH="1"; shift ;;
    -h|--help)
      usage; exit 0 ;;
    *)
      die "未知参数：$1（使用 --help 查看用法）" ;;
  esac
done

case "$PREFIX" in
  /*) ;;
  *) PREFIX="$(pwd)/$PREFIX" ;;
esac
case "$NODE_DIR" in
  /*) ;;
  *) NODE_DIR="$(pwd)/$NODE_DIR" ;;
esac

WORK=""
cleanup() {
  if [ -n "${WORK:-}" ] && [ -d "$WORK" ]; then
    rm -rf "$WORK"
  fi
}
trap cleanup EXIT INT TERM

fetch_text() {
  if has curl; then
    curl -fsSL --connect-timeout 20 "$1"
  elif has wget; then
    wget -q -O - "$1"
  else
    die "需要 curl 或 wget 才能下载文件。"
  fi
}

download() {
  url="$1"
  dest="$2"
  if has curl; then
    curl -fsSL --retry 2 --retry-delay 1 --connect-timeout 20 -o "$dest" "$url"
  elif has wget; then
    wget -q -O "$dest" "$url"
  else
    die "需要 curl 或 wget 才能下载文件。"
  fi
}

node_ok_bin() {
  [ -n "${1:-}" ] && [ -x "$1" ] || return 1
  "$1" -e 'const [a,b,c]=process.versions.node.split(/\D+/).map(Number);process.exit(a>22||(a===22&&(b>19||(b===19&&c>=0)))?0:1)' >/dev/null 2>&1
}

NODE_BIN_DIR=""
PORTABLE_NODE=0

ensure_node() {
  existing="$(command -v node 2>/dev/null || true)"
  if node_ok_bin "$existing"; then
    NODE_BIN_DIR="$(dirname "$existing")"
    return 0
  fi

  if [ -n "$existing" ]; then
    note "检测到 Node.js $(node -v 2>/dev/null || printf '未知版本')，低于要求的 >= $MIN_NODE，将安装独立的 Node.js 22 LTS。"
  fi

  os="$(uname -s)"
  case "$os" in
    Linux) os="linux" ;;
    Darwin) os="darwin" ;;
    *) die "不支持的系统：$os。Linux/macOS 请使用 install.sh，Windows 请使用 install.ps1。" ;;
  esac

  arch="$(uname -m)"
  case "$arch" in
    x86_64|amd64) arch="x64" ;;
    arm64|aarch64) arch="arm64" ;;
    *) die "不支持的 CPU 架构：$arch（当前仅支持 x64 / arm64）。" ;;
  esac

  portable_bin="$NODE_DIR/current/bin/node"
  if node_ok_bin "$portable_bin"; then
    NODE_BIN_DIR="$NODE_DIR/current/bin"
    PORTABLE_NODE=1
    return 0
  fi

  version="${PI_FEISHU_NODE_VERSION:-}"
  if [ -z "$version" ]; then
    index="$(fetch_text "$NODE_MIRROR/index.json" 2>/dev/null || true)"
    version="$(printf '%s' "$index" | tr ',' '\n' | sed -n 's/.*"version":"v\(22\.[0-9][0-9]*\.[0-9][0-9]*\)".*/\1/p' | head -n 1)"
  fi
  [ -n "$version" ] || version="$MIN_NODE"

  log "未检测到可用的 Node.js（需要 >= $MIN_NODE）"
  log "正在安装 Node.js v$version 到 $NODE_DIR/v$version"
  archive="$WORK/node.tar.gz"
  download "$NODE_MIRROR/v$version/node-v$version-$os-$arch.tar.gz" "$archive"
  mkdir -p "$WORK/node-extract"
  tar -xzf "$archive" -C "$WORK/node-extract" || die "解压 Node.js 失败。"

  extracted="$WORK/node-extract/node-v$version-$os-$arch"
  [ -d "$extracted" ] || die "Node.js 压缩包结构异常：缺少 $extracted"

  mkdir -p "$NODE_DIR"
  dest="$NODE_DIR/v$version"
  if [ -d "$dest" ]; then
    node_ok_bin "$dest/bin/node" || rm -rf "$dest"
  fi
  if [ ! -d "$dest" ]; then
    mv "$extracted" "$dest" || die "无法写入 Node.js 目录：$dest"
  fi

  rm -f "$NODE_DIR/current"
  ln -s "v$version" "$NODE_DIR/current" || die "无法创建 Node.js 软链接：$NODE_DIR/current"
  NODE_BIN_DIR="$NODE_DIR/current/bin"
  PORTABLE_NODE=1
  node_ok_bin "$NODE_BIN_DIR/node" || die "Node.js 安装后无法运行：$NODE_BIN_DIR/node"
}

path_expr() {
  case "$1" in
    "$HOME"/*) printf '$HOME/%s' "${1#"$HOME"/}" ;;
    *) printf '%s' "$1" ;;
  esac
}

RCS_UPDATED=""
PATH_LINE=""

add_rc_block() {
  rc="$1"
  if [ -f "$rc" ] && grep -Fq '# >>> pi-feishu >>>' "$rc" 2>/dev/null; then
    # Already configured: keep the old block untouched if it is still correct.
    if grep -Fqx "$PATH_LINE" "$rc" 2>/dev/null; then
      return 1
    fi
    tmp="$rc.pi-feishu.$$"
    awk -v line="$PATH_LINE" '
      /^# >>> pi-feishu >>>$/ { skip = 1; next }
      /^# <<< pi-feishu <<<$/ { skip = 0; print line; next }
      skip != 1 { print }
    ' "$rc" > "$tmp" && mv "$tmp" "$rc" || {
      rm -f "$tmp"
      return 1
    }
  else
    printf '\n# >>> pi-feishu >>>\n%s\n# <<< pi-feishu <<<\n' "$PATH_LINE" >> "$rc" || return 1
  fi
  if [ -z "$RCS_UPDATED" ]; then
    RCS_UPDATED="$rc"
  else
    RCS_UPDATED="$RCS_UPDATED、$rc"
  fi
  return 0
}

PATH_MODE=""
configure_path() {
  node_entry=""
  if [ "$PORTABLE_NODE" = "1" ]; then
    node_entry="$(path_expr "$NODE_BIN_DIR"):"
  fi
  bin_entry="$(path_expr "$PREFIX/bin")"
  PATH_LINE="export PATH=\"${node_entry}${bin_entry}:\$PATH\""

  if [ "$NO_MODIFY_PATH" = "1" ]; then
    PATH_MODE="skipped"
    return 0
  fi

  in_current_path=0
  case ":$PATH:" in
    *":$PREFIX/bin:"*)
      if [ "$PORTABLE_NODE" != "1" ]; then
        in_current_path=1
      else
        case ":$PATH:" in
          *":$NODE_BIN_DIR:"*) in_current_path=1 ;;
        esac
      fi ;;
  esac
  if [ "$in_current_path" = "1" ]; then
    PATH_MODE="already"
    return 0
  fi

  case "$(basename "${SHELL:-sh}")" in
    zsh)
      add_rc_block "$HOME/.zshrc" || true ;;
    bash)
      add_rc_block "$HOME/.bashrc" || true
      if [ -f "$HOME/.bash_profile" ]; then
        add_rc_block "$HOME/.bash_profile" || true
      fi ;;
    fish)
      PATH_MODE="fish"
      return 0 ;;
    *)
      add_rc_block "$HOME/.profile" || true ;;
  esac

  if [ -n "$RCS_UPDATED" ]; then
    PATH_MODE="modified"
  else
    PATH_MODE="already"
  fi
}

WORK="$(mktemp -d "${TMPDIR:-/tmp}/pi-feishu-install.XXXXXX")" || die "无法创建临时目录。"
mkdir -p "$WORK/src"

log "检查 Node.js（需要 >= $MIN_NODE）"
ensure_node
PATH="$NODE_BIN_DIR:$PATH"
export PATH
log "使用 Node.js $(node -v)（$(command -v node)）"

has npm || die "未找到 npm，请确认 Node.js 安装完整。"
has tar || die "未找到 tar，请先安装 tar。"

if [ -n "$TARBALL" ]; then
  case "$TARBALL" in
    http://*|https://*|file://*)
      log "下载 pi-feishu（$TARBALL）"
      download "$TARBALL" "$WORK/src.tar.gz" ;;
    *)
      [ -f "$TARBALL" ] || die "找不到本地源码包：$TARBALL"
      cp "$TARBALL" "$WORK/src.tar.gz" ;;
  esac
else
  log "下载 pi-feishu 源码（$REPO@$REF）"
  download "https://codeload.github.com/$REPO/tar.gz/$REF" "$WORK/src.tar.gz"
fi

tar -xzf "$WORK/src.tar.gz" -C "$WORK/src" || die "解压源码包失败。"
SRC_DIR="$WORK/src"
if [ ! -f "$SRC_DIR/package.json" ]; then
  top="$(find "$SRC_DIR" -mindepth 1 -maxdepth 1 -type d | head -n 1 || true)"
  [ -n "$top" ] && [ -f "$top/package.json" ] || die "源码包中未找到 package.json。"
  SRC_DIR="$top"
fi

TGZ_NAME="$(cd "$SRC_DIR" && node -p "const p=require('./package.json'); p.name + '-' + p.version + '.tgz'")" || die "无法读取 package.json。"

log "安装构建依赖并编译"
(
  cd "$SRC_DIR"
  if [ -n "$NPM_REGISTRY" ]; then
    npm ci --ignore-scripts --no-audit --no-fund --loglevel=error --registry "$NPM_REGISTRY"
  else
    npm ci --ignore-scripts --no-audit --no-fund --loglevel=error
  fi
  npm run build --silent
  npm pack --silent >/dev/null
)
TGZ_PATH="$SRC_DIR/$TGZ_NAME"
[ -f "$TGZ_PATH" ] || die "npm pack 未生成安装包：$TGZ_NAME"

log "安装 pi-feishu 到 $PREFIX"
if [ -n "$NPM_REGISTRY" ]; then
  npm install -g --prefix "$PREFIX" --omit=dev --ignore-scripts --no-audit --no-fund --loglevel=error --registry "$NPM_REGISTRY" "$TGZ_PATH"
else
  npm install -g --prefix "$PREFIX" --omit=dev --ignore-scripts --no-audit --no-fund --loglevel=error "$TGZ_PATH"
fi

BIN="$PREFIX/bin/pi-feishu"
[ -x "$BIN" ] || die "安装完成但未找到命令：$BIN"

if VERSION_OUTPUT="$("$BIN" --version 2>&1)"; then
  :
else
  die "pi-feishu 已安装但无法运行：$VERSION_OUTPUT"
fi
VERSION_OUTPUT="$(printf '%s' "$VERSION_OUTPUT" | tail -n 1)"

configure_path

printf '\n'
printf 'pi-feishu %s 安装完成\n' "$VERSION_OUTPUT"
printf '  命令：%s\n' "$BIN"
case "$PATH_MODE" in
  modified)
    printf '  已把 PATH 写入：%s\n' "$RCS_UPDATED"
    printf '  重新打开终端，或执行 source %s 后即可直接使用 pi-feishu。\n' "$(printf '%s' "$RCS_UPDATED" | sed 's/、.*//')"
    ;;
  skipped)
    printf '  请把以下目录加入 PATH 后再使用 pi-feishu：\n'
    [ "$PORTABLE_NODE" = "1" ] && printf '    export PATH="%s:$PATH"\n' "$NODE_BIN_DIR"
    printf '    export PATH="%s:$PATH"\n' "$PREFIX/bin"
    ;;
  fish)
    printf '  检测到 fish shell，请执行一次：\n'
    [ "$PORTABLE_NODE" = "1" ] && printf '    fish_add_path %s\n' "$NODE_BIN_DIR"
    printf '    fish_add_path %s\n' "$PREFIX/bin"
    ;;
  already)
    printf '  PATH 中已包含命令目录，可直接使用 pi-feishu。\n'
    ;;
esac
printf '\n下一步：\n'
printf '  pi-feishu setup --name "Pi 助手"\n'
printf '  pi-feishu start\n'
if ! has pi; then
  printf '\n提示：未检测到 pi 命令。请先安装 Pi（https://pi.dev）并完成模型登录。\n'
fi
