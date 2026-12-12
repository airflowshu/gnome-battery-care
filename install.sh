#!/usr/bin/env bash
set -euo pipefail

UUID="battery-conservation@local"
SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TARGET_DIR="${HOME}/.local/share/gnome-shell/extensions/${UUID}"

if [[ "${1:-}" == "--uninstall" || "${1:-}" == "uninstall" ]]; then
    if command -v gnome-extensions >/dev/null 2>&1; then
        gnome-extensions disable "${UUID}" 2>/dev/null || true
    fi
    rm -rf "${TARGET_DIR}"
    echo "已卸载扩展: ${UUID}"
    echo "如正在使用 Wayland，请注销重新登录以完全清理内存中的旧模块。"
    exit 0
fi

mkdir -p "${TARGET_DIR}"
install -m 644 "${SRC_DIR}/extension.js" "${TARGET_DIR}/extension.js"
install -m 644 "${SRC_DIR}/metadata.json" "${TARGET_DIR}/metadata.json"
install -m 644 "${SRC_DIR}/stylesheet.css" "${TARGET_DIR}/stylesheet.css"

echo "已安装扩展文件到: ${TARGET_DIR}"

if command -v gnome-extensions >/dev/null 2>&1; then
    if gnome-extensions enable "${UUID}" 2>/dev/null; then
        echo "已启用扩展: ${UUID}"
    else
        echo "首次安装或新会话尚未扫描到扩展，请注销重新登录后再执行："
        echo "  gnome-extensions enable ${UUID}"
    fi
fi

echo
echo "提示：GNOME Shell 45+ (Wayland) 会在会话生命周期内缓存扩展的 ES Module。"
echo "如果是首次安装或更新了 extension.js，请注销重新登录后生效。"
