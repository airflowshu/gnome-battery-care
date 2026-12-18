import Atk from 'gi://Atk';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Shell from 'gi://Shell';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import {PopupAnimation} from 'resource:///org/gnome/shell/ui/boxpointer.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {QuickToggle} from 'resource:///org/gnome/shell/ui/quickSettings.js';

const POWER_SUPPLY_ROOT = '/sys/class/power_supply';
const IDEAPAD_DRIVER_ROOT = '/sys/bus/platform/drivers/ideapad_acpi';

const UPOWER_BUS = 'org.freedesktop.UPower';
const UPOWER_DEV_IFACE = 'org.freedesktop.UPower.Device';

const SLOW_POLL_SECONDS = 10;
const FAST_POLL_SECONDS = 2;

const LOW_BATTERY_WARN_PCT = 10;
const LOW_BATTERY_CRITICAL_PCT = 5;
const LOW_BATTERY_RESET_PCT = 12;

const ATTACH_RETRY_MS = 100;
const ATTACH_MAX_RETRIES = 50;

const textDecoder = new TextDecoder('utf-8');

function readTextFile(path) {
    if (!path)
        return null;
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

function listDirNames(path) {
    const names = [];
    try {
        const dir = Gio.File.new_for_path(path);
        const enumerator = dir.enumerate_children(
            'standard::name',
            Gio.FileQueryInfoFlags.NONE,
            null
        );
        let info;
        while ((info = enumerator.next_file(null)) !== null)
            names.push(info.get_name());
        enumerator.close(null);
    } catch (e) {
        console.debug(`[battery-care] dir scan skipped (${path}): ${e.message}`);
    }
    return names.sort();
}

function findIdeapadConservationPath() {
    for (const name of listDirNames(IDEAPAD_DRIVER_ROOT)) {
        const candidate = `${IDEAPAD_DRIVER_ROOT}/${name}/conservation_mode`;
        if (GLib.file_test(candidate, GLib.FileTest.IS_REGULAR))
            return candidate;
    }
    return null;
}

function discoverPowerDevices() {
    const batteries = [];
    const mainsAc = [];
    const usbAc = [];

    for (const name of listDirNames(POWER_SUPPLY_ROOT)) {
        const base = `${POWER_SUPPLY_ROOT}/${name}`;
        const scope = readTextFile(`${base}/scope`);
        // Skip peripheral HID/Bluetooth device batteries (mouse, keyboard, headset, etc.)
        if (scope === 'Device')
            continue;

        const type = readTextFile(`${base}/type`);
        if (type === 'Battery') {
            const present = readTextFile(`${base}/present`) !== '0';
            batteries.push({name, dir: base, present});
        } else if (type === 'Mains') {
            const onlinePath = `${base}/online`;
            if (GLib.file_test(onlinePath, GLib.FileTest.IS_REGULAR))
                mainsAc.push({name, onlinePath});
        } else if (type && type.startsWith('USB')) {
            const onlinePath = `${base}/online`;
            if (GLib.file_test(onlinePath, GLib.FileTest.IS_REGULAR))
                usbAc.push({name, onlinePath});
        }
    }

    const primaryBat = batteries.find(b => b.present) ?? batteries[0] ?? null;
    const acList = mainsAc.length > 0 ? mainsAc : usbAc;

    return {
        batName: primaryBat?.name ?? null,
        batDir: primaryBat?.dir ?? null,
        acOnlinePaths: acList.map(a => a.onlinePath),
        upowerBatPath: primaryBat
            ? `/org/freedesktop/UPower/devices/battery_${primaryBat.name}`
            : null,
        upowerAcPaths: acList.map(a => `/org/freedesktop/UPower/devices/line_power_${a.name}`),
        ideapadConservationPath: findIdeapadConservationPath(),
    };
}

function findAmdgpuPowerPath() {
    for (const name of listDirNames('/sys/class/hwmon')) {
        const base = `/sys/class/hwmon/${name}`;
        if (readTextFile(`${base}/name`) === 'amdgpu') {
            const powerPath = `${base}/power1_input`;
            if (GLib.file_test(powerPath, GLib.FileTest.IS_REGULAR))
                return powerPath;
        }
    }
    return null;
}

function estimateCellCount(voltageDesignV, voltageV) {
    if (voltageDesignV !== null && voltageDesignV >= 5.0)
        return Math.max(1, Math.round(voltageDesignV / 3.75));
    if (voltageV !== null && voltageV >= 5.0)
        return Math.max(1, Math.round(voltageV / 3.9));
    return null;
}

function formatLimitLabel(data) {
    if (data.thresholdEndPct !== null)
        return `限充 ${data.thresholdEndPct}%`;
    if (data.isIdeaPadFixed)
        return '限充 ~60%';
    return '限充保护';
}

function formatPillTitle(data) {
    if (!data.hasBattery)
        return '无电池';

    const pctText = data.capacity !== null ? `${data.capacity}%` : '--%';
    const p = data.powerW;

    if (data.status === 'Charging' && p !== null && p >= 0.1)
        return `${pctText} · +${p.toFixed(1)}W`;

    if (data.status === 'Discharging' && p !== null && p >= 0.1)
        return `${pctText} · -${p.toFixed(1)}W`;

    if (data.acOnline && (p === null || p < 0.1))
        return `${pctText} · 直供`;

    return pctText;
}

class ConservationController {
    constructor() {
        this._listeners = new Set();
        this._busy = false;
        this._fastPolling = false;
        this._timerId = 0;
        this._subIds = [];
        this._destroyed = false;

        this._devices = discoverPowerDevices();
        this._apuPowerPath = findAmdgpuPowerPath();
        this._upowerProps = {
            thresholdSupported: null,
            thresholdEnabled: null,
            chargeStartThreshold: null,
            chargeEndThreshold: null,
            energyRate: null,
            percentage: null,
        };

        this._lastData = null;
        this._lowBatteryStage = 0;
        this._notificationSource = null;
        this._lowBatteryNotification = null;

        this._subscribeSignals();
        this._fetchUpowerProps();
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

    readSysfsConservation() {
        const {ideapadConservationPath, batDir} = this._devices;

        if (ideapadConservationPath) {
            const val = readTextFile(ideapadConservationPath);
            if (val !== null)
                return val === '1';
        }

        if (!batDir)
            return null;

        const chargeTypes = readTextFile(`${batDir}/charge_types`);
        if (chargeTypes !== null && chargeTypes.includes('[Long_Life]'))
            return true;

        const endPct = readIntFile(`${batDir}/charge_control_end_threshold`);
        if (endPct !== null)
            return endPct > 0 && endPct < 100;

        if (chargeTypes !== null &&
            (chargeTypes.includes('[Standard]') || chargeTypes.includes('[Fast]')))
            return false;

        return null;
    }

    readThresholdInfo() {
        const {ideapadConservationPath, batDir} = this._devices;
        const chargeTypes = batDir ? readTextFile(`${batDir}/charge_types`) : null;
        const sysfsEndPct = batDir ? readIntFile(`${batDir}/charge_control_end_threshold`) : null;
        const sysfsHasEndThreshold = batDir
            ? GLib.file_test(`${batDir}/charge_control_end_threshold`, GLib.FileTest.IS_REGULAR)
            : false;

        const isIdeaPadFixed = Boolean(ideapadConservationPath) ||
            Boolean(chargeTypes?.includes('Long_Life'));

        const sysfsSupported = isIdeaPadFixed || sysfsHasEndThreshold;
        const thresholdSupported = this._upowerProps.thresholdSupported !== null
            ? (this._upowerProps.thresholdSupported || sysfsSupported)
            : sysfsSupported;

        let conservation = false;
        if (ideapadConservationPath) {
            const val = readTextFile(ideapadConservationPath);
            conservation = val !== null
                ? val === '1'
                : Boolean(this._upowerProps.thresholdEnabled);
        } else if (this._upowerProps.thresholdEnabled !== null) {
            conservation = this._upowerProps.thresholdEnabled;
        } else {
            conservation = Boolean(this.readSysfsConservation());
        }

        let thresholdEndPct = null;
        const upowerEnd = this._upowerProps.chargeEndThreshold;
        if (upowerEnd !== null && upowerEnd > 0 && upowerEnd < 100)
            thresholdEndPct = upowerEnd;
        else if (sysfsEndPct !== null && sysfsEndPct > 0 && sysfsEndPct < 100)
            thresholdEndPct = sysfsEndPct;

        return {
            thresholdSupported,
            conservation,
            thresholdEndPct,
            isIdeaPadFixed,
        };
    }

    readTelemetry() {
        const {batDir, acOnlinePaths} = this._devices;
        const threshold = this.readThresholdInfo();

        const status = batDir ? (readTextFile(`${batDir}/status`) ?? 'Unknown') : 'Unknown';
        const acOnline = acOnlinePaths.length > 0
            ? acOnlinePaths.some(p => readTextFile(p) === '1')
            : (status === 'Charging' || status === 'Full' || status === 'Not charging');

        let capacity = batDir ? readIntFile(`${batDir}/capacity`) : null;
        const voltageUv = batDir ? readIntFile(`${batDir}/voltage_now`) : null;
        const voltageDesignUv = batDir ? readIntFile(`${batDir}/voltage_min_design`) : null;
        const powerUw = batDir ? readIntFile(`${batDir}/power_now`) : null;
        const currentUa = batDir ? readIntFile(`${batDir}/current_now`) : null;

        const energyNowUwh = batDir ? readIntFile(`${batDir}/energy_now`) : null;
        const energyFullUwh = batDir ? readIntFile(`${batDir}/energy_full`) : null;
        const energyDesignUwh = batDir ? readIntFile(`${batDir}/energy_full_design`) : null;

        const chargeNowUah = batDir ? readIntFile(`${batDir}/charge_now`) : null;
        const chargeFullUah = batDir ? readIntFile(`${batDir}/charge_full`) : null;
        const chargeDesignUah = batDir ? readIntFile(`${batDir}/charge_full_design`) : null;

        const rawCycles = batDir ? readIntFile(`${batDir}/cycle_count`) : null;
        const cycleCount = rawCycles !== null && rawCycles > 0 ? rawCycles : null;

        const apuUw = this._apuPowerPath ? readIntFile(this._apuPowerPath) : null;

        const voltageV = voltageUv !== null ? voltageUv / 1_000_000 : null;
        const voltageDesignV = voltageDesignUv !== null ? voltageDesignUv / 1_000_000 : null;
        const cellCount = estimateCellCount(voltageDesignV, voltageV);

        let currentA = currentUa !== null ? Math.abs(currentUa) / 1_000_000 : null;
        let powerW = powerUw !== null ? Math.abs(powerUw) / 1_000_000 : null;
        if (powerW === null && currentA !== null && voltageV !== null)
            powerW = currentA * voltageV;
        if (powerW === null && this._upowerProps.energyRate !== null)
            powerW = Math.abs(this._upowerProps.energyRate);
        if (currentA === null && voltageV !== null && voltageV > 0 && powerW !== null)
            currentA = powerW / voltageV;

        const refV = voltageDesignV ?? voltageV;
        let energyNowWh = energyNowUwh !== null ? energyNowUwh / 1_000_000 : null;
        let energyFullWh = energyFullUwh !== null ? energyFullUwh / 1_000_000 : null;
        let energyDesignWh = energyDesignUwh !== null ? energyDesignUwh / 1_000_000 : null;

        if (energyNowWh === null && chargeNowUah !== null && refV !== null)
            energyNowWh = (chargeNowUah / 1_000_000) * refV;
        if (energyFullWh === null && chargeFullUah !== null && refV !== null)
            energyFullWh = (chargeFullUah / 1_000_000) * refV;
        if (energyDesignWh === null && chargeDesignUah !== null && refV !== null)
            energyDesignWh = (chargeDesignUah / 1_000_000) * refV;

        let healthPct = null;
        if (energyFullUwh !== null && energyDesignUwh !== null && energyDesignUwh > 0)
            healthPct = (energyFullUwh / energyDesignUwh) * 100;
        else if (chargeFullUah !== null && chargeDesignUah !== null && chargeDesignUah > 0)
            healthPct = (chargeFullUah / chargeDesignUah) * 100;

        if (capacity === null) {
            if (energyNowWh !== null && energyFullWh !== null && energyFullWh > 0)
                capacity = Math.min(100, Math.max(0, Math.round((energyNowWh / energyFullWh) * 100)));
            else if (this._upowerProps.percentage !== null)
                capacity = Math.round(this._upowerProps.percentage);
        }

        const apuPptW = apuUw !== null ? apuUw / 1_000_000 : null;

        return {
            hasBattery: Boolean(batDir),
            thresholdSupported: threshold.thresholdSupported,
            conservation: threshold.conservation,
            thresholdEndPct: threshold.thresholdEndPct,
            isIdeaPadFixed: threshold.isIdeaPadFixed,
            acOnline,
            status,
            capacity,
            voltageV,
            cellCount,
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
                console.error(`[battery-care] listener error: ${e.message}`);
            }
        }
    }

    _applyUpowerProps(props) {
        if (!props || typeof props !== 'object')
            return;
        if (typeof props.ChargeThresholdSupported === 'boolean')
            this._upowerProps.thresholdSupported = props.ChargeThresholdSupported;
        if (typeof props.ChargeThresholdEnabled === 'boolean')
            this._upowerProps.thresholdEnabled = props.ChargeThresholdEnabled;
        if (typeof props.ChargeStartThreshold === 'number')
            this._upowerProps.chargeStartThreshold = props.ChargeStartThreshold;
        if (typeof props.ChargeEndThreshold === 'number')
            this._upowerProps.chargeEndThreshold = props.ChargeEndThreshold;
        if (typeof props.EnergyRate === 'number')
            this._upowerProps.energyRate = props.EnergyRate;
        if (typeof props.Percentage === 'number')
            this._upowerProps.percentage = props.Percentage;
    }

    _fetchUpowerProps() {
        const {upowerBatPath} = this._devices;
        if (!upowerBatPath || this._destroyed)
            return;

        Gio.DBus.system.call(
            UPOWER_BUS,
            upowerBatPath,
            'org.freedesktop.DBus.Properties',
            'GetAll',
            new GLib.Variant('(s)', [UPOWER_DEV_IFACE]),
            null,
            Gio.DBusCallFlags.NONE,
            3000,
            null,
            (conn, res) => {
                if (this._destroyed)
                    return;
                try {
                    const reply = conn.call_finish(res);
                    const [props] = reply.deepUnpack();
                    this._applyUpowerProps(props);
                    this.refresh();
                } catch (e) {
                    console.debug(`[battery-care] UPower GetAll skipped: ${e.message}`);
                }
            }
        );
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
        if (this._destroyed || !data.hasBattery || data.capacity === null)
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
        if (this._busy || this._destroyed || !this._devices.upowerBatPath)
            return;
        this._busy = true;

        this._callEnableThreshold(enable, false);
    }

    _callEnableThreshold(targetEnable, isRetry) {
        Gio.DBus.system.call(
            UPOWER_BUS,
            this._devices.upowerBatPath,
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
                    console.error(`[battery-care] EnableChargeThreshold failed: ${e.message}`);
                    Main.notifyError('电池养护模式切换失败', e.message);
                    this.refresh();
                    return;
                }

                // If kernel charge threshold was changed outside UPower, UPower's cached
                // state can cause a single no-op call; flip once to resync.
                const sysfsActual = this.readSysfsConservation();
                if (sysfsActual !== null && sysfsActual !== targetEnable && !isRetry) {
                    this._resyncAndRetry(targetEnable);
                    return;
                }

                this._busy = false;
                this._upowerProps.thresholdEnabled = targetEnable;
                this._fetchUpowerProps();
                this.refresh();
            }
        );
    }

    _resyncAndRetry(targetEnable) {
        Gio.DBus.system.call(
            UPOWER_BUS,
            this._devices.upowerBatPath,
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
                    console.error(`[battery-care] resync failed: ${e.message}`);
                    this.refresh();
                    return;
                }
                this._callEnableThreshold(targetEnable, true);
            }
        );
    }

    _subscribeSignals() {
        const {upowerBatPath, upowerAcPaths} = this._devices;

        if (upowerBatPath) {
            const id = Gio.DBus.system.signal_subscribe(
                UPOWER_BUS,
                'org.freedesktop.DBus.Properties',
                'PropertiesChanged',
                upowerBatPath,
                null,
                Gio.DBusSignalFlags.NONE,
                (_conn, _sender, _path, _iface, _signal, params) => {
                    if (this._destroyed)
                        return;
                    try {
                        const [ifaceName, changed] = params.deepUnpack();
                        if (ifaceName === UPOWER_DEV_IFACE)
                            this._applyUpowerProps(changed);
                    } catch {
                        // Ignore malformed signal payloads; sysfs refresh still runs below.
                    }
                    this.refresh();
                }
            );
            this._subIds.push(id);
        }

        for (const acPath of upowerAcPaths) {
            const id = Gio.DBus.system.signal_subscribe(
                UPOWER_BUS,
                'org.freedesktop.DBus.Properties',
                'PropertiesChanged',
                acPath,
                null,
                Gio.DBusSignalFlags.NONE,
                () => {
                    if (!this._destroyed)
                        this.refresh();
                }
            );
            this._subIds.push(id);
        }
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
        for (const id of this._subIds)
            Gio.DBus.system.signal_unsubscribe(id);
        this._subIds = [];
        this._dismissLowBatteryNotification();
        if (this._notificationSource) {
            const source = this._notificationSource;
            this._notificationSource = null;
            source.destroy();
        }
        this._listeners.clear();
    }
}

const BatteryCareHeaderButton = GObject.registerClass(
class BatteryCareHeaderButton extends QuickToggle {
    _init(controller, origPowerToggle) {
        super._init({
            accessible_role: Atk.Role.PUSH_BUTTON,
            hasMenu: true,
        });

        this.add_style_class_name('power-item');
        this._title.add_style_class_name('bc-pill-label');

        this._controller = controller;
        this._origPowerToggle = origPowerToggle;
        this._updatingUi = false;

        this._buildMenu();

        this.connect('clicked', () => this.menu.open());
        this.connect('popup-menu', () => this.menu.open());

        this._origPowerToggle.connectObject(
            'notify::visible', () => this._syncNativeIcon(),
            'notify::gicon', () => this._syncNativeIcon(),
            'notify::fallback-icon-name', () => this._syncNativeIcon(),
            this
        );
        Main.sessionMode.connectObject('updated', () => this._syncSessionMode(), this);

        this._onUpdate = data => this._sync(data);
        this._controller.addListener(this._onUpdate);

        this.connect('destroy', () => {
            this._controller.removeListener(this._onUpdate);
            this._origPowerToggle.disconnectObject(this);
            Main.sessionMode.disconnectObject(this);
        });

        this._syncNativeIcon();
        this._syncSessionMode();
    }

    _buildMenu() {
        this.menu.setHeader('security-high-symbolic', '电池养护与功耗', '');

        this._switchItem = new PopupMenu.PopupSwitchMenuItem('电池养护模式 (限充保护)', false);
        // Keep the telemetry card open when toggling conservation so the user can watch
        // power drop to bypass/0W in real time.
        this._switchItem.activate = () => this._switchItem.toggle();
        this._switchItem.connect('toggled', (_item, state) => {
            if (!this._updatingUi)
                this._controller.setConservation(state);
        });
        this.menu.addMenuItem(this._switchItem);

        this._topSeparator = new PopupMenu.PopupSeparatorMenuItem();
        this.menu.addMenuItem(this._topSeparator);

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
        refreshItem.activate = () => this._controller.refresh();
        this.menu.addMenuItem(refreshItem);

        this._powerSettingsApp = Shell.AppSystem.get_default().lookup_app('gnome-power-panel.desktop');
        this._powerSettingsItem = new PopupMenu.PopupMenuItem('电源设置…');
        this._powerSettingsItem.connect('activate', () => {
            if (!this._powerSettingsApp)
                return;
            Main.overview.hide();
            Main.panel.closeQuickSettings();
            this._powerSettingsApp.activate();
        });
        this.menu.addMenuItem(this._powerSettingsItem);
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
        return {item, value: valLabel};
    }

    _syncNativeIcon() {
        this.visible = this._origPowerToggle.visible;
        this.gicon = this._origPowerToggle.gicon ??
            new Gio.ThemedIcon({name: 'battery-good-symbolic'});

        if (this._origPowerToggle.fallback_icon_name)
            this._icon.fallback_icon_name = this._origPowerToggle.fallback_icon_name;
    }

    _syncSessionMode() {
        this._powerSettingsItem.visible =
            Boolean(this._powerSettingsApp) && Main.sessionMode.allowSettings;
    }

    _formatSupplyStatus(data) {
        if (!data.hasBattery)
            return '未检测到系统电池';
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
        const isLowBattery = data.hasBattery &&
            !data.acOnline &&
            data.status !== 'Charging' &&
            data.capacity !== null &&
            data.capacity <= LOW_BATTERY_WARN_PCT;

        if (isLowBattery) {
            this._icon.remove_style_class_name('bc-pill-icon-active');
            this._icon.add_style_class_name('bc-pill-low-battery');
            this._title.add_style_class_name('bc-pill-low-battery');
        } else {
            this._icon.remove_style_class_name('bc-pill-low-battery');
            this._title.remove_style_class_name('bc-pill-low-battery');
            if (data.conservation)
                this._icon.add_style_class_name('bc-pill-icon-active');
            else
                this._icon.remove_style_class_name('bc-pill-icon-active');
        }

        this.title = formatPillTitle(data);

        const headerIcon = data.conservation
            ? new Gio.ThemedIcon({name: 'security-high-symbolic'})
            : (this._origPowerToggle.gicon ?? new Gio.ThemedIcon({name: 'battery-good-symbolic'}));
        const headerSubtitle = data.thresholdSupported
            ? (data.conservation ? `养护已开启 · ${formatLimitLabel(data)}` : '养护已关闭 · 充至 100%')
            : '实时功耗监控';
        this.menu.setHeader(headerIcon, '电池养护与功耗', headerSubtitle);

        if (this.menu._headerIcon) {
            this.menu._headerIcon.remove_style_class_name('bc-header-icon-active');
            this.menu._headerIcon.remove_style_class_name('bc-header-icon-low');
            if (isLowBattery)
                this.menu._headerIcon.add_style_class_name('bc-header-icon-low');
            else if (data.conservation)
                this.menu._headerIcon.add_style_class_name('bc-header-icon-active');
        }

        const showSwitch = Boolean(data.thresholdSupported);
        this._switchItem.visible = showSwitch;
        this._topSeparator.visible = showSwitch;
        if (showSwitch) {
            this._switchItem.label.set_text(`电池养护模式 (${formatLimitLabel(data)})`);
            this._updatingUi = true;
            this._switchItem.setToggleState(Boolean(data.conservation));
            this._updatingUi = false;
        }

        this._rows.mode.value.set_text(this._formatSupplyStatus(data));

        if (data.powerW !== null) {
            if (data.powerW < 0.05 && data.acOnline) {
                this._rows.power.value.set_text('0.00 W (绕过电池)');
            } else {
                const sign = data.status === 'Charging' ? '+' : (data.status === 'Discharging' ? '-' : '');
                const currText = data.currentA !== null ? ` (${data.currentA.toFixed(2)} A)` : '';
                this._rows.power.value.set_text(`${sign}${data.powerW.toFixed(2)} W${currText}`);
            }
        } else {
            this._rows.power.value.set_text('--');
        }

        if (data.voltageV !== null) {
            if (data.cellCount !== null && data.cellCount >= 2) {
                const perCell = data.voltageV / data.cellCount;
                this._rows.voltage.value.set_text(
                    `${data.voltageV.toFixed(2)} V (单芯 ~${perCell.toFixed(2)} V · ${data.cellCount}S)`
                );
            } else {
                this._rows.voltage.value.set_text(`${data.voltageV.toFixed(2)} V`);
            }
        } else {
            this._rows.voltage.value.set_text('--');
        }

        this._rows.apu.item.visible = data.apuPptW !== null;
        if (data.apuPptW !== null)
            this._rows.apu.value.set_text(`${data.apuPptW.toFixed(1)} W (PPT)`);

        if (data.capacity !== null && data.energyNowWh !== null && data.energyFullWh !== null) {
            this._rows.capacity.value.set_text(
                `${data.capacity}% · ${data.energyNowWh.toFixed(2)} / ${data.energyFullWh.toFixed(2)} Wh`
            );
        } else if (data.capacity !== null) {
            this._rows.capacity.value.set_text(`${data.capacity}%`);
        } else {
            this._rows.capacity.value.set_text('--');
        }

        if (data.healthPct !== null && data.cycleCount !== null) {
            this._rows.health.value.set_text(`${data.healthPct.toFixed(1)}% · ${data.cycleCount} 次循环`);
        } else if (data.healthPct !== null) {
            this._rows.health.value.set_text(`${data.healthPct.toFixed(1)}%`);
        } else if (data.cycleCount !== null) {
            this._rows.health.value.set_text(`${data.cycleCount} 次循环`);
        } else {
            this._rows.health.value.set_text('--');
        }
    }
});

export default class BatteryConservationExtension extends Extension {
    enable() {
        this._controller = new ConservationController();
        this._headerPill = null;
        this._origPowerToggle = null;
        this._origPowerIndex = 0;
        this._systemItem = null;
        this._qsMenu = null;
        this._qsMenuOpenId = 0;
        this._pillMenuOpenId = 0;
        this._attachTimerId = 0;
        this._attachAttempts = 0;

        this._tryAttachHeaderPill();
        this._controller.refresh();
    }

    _tryAttachHeaderPill() {
        const qs = Main.panel.statusArea.quickSettings;
        const systemItem = qs?._system?._systemItem;
        const origPowerToggle = systemItem?.powerToggle;
        const box = systemItem?.child;

        if (!qs?.menu || !systemItem || !origPowerToggle || !box) {
            if (this._attachAttempts < ATTACH_MAX_RETRIES) {
                this._attachAttempts++;
                this._attachTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ATTACH_RETRY_MS, () => {
                    this._attachTimerId = 0;
                    this._tryAttachHeaderPill();
                    return GLib.SOURCE_REMOVE;
                });
            }
            return;
        }

        const origIndex = box.get_children().indexOf(origPowerToggle);
        if (origIndex < 0)
            return;

        this._qsMenu = qs.menu;
        this._systemItem = systemItem;
        this._origPowerToggle = origPowerToggle;
        this._origPowerIndex = origIndex;

        this._headerPill = new BatteryCareHeaderButton(this._controller, origPowerToggle);

        qs.menu._overlay.add_child(this._headerPill.menu.actor);
        this._pillMenuOpenId = this._headerPill.menu.connect('open-state-changed', (menu, isOpen) => {
            qs.menu._setDimmed(isOpen);
            qs.menu._activeMenu = isOpen ? menu : null;
            if (isOpen)
                this._controller.refresh();
        });

        this._qsMenuOpenId = qs.menu.connect('open-state-changed', (_menu, isOpen) => {
            this._controller.setFastPolling(isOpen);
            if (isOpen)
                this._controller.refresh();
        });

        // Keep origPowerToggle alive and visible=true (only detached from the header box)
        // so GNOME's top-bar battery indicator and SystemItem spacers remain completely intact.
        box.remove_child(origPowerToggle);
        box.insert_child_at_index(this._headerPill, origIndex);
        this._controller.refresh();
    }

    disable() {
        if (this._attachTimerId) {
            GLib.Source.remove(this._attachTimerId);
            this._attachTimerId = 0;
        }

        if (this._qsMenu && this._qsMenuOpenId) {
            this._qsMenu.disconnect(this._qsMenuOpenId);
            this._qsMenuOpenId = 0;
        }

        if (this._headerPill) {
            const pillMenu = this._headerPill.menu;
            if (pillMenu) {
                if (pillMenu.isOpen)
                    pillMenu.close(PopupAnimation.NONE);
                if (this._qsMenu && this._qsMenu._activeMenu === pillMenu) {
                    this._qsMenu._activeMenu = null;
                    this._qsMenu._setDimmed(false);
                }
                if (this._pillMenuOpenId) {
                    pillMenu.disconnect(this._pillMenuOpenId);
                    this._pillMenuOpenId = 0;
                }
                if (pillMenu.actor.get_parent())
                    pillMenu.actor.get_parent().remove_child(pillMenu.actor);
            }

            const box = this._systemItem?.child;
            if (box) {
                if (this._headerPill.get_parent() === box)
                    box.remove_child(this._headerPill);
                if (this._origPowerToggle && !this._origPowerToggle.get_parent())
                    box.insert_child_at_index(this._origPowerToggle, this._origPowerIndex);
            }

            this._headerPill.destroy();
            this._headerPill = null;
        }

        this._origPowerToggle = null;
        this._systemItem = null;
        this._qsMenu = null;

        if (this._controller) {
            this._controller.destroy();
            this._controller = null;
        }
    }
}
