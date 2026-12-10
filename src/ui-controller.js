/**
 * UI & DOM Event Controller
 * Encapsulates all DOM queries, HUD/Bottom-bar updates, modals, sliders, and file controls.
 */

import { clamp, $, on } from './utils.js';

const CAM_SLIDER_FORMATTERS = {
    smooth: (v) => v === 0 ? 'OFF' : (v === 5 ? '5 (標準)' : `${v}`),
    fwdMult: (v) => `${v.toFixed(1)}x`,
    bwdMult: (v) => `${v.toFixed(1)}x`,
    pitch: (v) => `${Math.round(v)}°`,
    orbit: (v) => v === 0 ? '0°' : `${v > 0 ? '+' : ''}${Math.round(v)}°`,
    zoom: (v) => v.toFixed(1)
};

export class UIController {
    constructor(callbacks = {}) {
        this.cb = callbacks;
        this.currentZoom = 16.5;
        this.bleDeviceType = 'trainer';
        this.wheelCircMm = 2105;
        this.cadenceCircMm = 5260;

        // HUD数値表示ノードマップ (hud-<metric>-val に統一)
        this.hud = {
            speed: $('hud-speed-val'),
            dist: $('hud-dist-val'),
            cadence: $('hud-cadence-val'),
            power: $('hud-power-val'),
            alt: $('hud-alt-val'),
            slope: $('hud-slope-val'),
            load: $('hud-load-val'),
            zoom: $('hud-zoom-val')
        };

        // カメラスライダー＆数値表示の定義マップ
        this.camControls = {
            smooth: { slider: $('cam-smooth-slider'), val: $('cam-smooth-val') },
            fwdMult: { slider: $('cam-fwd-mult-slider'), val: $('cam-fwd-mult-val') },
            bwdMult: { slider: $('cam-bwd-mult-slider'), val: $('cam-bwd-mult-val') },
            orbit: { slider: $('cam-orbit-slider'), val: $('cam-orbit-val') },
            pitch: { slider: $('cam-pitch-slider'), val: $('cam-pitch-val') },
            zoom: { slider: $('cam-zoom-slider'), val: $('cam-zoom-val') }
        };

        this.el = {
            btnPlay: $('btn-play'),
            btnReset: $('btn-reset-progress'),
            canvasSpeedVal: $('canvas-speed-val'),
            autorunSpeedBox: $('autorun-speed-box'),
            totalDistTag: $('bottom-total-dist-tag'),
            hudRowLoad: $('hud-row-load'),
            btnManualMode: $('btn-manual-mode'),
            hudRowZoom: $('hud-row-zoom'),
            courseName: $('course-name-display'),
            btnFullscreen: $('btn-fullscreen'),
            camFreeBtn: $('cam-free'),
            camAdjustBox: $('camera-adjust-box'),
            compassBtn: $('compass-btn'),
            compassDial: $('compass-dial'),
            structureSummaryText: $('structure-summary-text'),
            loadModeTabs: $('load-mode-tabs'),
            bleModeTabs: $('ble-mode-tabs'),
            panelTrainerLoad: $('panel-trainer-load'),
            panelSpeedCirc: $('panel-speed-circumference'),
            wheelCircRow: $('wheel-circ-row'),
            wheelCircSlider: $('wheel-circ-slider'),
            wheelCircInput: $('wheel-circ-input'),
            panelCadenceCirc: $('panel-cadence-circumference'),
            cadenceCircRow: $('cadence-circ-row'),
            cadenceCircSlider: $('cadence-circ-slider'),
            cadenceCircInput: $('cadence-circ-input'),
            btnBleConnect: $('btn-ble-connect'),
            btnBleDisconnect: $('btn-ble-disconnect'),
            bleStatusText: $('ble-status-text'),
            testSlopeSlider: $('test-slope-slider'),
            testSlopeVal: $('test-slope-val'),
            btnLfoToggle: $('btn-lfo-toggle'),
            googleApiKeyInput: $('google-api-key-input'),
            btnApplyGoogleKey: $('btn-apply-google-key'),
            googleKeyStatus: $('google-key-status'),
            apiKeyBanner: $('api-key-required-banner'),
            finishToast: $('finish-toast')
        };

        this.bindEvents();
    }

    /**
     * HUDの数値を宣言的に一括更新する共通ヘルパー（前回値と同一ならDOM書き換えをスキップ）
     */
    setHud(values) {
        for (const [key, val] of Object.entries(values)) {
            if (val != null && this.hud[key]) {
                const str = String(val);
                if (this.hud[key].textContent !== str) {
                    this.hud[key].textContent = str;
                }
            }
        }
    }

    /**
     * 要素の上下ドラッグ（Pointer Events）＆ホイールによる汎用数値スクラバー
     * DOMからの文字列逆読みを廃し、min/max/step/pxPerStepで疎結合に制御
     */
    bindScrubber(element, { min, max, step, pxPerStep, isEnabled = () => true, getValue, onInput }) {
        if (!element) return;
        let isDragging = false, startY = 0, startVal = 0;

        const clampRound = (val) => {
            const stepped = Math.round(val / step) * step;
            return clamp(Number(stepped.toFixed(2)), min, max);
        };

        on(element, 'pointerdown', (e) => {
            if (!isEnabled() || e.target.closest('button')) return;
            isDragging = true;
            startY = e.clientY;
            startVal = getValue();
            element.setPointerCapture?.(e.pointerId);
            document.body.style.userSelect = 'none';
        });

        on(element, 'pointermove', (e) => {
            if (!isDragging || !isEnabled()) return;
            const deltaSteps = (startY - e.clientY) / pxPerStep;
            onInput(clampRound(startVal + deltaSteps * step));
        });

        const endDrag = () => {
            if (isDragging) {
                isDragging = false;
                document.body.style.userSelect = '';
            }
        };
        on(element, 'pointerup', endDrag);
        on(element, 'pointercancel', endDrag);

        on(element, 'wheel', (e) => {
            if (!isEnabled()) return;
            e.preventDefault();
            const dir = e.deltaY < 0 ? 1 : -1;
            onInput(clampRound(getValue() + dir * step));
        }, { passive: false });
    }

    /**
     * フローティングダイアログの開閉バインド（他場所を触ると自動で消える）
     */
    bindDialogs(pairs) {
        const items = pairs
            .map(([btnId, dlgId]) => ({ btn: $(btnId), dlg: $(dlgId) }))
            .filter((x) => x.btn && x.dlg);

        const closeAll = (exceptDlg = null) => {
            for (const { btn, dlg } of items) {
                if (dlg === exceptDlg) continue;
                dlg.style.display = 'none';
                btn.classList.remove('active');
            }
        };

        for (const { btn, dlg } of items) {
            on(btn, 'click', (e) => {
                e.stopPropagation();
                const show = dlg.style.display === 'none' || !dlg.style.display;
                closeAll(dlg);
                dlg.style.display = show ? 'flex' : 'none';
                btn.classList.toggle('active', show);
            });
        }

        // ダイアログ以外の場所を触ると消える
        on(document, 'pointerdown', (e) => {
            const insideAny = items.some(({ btn, dlg }) => dlg.contains(e.target) || btn.contains(e.target));
            if (!insideAny) closeAll();
        });
    }

    bindEvents() {
        const { cb, el } = this;

        // Play / Pause & Load Mode & LFO
        on(el.btnPlay, 'click', () => cb.onTogglePlay?.());
        on(el.btnReset, 'click', () => cb.onResetProgress?.());
        on(el.finishToast, 'click', () => cb.onResetProgress?.());
        on(el.btnManualMode, 'click', () => cb.onToggleManualMode?.());
        on(el.testSlopeSlider, 'input', (e) => cb.onManualSlopeInput?.(parseFloat(e.target.value), true));
        on(el.btnLfoToggle, 'click', () => cb.onToggleLfo?.());
        on('lfo-period-select', 'change', (e) => cb.onLfoPeriodChange?.(parseFloat(e.target.value) || 60));

        // 1. 下部Canvas AutoRun横の再生速度スクラバー (AUTORUN時のみ有効)
        this.bindScrubber(el.autorunSpeedBox, {
            min: 1, max: 200, step: 1, pxPerStep: 4,
            isEnabled: () => !!cb.isPlaying?.(),
            getValue: () => cb.getSpeed?.() ?? 25,
            onInput: (v) => cb.onSpeedChange?.(v)
        });

        // 2. 上部HUD Load (負荷) スクラバー (常時有効・操作時にManualへ自動切替)
        this.bindScrubber(el.hudRowLoad, {
            min: 0, max: 7, step: 0.1, pxPerStep: 3,
            getValue: () => cb.getManualSlope?.() ?? 0.0,
            onInput: (v) => cb.onManualSlopeInput?.(v, true)
        });

        // 3. 上部HUD Zoom スクラバー
        this.bindScrubber(el.hudRowZoom, {
            min: 13.0, max: 18.0, step: 0.1, pxPerStep: 4,
            getValue: () => this.currentZoom,
            onInput: (v) => {
                this.syncCameraParams({ zoom: v });
                cb.onCameraParamChange?.({ zoom: v });
            }
        });

        // 4. フローティングダイアログ (コース / カメラ / トレーナー設定) & カメラ操作
        this.bindDialogs([
            ['course-name-display', 'modal-course'],
            ['btn-modal-settings', 'modal-settings'],
            ['btn-toggle-cam-dialog', 'camera-dialog']
        ]);
        on(el.camFreeBtn, 'click', () => cb.onToggleCameraFree?.());
        on(el.compassBtn, 'click', () => cb.onResetNorth?.());

        // 注視点 SHOW ボタン
        [
            ['btn-toggle-fwd-marker', 'fwd'],
            ['btn-toggle-bwd-marker', 'bwd']
        ].forEach(([id, key]) => {
            const btn = $(id);
            if (!btn) return;
            let visible = btn.classList.contains('active');
            on(btn, 'click', () => {
                visible = !visible;
                btn.classList.toggle('active', visible);
                cb.onToggleMarker?.(key, visible);
            });
        });

        // Google Earth 3D Map API キー適用 (セッティングダイアログ)
        const submitGoogleKey = () => {
            const key = (el.googleApiKeyInput?.value || '').trim();
            cb.onGoogleApiKeyApply?.(key);
        };
        on(el.btnApplyGoogleKey, 'click', submitGoogleKey);
        on(el.googleApiKeyInput, 'keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                submitGoogleKey();
            }
        });

        // カメラ調整スライダー一括バインド (camControls と CAM_SLIDER_FORMATTERS を共有)
        for (const [key, ctrl] of Object.entries(this.camControls)) {
            on(ctrl.slider, 'input', (e) => {
                const v = parseFloat(e.target.value);
                this.syncCameraParams({ [key]: v });
                if (key === 'fwdMult' || key === 'bwdMult') {
                    cb.onVectorMultiplierChange?.({ [key]: v });
                } else {
                    cb.onCameraParamChange?.({ [key]: v });
                }
            });
        }

        // 5. フルスクリーン
        if (el.btnFullscreen) {
            on(el.btnFullscreen, 'click', () => {
                if (!document.fullscreenElement) document.documentElement.requestFullscreen().catch(() => {});
                else document.exitFullscreen().catch(() => {});
            });
            on(document, 'fullscreenchange', () => {
                const isFs = !!document.fullscreenElement;
                el.btnFullscreen.textContent = isFs ? '⤓' : '⛶';
                el.btnFullscreen.title = isFs ? '全画面解除 (Esc)' : '全画面表示 (F11)';
                cb.onFullscreenChange?.();
            });
        }

        // 6. BLE & GPX / DEM
        if (el.bleModeTabs) {
            el.bleModeTabs.querySelectorAll('.ble-mode-tab').forEach((tab) => {
                on(tab, 'click', () => {
                    const mode = tab.dataset.mode;
                    if (!mode) return;
                    this.updateBleModeUI(mode);
                    cb.onBleModeChange?.(mode);
                });
            });
        }

        const applyWheelCirc = (val) => {
            if (isNaN(val)) return;
            const mm = Math.round(clamp(val, 1000, 3000));
            this.wheelCircMm = mm;
            if (el.wheelCircSlider) el.wheelCircSlider.value = clamp(mm, 1900, 2300);
            if (el.wheelCircInput && document.activeElement !== el.wheelCircInput) el.wheelCircInput.value = mm;
            cb.onWheelCircChange?.(mm);
        };
        on(el.wheelCircSlider, 'input', (e) => applyWheelCirc(parseFloat(e.target.value)));
        on(el.wheelCircInput, 'input', (e) => {
            const v = parseFloat(e.target.value);
            if (!isNaN(v) && v >= 1000 && v <= 3000) applyWheelCirc(v);
        });
        on(el.wheelCircInput, 'change', (e) => {
            applyWheelCirc(parseFloat(e.target.value));
            if (el.wheelCircInput) el.wheelCircInput.value = this.wheelCircMm;
        });
        this.bindScrubber(el.wheelCircRow, {
            min: 1900, max: 2300, step: 1, pxPerStep: 3,
            getValue: () => this.wheelCircMm,
            onInput: (v) => applyWheelCirc(v)
        });

        const applyCadenceCirc = (val) => {
            if (isNaN(val)) return;
            const mm = Math.round(clamp(val, 1000, 15000));
            this.cadenceCircMm = mm;
            if (el.cadenceCircSlider) el.cadenceCircSlider.value = clamp(mm, 1500, 10000);
            if (el.cadenceCircInput && document.activeElement !== el.cadenceCircInput) el.cadenceCircInput.value = mm;
            cb.onCadenceCircChange?.(mm);
        };
        on(el.cadenceCircSlider, 'input', (e) => applyCadenceCirc(parseFloat(e.target.value)));
        on(el.cadenceCircInput, 'input', (e) => {
            const v = parseFloat(e.target.value);
            if (!isNaN(v) && v >= 1000 && v <= 15000) applyCadenceCirc(v);
        });
        on(el.cadenceCircInput, 'change', (e) => {
            applyCadenceCirc(parseFloat(e.target.value));
            if (el.cadenceCircInput) el.cadenceCircInput.value = this.cadenceCircMm;
        });
        this.bindScrubber(el.cadenceCircRow, {
            min: 1500, max: 10000, step: 10, pxPerStep: 3,
            getValue: () => this.cadenceCircMm,
            onInput: (v) => applyCadenceCirc(v)
        });

        on(el.btnBleConnect, 'click', () => cb.onBleConnect?.(this.bleDeviceType));
        on(el.btnBleDisconnect, 'click', (e) => { e.stopPropagation(); cb.onBleDisconnect?.(); });
        on('preset-select', 'change', (e) => cb.onSelectPreset?.(e.target.value));

        if (el.loadModeTabs) {
            el.loadModeTabs.querySelectorAll('[data-load-mode]').forEach((tab) => {
                on(tab, 'click', () => {
                    const mode = tab.dataset.loadMode;
                    if (mode) cb.onLoadModeChange?.(mode);
                });
            });
        }

        [
            ['btn-browse', 'gpx-file-input'],
            ['btn-browse-kml', 'kml-file-input']
        ].forEach(([btnId, inputId]) => {
            const input = $(inputId);
            on(btnId, 'click', (e) => { e.stopPropagation(); input?.click(); });
            on(input, 'change', (e) => {
                const file = e.target.files?.[0];
                if (file) cb.onLoadGpxFile?.(file);
                e.target.value = '';
            });
        });
    }

    // --- UI Rendering / State Update Methods ---

    updateCourseMeta(course, currentProgress) {
        const { el } = this;
        const totalKm = (course.totalDistance / 1000).toFixed(2);
        if (el.totalDistTag) {
            const [intPart, decPart] = totalKm.split('.');
            el.totalDistTag.textContent = `Total ${intPart.padStart(3, '0')}.${decPart}Km`;
        }
        this.setHud({ dist: ((currentProgress * course.totalDistance) / 1000).toFixed(2) });

        const summary = course.getStructureSummary?.() || { bridgeCount: 0, tunnelCount: 0, osmStatus: 'pending' };

        if (el.courseName) {
            const structTag = (summary.bridgeCount || summary.tunnelCount)
                ? ` [B:${summary.bridgeCount} T:${summary.tunnelCount}]`
                : '';
            const modeTag = course.slopeSource === 'gpx' ? ' [GPX負荷]' : '';
            const title = `${course.name}${modeTag}${structTag}`;
            el.courseName.textContent = title;
            el.courseName.title = `${title} (${totalKm} km) - クリックでコース選定`;
        }
        if (el.structureSummaryText) {
            el.structureSummaryText.textContent = `🌉 Bridge: ${summary.bridgeCount} / 🚇 Tunnel: ${summary.tunnelCount}`;
        }
    }

    updatePlayState(isPlaying) {
        const { btnPlay, autorunSpeedBox } = this.el;
        if (btnPlay) {
            btnPlay.textContent = isPlaying ? '⏸' : '▶';
            btnPlay.title = isPlaying ? '一時停止 (Pause)' : '自動走行 (AutoRun)';
            btnPlay.classList.toggle('running', isPlaying);
        }
        autorunSpeedBox?.classList.toggle('active', isPlaying);
    }

    setFinishVisible(visible) {
        if (this.el.finishToast) {
            this.el.finishToast.style.display = visible ? 'flex' : 'none';
        }
    }

    updateLoadModeUI(mode) {
        this.el.loadModeTabs?.querySelectorAll('[data-load-mode]').forEach((tab) => {
            tab.classList.toggle('active', tab.dataset.loadMode === mode);
        });
        const btn = this.el.btnManualMode;
        if (btn) {
            const labels = { manual: 'Manual', tile: '3D補正', gpx: '元GPX', lfo: 'SWEEP' };
            btn.textContent = labels[mode] || 'Manual';
            btn.classList.toggle('active', mode === 'manual');
        }
    }

    updateLfoState(isRunning) {
        const { btnLfoToggle } = this.el;
        if (!btnLfoToggle) return;
        btnLfoToggle.textContent = 'AUTOSWEEP';
        btnLfoToggle.classList.toggle('running', isRunning);
    }

    updateTrainerSlopeDisplay(clampedSlope) {
        const { testSlopeSlider, testSlopeVal } = this.el;
        const formatted = clampedSlope.toFixed(2);
        this.setHud({ load: formatted });
        if (testSlopeSlider) testSlopeSlider.value = clampedSlope;
        if (testSlopeVal) testSlopeVal.textContent = `${clampedSlope > 0 ? '+' : ''}${formatted} %`;
    }

    setSpeedDisplay(speedKmh) {
        const spdStr = Number(speedKmh).toFixed(2);
        this.setHud({ speed: spdStr });
        if (this.el.canvasSpeedVal) this.el.canvasSpeedVal.textContent = spdStr;
    }

    updateMetrics(state, speedKmh) {
        this.setHud({
            alt: state.alt.toFixed(2),
            slope: `${state.slope >= 0 ? '+' : ''}${state.slope.toFixed(2)}`,
            dist: (state.distance / 1000).toFixed(2)
        });
        if (this.hud.slope) {
            this.hud.slope.style.color = state.slope > 7 ? 'var(--climb)' : state.slope < 0 ? 'var(--descent)' : '#f1f5f9';
        }
        this.setSpeedDisplay(speedKmh);
    }

    updateBleMetrics({ power, cadence, speed }) {
        this.setHud({
            power: power != null ? Number(power).toFixed(2) : null,
            cadence: cadence != null ? Number(cadence).toFixed(2) : null
        });
        if (speed != null) this.setSpeedDisplay(speed);
    }

    updateBleModeUI(mode) {
        this.bleDeviceType = mode;
        const { bleModeTabs, panelTrainerLoad, panelSpeedCirc, panelCadenceCirc } = this.el;
        bleModeTabs?.querySelectorAll('.ble-mode-tab').forEach((tab) => {
            tab.classList.toggle('active', tab.dataset.mode === mode);
        });
        if (panelTrainerLoad) panelTrainerLoad.style.display = mode === 'trainer' ? 'flex' : 'none';
        if (panelSpeedCirc) panelSpeedCirc.style.display = mode === 'speed' ? 'flex' : 'none';
        if (panelCadenceCirc) panelCadenceCirc.style.display = mode === 'cadence' ? 'flex' : 'none';
    }

    updateBleConnectionState(state, deviceName = '') {
        const { btnBleConnect, bleStatusText, btnBleDisconnect } = this.el;
        if (!btnBleConnect || !bleStatusText) return;
        const isConnected = state === 'connected';
        btnBleConnect.classList.toggle('connected', isConnected);
        if (btnBleDisconnect) btnBleDisconnect.style.display = isConnected ? 'flex' : 'none';

        if (state === 'connecting') {
            bleStatusText.textContent = 'ペアリング中...';
        } else if (isConnected) {
            bleStatusText.textContent = `🟢 ${deviceName}`;
        } else {
            bleStatusText.textContent = '接続';
            this.setHud({ power: '--.--', cadence: '--.--' });
        }
    }

    updateCameraModeUI(isFree) {
        const { camFreeBtn, camAdjustBox } = this.el;
        camFreeBtn?.classList.toggle('active', isFree);
        if (camAdjustBox) {
            camAdjustBox.classList.toggle('disabled', isFree);
            camAdjustBox.querySelectorAll('input').forEach((input) => { input.disabled = isFree; });
        }
    }

    /**
     * カメラパラメータ表示・スライダー・HUD・コンパスの同期を一元化
     */
    syncCameraParams(params = {}) {
        for (const [key, val] of Object.entries(params)) {
            if (typeof val !== 'number' || isNaN(val)) continue;
            if (key === 'bearing') {
                if (this.el.compassDial) this.el.compassDial.style.transform = `rotate(${-val}deg)`;
                continue;
            }
            if (key === 'zoom') {
                this.currentZoom = val;
                this.setHud({ zoom: CAM_SLIDER_FORMATTERS.zoom(val) });
            }
            const ctrl = this.camControls[key];
            const fmt = CAM_SLIDER_FORMATTERS[key];
            if (ctrl?.slider && Math.abs(parseFloat(ctrl.slider.value) - val) > 0.04) {
                ctrl.slider.value = val;
            }
            if (ctrl?.val && fmt) {
                ctrl.val.textContent = fmt(val);
            }
        }
    }

    setGoogleApiKeyValue(key) {
        if (this.el.googleApiKeyInput) {
            this.el.googleApiKeyInput.value = key || '';
        }
    }

    updateGoogleApiStatus(status, message) {
        const { googleKeyStatus, apiKeyBanner } = this.el;
        if (googleKeyStatus) {
            googleKeyStatus.textContent = message || '';
            googleKeyStatus.className = 'api-key-status';
            if (status === 'ok' || status === 'loading' || status === 'error') {
                googleKeyStatus.classList.add(status);
            }
        }
        if (apiKeyBanner) {
            apiKeyBanner.style.display = (status === 'ok' || status === 'loading') ? 'none' : 'block';
        }
    }
}
