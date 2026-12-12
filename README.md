# GNOME Battery Care

适用于 **Ubuntu 26.04+ / GNOME Shell 48–51** 的通用笔记本电池养护、实时功耗监控与低电量防断电告警扩展。

基于 Linux 内核 `power_supply` 与 **UPower 1.90.5+ 原生充电阈值接口**（`EnableChargeThreshold`），开箱兼容 ThinkPad、联想小新/IdeaPad、华硕、戴尔、华为、LG Gram、Framework 等主流品牌笔记本，**无需额外 `sudo` / `polkit` 提权脚本**。

---

## 核心特性

- **全品牌通用电池限充开关（UPower 原生支持）**
  - 自动发现系统主电池与电源适配器（自动过滤蓝牙鼠标、键盘等 `scope=Device` 外设电池，无需手动修改 `BAT0`/`BAT1`、`ADP0`/`AC`/`ACAD`）；
  - 优先通过 UPower 标准属性读写限充状态与限充百分比（动态显示如 `限充 80%`、`限充 ~60%` 或 `限充保护`），同时保留联想 `ideapad_acpi` `conservation_mode` 兜底与缓存自动重同步；
  - 同步集成至**顶部栏下拉菜单**与 **GNOME 快捷设置（Quick Settings）磁贴**；
  - 若设备硬件不支持充电阈值，自动隐藏限充开关，仍完整保留功耗监控与低电量告警功能。
- **顶部栏极简功耗指示**
  - 挂载在顶部栏左侧（紧邻工作区圆点），保持中间日期时间严格居中、不挤占右侧系统托盘空间；
  - 开启限充保护时盾牌图标呈绿色高亮（`#2ec27e`），文字仅显示关键状态（充电 `+xx.xW`、放电 `-xx.xW`、插电旁路 `直供` / `满电 直供`）。
- **下拉面板实时遥测**
  - **供电状态**：充电中 / 放电中 / 外接电源直供（限充保护或已充满绕过电池）；
  - **电池功率与电流**：自动兼容 `power_now` 与 `current_now × voltage_now` 双路径及 UPower `EnergyRate` 兜底；
  - **电池电压与单芯估算**：按电池设计电压自动推算串联电芯数（2S / 3S / 4S / 6S 等）；
  - **电量容量与电池健康**：自动兼容 `energy_*`（µWh）与 `charge_*`（µAh）两类驱动，展示实时 `Wh`、健康度百分比与循环次数；
  - **AMD APU 功耗（PPT）**：在 AMD 平台自动读取 `hwmon/amdgpu/power1_input`，非 AMD 平台自动隐藏该行；
  - **智能轮询**：日常 10 秒低耗刷新 + 监听 UPower 属性变更；展开菜单自动切为 2 秒高频刷新。
- **两级低电量紧急告警（防老旧电池骤然断电）**
  - 未插电且电量 **≤ 10%** 时，弹出 `CRITICAL` 级系统通知（展示放电功率、预计剩余分钟数、实时电压，并播放 `battery-low` 提示音），顶部栏图标与文字同步切换为珊瑚红（`#ff7b63`）；
  - 电量跌至 **≤ 5%** 时触发二次加急提醒；
  - 通知穿透勿扰模式、自动展开且常驻横幅；内置 12% 迟滞防抖避免重复刷屏；**接入电源后自动消警并恢复正常样式**。

---

## 环境要求

- **桌面环境**：GNOME Shell 48 / 49 / 50 / 51（已在 Ubuntu 26.04 LTS + GNOME Shell 50.1 Wayland 实测）
- **电池限充功能**：需要 UPower ≥ 1.90.5（Ubuntu 25.10 / 26.04 自带）以及内核支持对应机型的充电阈值驱动（如 `ideapad_acpi`、`thinkpad_acpi`、`asus-nb-wmi`、`dell-laptop`、`huawei-wmi` 等）；若硬件不支持限充，扩展仍可作为通用电池功耗监控与低电告警工具使用。

---

## 安装与卸载

### 一键安装 / 更新

```bash
git clone https://github.com/airflowshu/gnome-battery-care.git
cd gnome-battery-care
chmod +x install.sh
./install.sh
```

> **Wayland 生效说明**：GNOME Shell 45+ 会在整个会话周期内缓存扩展的 ES Module（单纯禁用/启用不会重新加载磁盘上的 `extension.js`）。首次安装或更新 `extension.js` 后，请**注销重新登录**（或重启）；仅修改 `stylesheet.css` 时可通过 `gnome-extensions disable battery-conservation@local && gnome-extensions enable battery-conservation@local` 热生效。

### 卸载

```bash
./install.sh --uninstall
```

---

## 自定义调整

如需微调告警阈值或顶栏位置，可直接编辑 `extension.js`：

| 配置位置 | 默认值 | 说明 |
| --- | --- | --- |
| `LOW_BATTERY_WARN_PCT` | `10` | 一级低电告警阈值（%） |
| `LOW_BATTERY_CRITICAL_PCT` | `5` | 二级紧急告警阈值（%） |
| `LOW_BATTERY_RESET_PCT` | `12` | 未插电时的告警状态重置迟滞阈值（%） |
| `Main.panel.addToStatusArea(..., 1, 'left')` | `'left'` | 顶部栏挂载区域，可改为 `'left'` / `'center'` / `'right'` |

---

## License

[MIT License](./LICENSE)
