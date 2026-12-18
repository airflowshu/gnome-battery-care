# GNOME Battery Care

适用于 **Ubuntu 26.04+ / GNOME Shell 48–51** 的通用笔记本电池养护、实时功耗监控与低电量防断电告警扩展。

**零占用顶部栏空间**——无缝接管 GNOME 快捷设置面板左上角原生电池胶囊，点击原地展开原生风格卡片，提供基于 **UPower 1.90.5+ 充电阈值接口** 的跨品牌限充开关、实时电池与功耗遥测以及两级低电量紧急告警，**无需任何 `sudo` / `polkit` 提权脚本**。

---

## 核心特性

- **原生融合，顶部栏零负担**
  - 不在顶部栏新增任何额外按钮，保留 GNOME 原生右上角电池图标与百分比；
  - 无损替换快捷设置面板左上角 `[⚡🔋 100%]` 胶囊，直接展示 **电量百分比 + 实时功耗/直供状态**（如 `60% · 直供`、`45% · +22.0W`、`82% · -11.2W`）；
  - 开启养护模式时电池图标自动变为绿色（`#2ec27e`）；禁用扩展时完整还原原生按钮，快捷设置底部网格保持工整对称。
- **原生内嵌展开卡片（`QuickToggleMenu`）**
  - 点击左上角电池胶囊即可像 Wi-Fi / 蓝牙 / 关机按钮一样在面板内优雅展开卡片；
  - **全品牌通用限充开关**：自动发现主电池与电源适配器（自动过滤蓝牙鼠标、键盘等 `scope=Device` 外设电池），优先通过 UPower 标准属性读写限充状态与限充百分比（动态显示如 `限充 80%`、`限充 ~60%` 或 `限充保护`），保留联想 `ideapad_acpi` 兜底与缓存重同步；拨动开关后卡片保持展开，可实时观察功耗降为直供 `0.00 W`；
  - 若设备硬件不支持充电阈值，自动隐藏限充开关，完整保留功耗监控与低电量告警；
  - 底部保留 **「立即刷新」** 与 **「电源设置…」**，完全不丢失原按钮一键进入系统电源设置的能力。
- **全平台实时遥测**
  - **供电状态**：充电中 / 放电中 / 外接电源直供（限充保护或已充满绕过电池）；
  - **电池功率与电流**：自动兼容 `power_now`、`current_now × voltage_now` 与 UPower `EnergyRate`；
  - **电池电压与单芯估算**：按电池设计电压自动推算串联电芯数（2S / 3S / 4S / 6S 等）；
  - **电量容量与电池健康**：自动兼容 `energy_*`（µWh）与 `charge_*`（µAh）两类驱动，展示实时 `Wh`、健康度百分比与循环次数；
  - **AMD APU 功耗（PPT）**：在 AMD 平台自动读取 `hwmon/amdgpu/power1_input`，非 AMD 平台自动隐藏该行；
  - **智能轮询**：后台 10 秒低耗刷新 + 监听 UPower 属性变更；打开快捷设置面板时自动切为 2 秒高频刷新。
- **两级低电量紧急告警（防老旧电池骤然断电）**
  - 未插电且电量 **≤ 10%** 时，弹出 `CRITICAL` 级系统通知（展示放电功率、预计剩余分钟数、实时电压，并播放 `battery-low` 提示音），电池胶囊与展开卡片同步切换为珊瑚红（`#ff7b63`）；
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

如需微调告警阈值，可直接编辑 `extension.js` 顶部常量：

| 常量 | 默认值 | 说明 |
| --- | --- | --- |
| `LOW_BATTERY_WARN_PCT` | `10` | 一级低电告警阈值（%） |
| `LOW_BATTERY_CRITICAL_PCT` | `5` | 二级紧急告警阈值（%） |
| `LOW_BATTERY_RESET_PCT` | `12` | 未插电时的告警状态重置迟滞阈值（%） |

---

## License

[MIT License](./LICENSE)
