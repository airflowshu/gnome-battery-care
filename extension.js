import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {QuickToggle, SystemIndicator} from 'resource:///org/gnome/shell/ui/quickSettings.js';

const CONSERVATION_PATH = '/sys/bus/platform/drivers/ideapad_acpi/VPC2004:00/conservation_mode';
const BAT_DIR = '/sys/class/power_supply/BAT0';
const AC_ONLINE_PATH = '/sys/class/power_supply/ADP0/online';

const UPOWER_BUS = 'org.freedesktop.UPower';
const UPOWER_BAT_PATH = '/org/freedesktop/UPower/devices/battery_BAT0';
const UPOWER_AC_PATH = '/org/freedesktop/UPower/devices/line_power_ADP0';
const UPOWER_DEV_IFACE = 'org.freedesktop.UPower.Device';

const SLOW_POLL_SECONDS = 10;
const FAST_POLL_SECONDS = 2;

const LOW_BATTERY_WARN_PCT = 10;
const LOW_BATTERY_CRITICAL_PCT = 5;
const LOW_BATTERY_RESET_PCT = 12;

const textDecoder = new TextDecoder('utf-8');

function readTextFile(path) {
    try {
        const [ok, contents] = GLib.file_get_contents(path);
        if (!ok || !contents)
            return null;
        return textDecoder.decode(contents).trim();
    } catch {
        return null;
    }
}

function readIntFile(path) {
    const raw = readTextFile(path);
    if (raw === null)
        return null;
    const val = Number.parseInt(raw, 10);
    return Number.isNaN(val) ? null : val;
}

function findAmdgpuPowerPath() {
    try {
        const dir = Gio.File.new_for_path('/sys/class/hwmon');
        const enumerator = dir.enumerate_children(
            'standard::name',
            Gio.FileQueryInfoFlags.NONE,
            null
        );
        let info;
        while ((info = enumerator.next_file(null)) !== null) {
            const name = info.get_name();
            const base = `/sys/class/hwmon/${name}`;
            if (readTextFile(`${base}/name`) === 'amdgpu') {
                const powerPath = `${base}/power1_input`;
                if (GLib.file_test(powerPath, GLib.FileTest.IS_REGULAR)) {
                    enumerator.close(null);
                    return powerPath;
                }
            }
        }
        enumerator.close(null);
    } catch (e) {
        console.debug(`[battery-conservation] hwmon scan skipped: ${e.message}`);
    }
    return null;
}

class ConservationController {
    constructor() {
        this._listeners = new Set();
        this._busy = false;
        this._fastPolling = false;
        this._timerId = 0;
        this._batSubId = 0;
        this._acSubId = 0;
        this._destroyed = false;
        this._apuPowerPath = findAmdgpuPowerPath();
        this._lastData = null;
        this._lowBatteryStage = 0;
        this._notificationSource = null;
        this._lowBatteryNotification = null;

        this._subscribeSignals();
        this._scheduleTimer();
    }

    addListener(callback) {
        this._listeners.add(callback);
        if (this._lastData)
            callback(this._lastData);
    }

    removeListener(callback) {
        this._listeners.delete(callback);
    }

    getLastData() {
        return this._lastData ?? this.readTelemetry();
    }

    readConservation() {
        const val = readTextFile(CONSERVATION_PATH);
        if (val !== null)
            return val === '1';

        const chargeTypes = readTextFile(`${BAT_DIR}/charge_types`);
        if (chargeTypes !== null)
            return chargeTypes.includes('[Long_Life]');

        return false;
    }

    readTelemetry() {
        const conservation = this.readConservation();
        const acOnline = readTextFile(AC_ONLINE_PATH) === '1';
        const status = readTextFile(`${BAT_DIR}/status`) ?? 'Unknown';
        const capacity = readIntFile(`${BAT_DIR}/capacity`);
        const voltageUv = readIntFile(`${BAT_DIR}/voltage_now`);
        const powerUw = readIntFile(`${BAT_DIR}/power_now`);
        const energyNowUwh = readIntFile(`${BAT_DIR}/energy_now`);
        const energyFullUwh = readIntFile(`${BAT_DIR}/energy_full`);
        const energyDesignUwh = readIntFile(`${BAT_DIR}/energy_full_design`);
        const cycleCount = readIntFile(`${BAT_DIR}/cycle_count`);

        const apuUw = this._apuPowerPath ? readIntFile(this._apuPowerPath) : null;

        const voltageV = voltageUv !== null ? voltageUv / 1_000_000 : null;
        const powerW = powerUw !== null ? powerUw / 1_000_000 : null;
        const currentA = (voltageV !== null && voltageV > 0 && powerW !== null)
            ? powerW / voltageV
            : null;
        const energyNowWh = energyNowUwh !== null ? energyNowUwh / 1_000_000 : null;
        const energyFullWh = energyFullUwh !== null ? energyFullUwh / 1_000_000 : null;
        const energyDesignWh = energyDesignUwh !== null ? energyDesignUwh / 1_000_000 : null;
        const healthPct = (energyFullWh !== null && energyDesignWh !== null && energyDesignWh > 0)
            ? (energyFullWh / energyDesignWh) * 100
            : null;
        const apuPptW = apuUw !== null ? apuUw / 1_000_000 : null;

        return {
            conservation,
            acOnline,
            status,
            capacity,
            voltageV,
            powerW,
            currentA,
            energyNowWh,
            energyFullWh,
            energyDesignWh,
            healthPct,
            cycleCount,
            apuPptW,
        };
    }

    refresh() {
        if (this._destroyed)
            return;
        this._lastData = this.readTelemetry();
        this._checkLowBattery(this._lastData);
        for (const cb of this._listeners) {
            try {
                cb(this._lastData);
            } catch (e) {
                console.error(`[battery-conservation] listener error: ${e.message}`);
            }
        }
    }

    _ensureNotificationSource() {
        if (!this._notificationSource) {
            this._notificationSource = new MessageTray.Source({
                title: '电池养护与电量监控',
                iconName: 'battery-caution-symbolic',
            });
            this._notificationSource.connect('destroy', () => {
                this._notificationSource = null;
            });
            Main.messageTray.add(this._notificationSource);
        }
        return this._notificationSource;
    }

    _dismissLowBatteryNotification() {
        const notif = this._lowBatteryNotification;
        this._lowBatteryNotification = null;
        if (notif)
            notif.destroy(MessageTray.NotificationDestroyedReason.SOURCE_CLOSED);
    }

    _buildLowBatteryMessage(data, stage) {
        const parts = [];
        if (data.powerW !== null && data.powerW >= 0.1)
            parts.push(`放电 ${data.powerW.toFixed(1)}W`);
        if (data.energyNowWh !== null && data.powerW !== null && data.powerW >= 0.5) {
            const mins = Math.max(1, Math.round((data.energyNowWh / data.powerW) * 60));
            parts.push(`预计约 ${mins} 分钟`);
        }
        if (data.voltageV !== null)
            parts.push(`电压 ${data.voltageV.toFixed(2)}V`);

        const detail = parts.length > 0 ? `（${parts.join(' · ')}）` : '';

        if (stage >= 2) {
            return {
                title: `电量极低 (${data.capacity}%)，即将断电`,
                body: `当前仅剩 ${data.capacity}%${detail}，请立即接入电源并保存工作！`,
            };
        }

        return {
            title: `电量不足 (${data.capacity}%)`,
            body: `当前仅剩 ${data.capacity}%${detail}，请尽快接入电源，避免突然断电关机。`,
        };
    }

    _showLowBatteryNotification(title, body) {
        this._dismissLowBatteryNotification();

        const source = this._ensureNotificationSource();
        const notification = new MessageTray.Notification({
            source,
            title,
            body,
            iconName: 'battery-caution-symbolic',
            urgency: MessageTray.Urgency.CRITICAL,
            privacyScope: MessageTray.PrivacyScope.SYSTEM,
            sound: new MessageTray.Sound(null, 'battery-low'),
        });

        notification.connect('destroy', () => {
            if (this._lowBatteryNotification === notification)
                this._lowBatteryNotification = null;
        });

        this._lowBatteryNotification = notification;
        source.addNotification(notification);
    }

    _checkLowBattery(data) {
        if (this._destroyed || data.capacity === null)
            return;

        if (data.acOnline || data.status === 'Charging') {
            this._lowBatteryStage = 0;
            this._dismissLowBatteryNotification();
            return;
        }

        if (data.capacity >= LOW_BATTERY_RESET_PCT) {
            this._lowBatteryStage = 0;
            this._dismissLowBatteryNotification();
            return;
        }

        if (data.capacity > LOW_BATTERY_WARN_PCT)
            return;

        const targetStage = data.capacity <= LOW_BATTERY_CRITICAL_PCT ? 2 : 1;
        const {title, body} = this._buildLowBatteryMessage(data, targetStage);

        if (targetStage > this._lowBatteryStage) {
            this._lowBatteryStage = targetStage;
            this._showLowBatteryNotification(title, body);
        } else if (this._lowBatteryNotification) {
            this._lowBatteryNotification.title = title;
            this._lowBatteryNotification.body = body;
        }
    }

    setFastPolling(fast) {
        if (this._fastPolling === fast)
            return;
        this._fastPolling = fast;
        this._scheduleTimer();
    }

    setConservation(enable) {
        if (this._busy || this._destroyed)
            return;
        this._busy = true;

        this._callEnableThreshold(enable, false);
    }

    _callEnableThreshold(targetEnable, isRetry) {
        Gio.DBus.system.call(
            UPOWER_BUS,
            UPOWER_BAT_PATH,
            UPOWER_DEV_IFACE,
            'EnableChargeThreshold',
            new GLib.Variant('(b)', [targetEnable]),
            null,
            Gio.DBusCallFlags.NONE,
            5000,
            null,
            (conn, res) => {
                if (this._destroyed)
                    return;

                try {
                    conn.call_finish(res);
                } catch (e) {
                    this._busy = false;
                    console.error(`[battery-conservation] EnableChargeThreshold failed: ${e.message}`);
                    Main.notifyError('电池养护模式切换失败', e.message);
                    this.refresh();
                    return;
                }

                // If conservation_mode was previously changed outside UPower, UPower's
                // cached state can cause a single no-op call; flip once to resync.
                const actual = this.readConservation();
                if (actual !== targetEnable && !isRetry) {
                    this._resyncAndRetry(targetEnable);
                    return;
                }

                this._busy = false;
                this.refresh();
            }
        );
    }

    _resyncAndRetry(targetEnable) {
        Gio.DBus.system.call(
            UPOWER_BUS,
            UPOWER_BAT_PATH,
            UPOWER_DEV_IFACE,
            'EnableChargeThreshold',
            new GLib.Variant('(b)', [!targetEnable]),
            null,
            Gio.DBusCallFlags.NONE,
            5000,
            null,
            (conn, res) => {
                if (this._destroyed)
                    return;
                try {
                    conn.call_finish(res);
                } catch (e) {
                    this._busy = false;
                    console.error(`[battery-conservation] resync failed: ${e.message}`);
                    this.refresh();
                    return;
                }
                this._callEnableThreshold(targetEnable, true);
            }
        );
    }

    _subscribeSignals() {
        const onPropsChanged = () => {
            if (!this._destroyed)
                this.refresh();
        };

        this._batSubId = Gio.DBus.system.signal_subscribe(
            UPOWER_BUS,
            'org.freedesktop.DBus.Properties',
            'PropertiesChanged',
            UPOWER_BAT_PATH,
            null,
            Gio.DBusSignalFlags.NONE,
            onPropsChanged
        );

        this._acSubId = Gio.DBus.system.signal_subscribe(
            UPOWER_BUS,
            'org.freedesktop.DBus.Properties',
            'PropertiesChanged',
            UPOWER_AC_PATH,
            null,
            Gio.DBusSignalFlags.NONE,
            onPropsChanged
        );
    }

    _scheduleTimer() {
        if (this._timerId) {
            GLib.Source.remove(this._timerId);
            this._timerId = 0;
        }
        const interval = this._fastPolling ? FAST_POLL_SECONDS : SLOW_POLL_SECONDS;
        this._timerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, interval, () => {
            this.refresh();
            return GLib.SOURCE_CONTINUE;
        });
    }

    destroy() {
        this._destroyed = true;
        if (this._timerId) {
            GLib.Source.remove(this._timerId);
            this._timerId = 0;
        }
        if (this._batSubId) {
            Gio.DBus.system.signal_unsubscribe(this._batSubId);
            this._batSubId = 0;
        }
        if (this._acSubId) {
            Gio.DBus.system.signal_unsubscribe(this._acSubId);
            this._acSubId = 0;
        }
        this._dismissLowBatteryNotification();
        if (this._notificationSource) {
            const source = this._notificationSource;
            this._notificationSource = null;
            source.destroy();
        }
        this._listeners.clear();
    }
}

const BatteryConservationToggle = GObject.registerClass(
class BatteryConservationToggle extends QuickToggle {
    _init(controller) {
        super._init({
            title: '电池养护',
            subtitle: '限充 ~60%',
            iconName: 'security-high-symbolic',
        });

        this._controller = controller;
        this._onUpdate = data => this._sync(data);

        this.connect('clicked', () => {
            this._controller.setConservation(!this.checked);
        });

        this._controller.addListener(this._onUpdate);
        this.connect('destroy', () => {
            this._controller.removeListener(this._onUpdate);
        });
    }

    _sync(data) {
        const checked = Boolean(data.conservation);
        const subtitle = checked ? '限充 ~60%' : '充至 100%';
        this.set({checked, subtitle});
    }
});

const BatteryConservationIndicator = GObject.registerClass(
class BatteryConservationIndicator extends SystemIndicator {
    _init(controller) {
        super._init();
        this.quickSettingsItems.push(new BatteryConservationToggle(controller));
    }
});

const BatteryConservationPanelButton = GObject.registerClass(
class BatteryConservationPanelButton extends PanelMenu.Button {
    _init(controller) {
        super._init(0.0, '电池养护与功耗状态');

        this._controller = controller;
        this._updatingUi = false;

        const box = new St.BoxLayout({style_class: 'bc-panel-box'});
        this._icon = new St.Icon({
            icon_name: 'security-high-symbolic',
            style_class: 'system-status-icon',
        });
        this._label = new St.Label({
            text: '',
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'bc-panel-label',
        });
        box.add_child(this._icon);
        box.add_child(this._label);
        this.add_child(box);

        this._switchItem = new PopupMenu.PopupSwitchMenuItem('电池养护模式 (限充 ~60%)', false);
        this._switchItem.connect('toggled', (_item, state) => {
            if (!this._updatingUi)
                this._controller.setConservation(state);
        });
        this.menu.addMenuItem(this._switchItem);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        this._rows = {
            mode: this._addInfoRow('供电状态'),
            power: this._addInfoRow('电池功率'),
            voltage: this._addInfoRow('电池电压'),
            apu: this._addInfoRow('APU 功耗'),
            capacity: this._addInfoRow('电量容量'),
            health: this._addInfoRow('电池健康'),
        };

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        const refreshItem = new PopupMenu.PopupMenuItem('立即刷新');
        refreshItem.connect('activate', () => this._controller.refresh());
        this.menu.addMenuItem(refreshItem);

        this.menu.connect('open-state-changed', (_menu, isOpen) => {
            this._controller.setFastPolling(isOpen);
            if (isOpen)
                this._controller.refresh();
        });

        this._onUpdate = data => this._sync(data);
        this._controller.addListener(this._onUpdate);

        this.connect('destroy', () => {
            this._controller.setFastPolling(false);
            this._controller.removeListener(this._onUpdate);
        });
    }

    _addInfoRow(title) {
        const item = new PopupMenu.PopupBaseMenuItem({
            reactive: false,
            can_focus: false,
            style_class: 'bc-info-item',
        });
        const keyLabel = new St.Label({
            text: title,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            opacity: 185,
            style_class: 'bc-info-key',
        });
        const valLabel = new St.Label({
            text: '--',
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'bc-info-value',
        });
        item.add_child(keyLabel);
        item.add_child(valLabel);
        this.menu.addMenuItem(item);
        return valLabel;
    }

    _formatTopLabel(data) {
        const p = data.powerW;

        if (data.status === 'Charging' && p !== null && p >= 0.1)
            return `+${p.toFixed(1)}W`;

        if (data.status === 'Discharging' && p !== null && p >= 0.1)
            return `-${p.toFixed(1)}W`;

        if (data.acOnline && (p === null || p < 0.1))
            return data.conservation ? '直供' : '满电 直供';

        return data.conservation ? '' : '正常';
    }

    _formatSupplyStatus(data) {
        if (data.status === 'Charging')
            return '外接电源 · 正在充电';
        if (data.status === 'Discharging')
            return '使用电池 · 放电中';
        if (data.acOnline) {
            if (data.conservation && (data.capacity === null || data.capacity < 98))
                return '外接电源直供 (限充保护)';
            if (data.status === 'Full')
                return '外接电源直供 (已充满)';
            return '外接电源直供 (绕过电池)';
        }
        return data.status;
    }

    _sync(data) {
        const isLowBattery = !data.acOnline &&
            data.status !== 'Charging' &&
            data.capacity !== null &&
            data.capacity <= LOW_BATTERY_WARN_PCT;

        if (isLowBattery) {
            this._icon.remove_style_class_name('bc-panel-icon-active');
            this._icon.add_style_class_name('bc-panel-low-battery');
            this._label.add_style_class_name('bc-panel-low-battery');
        } else {
            this._icon.remove_style_class_name('bc-panel-low-battery');
            this._label.remove_style_class_name('bc-panel-low-battery');
            if (data.conservation)
                this._icon.add_style_class_name('bc-panel-icon-active');
            else
                this._icon.remove_style_class_name('bc-panel-icon-active');
        }

        const topLabel = this._formatTopLabel(data);
        this._label.set_text(topLabel);
        this._label.visible = topLabel.length > 0;

        this._updatingUi = true;
        this._switchItem.setToggleState(Boolean(data.conservation));
        this._updatingUi = false;

        this._rows.mode.set_text(this._formatSupplyStatus(data));

        if (data.powerW !== null) {
            if (data.powerW < 0.05 && data.acOnline) {
                this._rows.power.set_text('0.00 W (绕过电池)');
            } else {
                const sign = data.status === 'Charging' ? '+' : (data.status === 'Discharging' ? '-' : '');
                const currText = data.currentA !== null ? ` (${data.currentA.toFixed(2)} A)` : '';
                this._rows.power.set_text(`${sign}${data.powerW.toFixed(2)} W${currText}`);
            }
        } else {
            this._rows.power.set_text('--');
        }

        if (data.voltageV !== null) {
            const perCell = data.voltageV / 3;
            this._rows.voltage.set_text(`${data.voltageV.toFixed(2)} V (单芯 ~${perCell.toFixed(2)} V)`);
        } else {
            this._rows.voltage.set_text('--');
        }

        this._rows.apu.set_text(
            data.apuPptW !== null ? `${data.apuPptW.toFixed(1)} W (PPT)` : '不可用'
        );

        if (data.capacity !== null && data.energyNowWh !== null && data.energyFullWh !== null) {
            this._rows.capacity.set_text(
                `${data.capacity}% · ${data.energyNowWh.toFixed(2)} / ${data.energyFullWh.toFixed(2)} Wh`
            );
        } else if (data.capacity !== null) {
            this._rows.capacity.set_text(`${data.capacity}%`);
        } else {
            this._rows.capacity.set_text('--');
        }

        if (data.healthPct !== null && data.cycleCount !== null) {
            this._rows.health.set_text(`${data.healthPct.toFixed(1)}% · ${data.cycleCount} 次循环`);
        } else if (data.cycleCount !== null) {
            this._rows.health.set_text(`${data.cycleCount} 次循环`);
        } else {
            this._rows.health.set_text('--');
        }
    }
});

export default class BatteryConservationExtension extends Extension {
    enable() {
        this._controller = new ConservationController();

        this._qsIndicator = new BatteryConservationIndicator(this._controller);
        Main.panel.statusArea.quickSettings.addExternalIndicator(this._qsIndicator);

        this._panelButton = new BatteryConservationPanelButton(this._controller);
        Main.panel.addToStatusArea(this.uuid, this._panelButton, 1, 'left');

        this._controller.refresh();
    }

    disable() {
        if (this._panelButton) {
            this._panelButton.destroy();
            this._panelButton = null;
        }
        if (this._qsIndicator) {
            this._qsIndicator.quickSettingsItems.forEach(item => item.destroy());
            this._qsIndicator.destroy();
            this._qsIndicator = null;
        }
        if (this._controller) {
            this._controller.destroy();
            this._controller = null;
        }
    }
}
