# GNOME 联想笔记本电池养护与功耗监控扩展

适用于 **GNOME Shell 48 / 49 / 50 / 51** 的轻量化原生扩展，专为支持 `ideapad_acpi` 养护模式（Conservation Mode）的联想笔记本（如小新 Pro / IdeaPad 系列）打造。

在顶部栏与快捷设置面板中提供**电池养护一键开关**、**实时电池与 AMD APU 功耗遥测**以及**两级低电量紧急告警**，免去配置 `sudo` / `polkit` 脚本的麻烦。

---

## 核心特性

- **一键切换电池养护模式（限充 ~60% / 完整充电 100%）**
  - 通过系统原生 UPower D-Bus 接口（`EnableChargeThreshold`）直接控制，无需额外 root 提权脚本；
  - 内置状态不一致自动重同步机制（即使外部改过 `conservation_mode`，也能正确切换）；
  - 同时集成到**顶部栏下拉菜单**与 **GNOME 快捷设置（Quick Settings）磁贴**。
- **顶部栏简洁状态展示**
  - 挂载在顶部栏左侧（紧邻工作区圆点），保持中间日期时间严格居中、不挤占右侧系统托盘空间；
  - 开启养护模式时盾牌图标呈绿色高亮（`#2ec27e`），文字仅显示关键状态（充电 `+xx.xW`、放电 `-xx.xW`、插电旁路 `直供` / `满电 直供`）。
- **下拉面板实时遥测**
  - 供电状态（充电 / 放电 / 外接电源直供绕过电池）
  - 实时电池功率与电流（`W` / `A`）
  - 电池总电压与估算单芯电压（默认按 3 芯计算）
  - AMD APU 实时功耗（读取 `hwmon` 中 `amdgpu` 的 `power1_input` PPT）
  - 当前电量百分比与实时能量（`Wh`）
  - 电池健康度与充放电循环次数
  - **智能轮询**：日常 10 秒低耗刷新 + 监听 UPower 属性变化；展开下拉菜单时自动切为 2 秒高频刷新。
- **两级低电量紧急告警（防老旧电池突然断电）**
  - 未插电且电量 **≤ 10%** 时，触发 `CRITICAL` 级系统通知（展示放电功率、预计剩余分钟数、实时电压，并播放 `battery-low` 提示音），同时顶部栏图标与文字变为珊瑚红（`#ff7b63`）；
  - 电量跌至 **≤ 5%** 时触发二次加急提醒；
  - 通知穿透勿扰模式、自动展开且常驻横幅；带 12% 迟滞防抖避免重复刷屏；**接入电源后自动消警并恢复样式**。

---

## 环境要求

- **桌面环境**：GNOME Shell 48 / 49 / 50 / 51（已在 Ubuntu + GNOME Shell 50.1 Wayland、联想小新 Pro 13 2020 锐龙版 `13ARE` 实测）
- **内核与驱动**：
  - 联想 `ideapad_acpi` 驱动（提供 `/sys/bus/platform/drivers/ideapad_acpi/VPC2004:00/conservation_mode` 或 `BAT0/charge_types`）
  - UPower 支持 `EnableChargeThreshold`（较新版本 UPower 原生支持）
- **可选**：AMD 核显驱动 `amdgpu`（用于读取 APU PPT 功耗；非 AMD 机型会自动显示「不可用」，不影响其余功能）

---

## 安装与卸载

### 一键安装 / 更新

```bash
git clone https://github.com/airflowshu/gnome-lenovo-battery-conservation.git
cd gnome-lenovo-battery-conservation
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

如需适配其他机型或个人偏好，可直接修改 `extension.js` 中的顶部常量：

| 常量 / 位置 | 默认值 | 说明 |
| --- | --- | --- |
| `BAT_DIR` / `AC_ONLINE_PATH` | `BAT0` / `ADP0` | 不同机型若为 `BAT1` / `AC` / `ACAD`，可按 `/sys/class/power_supply/` 实际名称修改 |
| `LOW_BATTERY_WARN_PCT` | `10` | 一级低电告警阈值（%） |
| `LOW_BATTERY_CRITICAL_PCT` | `5` | 二级紧急告警阈值（%） |
| `LOW_BATTERY_RESET_PCT` | `12` | 未插电时的告警状态重置迟滞阈值（%） |
| `Main.panel.addToStatusArea(..., 1, 'left')` | `'left'` | 顶部栏挂载区域，可改为 `'left'` / `'center'` / `'right'` |
| `const perCell = data.voltageV / 3` | `3` | 单芯电压估算节数（4 芯电池可改为 `/ 4`） |

---

## License

[MIT License](./LICENSE)
