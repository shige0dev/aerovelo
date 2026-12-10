import { GeoCourseManager, DEFAULT_LAKE_ROUTE } from './course.js?v=3.3.21';
import { clamp } from './utils.js?v=3.3.21';
import { GPXParser } from './gpx-parser.js?v=3.3.21';
import { BleTrainerManager } from './ble.js?v=3.3.21';
import { ElevationChart } from './elevation-chart.js?v=3.3.21';
import { MapViewController } from './map-view.js?v=3.3.21';
import { UIController } from './ui-controller.js?v=3.3.21';

const STORAGE_KEY_USER_API = 'aerovelo_google_3d_key';

class App {
    constructor() {
        this.course = new GeoCourseManager(DEFAULT_LAKE_ROUTE, '読み込み中...');
        this.courseFetchCtrl = null;
        this.currentProgress = 0.0;
        this.isPlaying = false;
        this.speedKmh = 25;
        this.lastFrameTime = 0;
        this.fpsFrames = 0;
        this.fpsLastCheck = 0;
        this.fpsEl = document.getElementById('fps-badge');

        // 負荷制御ステート ('manual': 手動固定 [基本], 'tile': 3D補正勾配, 'gpx': 元GPX勾配, 'lfo': 連続スキャン)
        this.loadMode = 'manual';
        this.lastAutoLoadMode = 'tile';
        this.manualSlope = 0.0;
        this.lastSentSlope = null;
        this.lfoPeriodSeconds = 60;
        this.lfoStartTime = 0;
        this.camFwdMult = 2.0;
        this.camBwdMult = 1.0;

        // Bluetooth Smart Trainer & Sensors (3チャンネル独立)
        this.bleChannels = {
            trainer: new BleTrainerManager('trainer'),
            speed: new BleTrainerManager('speed'),
            cadence: new BleTrainerManager('cadence')
        };
        this.hasBleDistance = false;
        this.baseProgressAtBleStart = 0;
        this.bleTargetProgress = null;
        this.bleLastSyncTime = 0;
        this.bleLastProgressTime = 0;

        // 1. UI Controller
        this.ui = new UIController({
            onTogglePlay: () => this.setPlayState(!this.isPlaying),
            onResetProgress: () => this.resetProgress(),
            onToggleManualMode: () => this.setLoadMode(this.loadMode === 'manual' ? this.lastAutoLoadMode : 'manual'),
            onManualSlopeInput: (val, forceManual) => this.setManualSlope(val, forceManual),
            onToggleLfo: () => this.setLoadMode(this.loadMode === 'lfo' ? 'manual' : 'lfo'),
            onLfoPeriodChange: (sec) => { this.lfoPeriodSeconds = sec; },
            getManualSlope: () => this.manualSlope,
            isPlaying: () => this.isPlaying,
            getSpeed: () => this.speedKmh,
            onSpeedChange: (spd) => {
                this.speedKmh = spd;
                this.ui.updateMetrics(this.currentState(), this.speedKmh);
            },
            onToggleCameraFree: () => this.toggleCameraFree(),
            onVectorMultiplierChange: ({ fwdMult, bwdMult }) => {
                if (fwdMult !== undefined) this.camFwdMult = fwdMult;
                if (bwdMult !== undefined) this.camBwdMult = bwdMult;
                this.updateState(this.currentProgress, true);
            },
            onToggleMarker: (type, isVisible) => this.mapView.setMarkerVisibility({ [type]: isVisible }),
            onSelectUserApiKey: () => this.promptAndApplyUserApiKey(),
            onResetNorth: () => {
                this.mapView.setCameraParams({ orbit: 0 }, this.currentState());
                this.ui.syncCameraParams({ orbit: 0 });
            },
            onCameraParamChange: (params) => this.mapView.setCameraParams(params, this.currentState()),
            onFullscreenChange: () => setTimeout(() => this.handleResize(), 100),
            onWheelCircChange: (mm) => {
                this.bleChannels.speed.setWheelCircumference(mm);
                this.bleChannels.trainer.setWheelCircumference(mm);
            },
            onBleConnect: (mode) => this.connectBle(mode),
            onBleDisconnect: (mode) => this.bleChannels[mode]?.disconnect(),
            onSelectPreset: (url) => this.loadDefaultGPX(url),
            onLoadGpxFile: (file) => this.loadGPXFile(file),
            onLoadModeChange: (mode) => this.setLoadMode(mode)
        });

        // 2. 標高プロファイル Canvas & 3D マップ
        this.chart = new ElevationChart('elevation-canvas', (p) => this.setManualProgress(p));
        this.chart.setCourse(this.course);

        const startState = this.currentState();
        this.mapView = new MapViewController('map', startState, {
            onCameraChange: (params) => this.ui.syncCameraParams(params),
            onApiStatusChange: (status, msg) => this.ui.updateGoogleApiStatus(status, msg),
            onElevationUpdated: (course) => {
                if (this.course !== course) return;
                this.ui.updateCourseMeta(course, this.currentProgress);
                this.chart.setCourse(course);
                this.updateState(this.currentProgress);
            }
        });

        // 3. イベント配線 & メインループ開始
        this.setupBleEvents();
        window.addEventListener('resize', () => this.handleResize());

        this.ui.updateCourseMeta(this.course, this.currentProgress);
        this.updateState(0.0);

        // Cesium の scene.preRender に完全同期（別々の rAF による 1 フレームズレ・飛び飛びを解消）
        const hooked = this.mapView.onFrame((ts) => this.stepFrame(ts));
        if (!hooked) {
            const fallbackLoop = (ts) => {
                this.stepFrame(ts);
                requestAnimationFrame(fallbackLoop);
            };
            requestAnimationFrame(fallbackLoop);
        }

        // デフォルトコース（御堂筋）を先に取得してカメラ位置を確定させてから Google 3D Tiles を開始
        // （仮コース座標の無駄なタイル読み込みを防止）
        localStorage.removeItem('aerovelo_google_3d_mode');
        const savedUserKey = (localStorage.getItem(STORAGE_KEY_USER_API) || '').trim();

        this.loadDefaultGPX('gpx/midousuji_4.20km_D45.gpx').finally(() => {
            if (savedUserKey) {
                this.ui.updateGoogleApiModeUI(true);
                this.mapView.setGoogleApiKey(savedUserKey);
            } else {
                this.ui.updateGoogleApiModeUI(false);
                this.ui.updateGoogleApiStatus('idle', 'API キー未設定');
            }
        });
    }

    currentState() {
        return this.course.getStateAtProgress(this.currentProgress, this.speedKmh, this.camFwdMult, this.camBwdMult);
    }

    handleResize() {
        this.mapView.resize(this.currentState());
        this.chart.resize();
        this.chart.draw();
    }

    promptAndApplyUserApiKey() {
        const currentUserKey = (localStorage.getItem(STORAGE_KEY_USER_API) || '').trim();
        const input = window.prompt(
            'Google Maps Platform (Map Tiles API) の API キーを入力してください。\n（空欄で OK を押すとキーを解除します）',
            currentUserKey
        );
        if (input === null) return;
        const key = input.trim();
        if (key) {
            localStorage.setItem(STORAGE_KEY_USER_API, key);
            this.ui.updateGoogleApiModeUI(true);
            this.mapView.setGoogleApiKey(key);
        } else {
            localStorage.removeItem(STORAGE_KEY_USER_API);
            this.ui.updateGoogleApiModeUI(false);
            this.mapView.setGoogleApiKey('');
        }
    }

    setLoadMode(mode) {
        this.loadMode = mode;
        if (mode === 'lfo') this.lfoStartTime = performance.now();
        if (mode === 'tile' || mode === 'gpx') {
            this.lastAutoLoadMode = mode;
            this.course.setSlopeSource(mode);
        }
        this.ui.updateLfoState(mode === 'lfo');
        this.ui.updateLoadModeUI(mode);
        this.ui.updateCourseMeta(this.course, this.currentProgress);
        const state = this.currentState();
        this.ui.updateMetrics(state, this.speedKmh);
        this.ui.setFinishVisible(this.currentProgress >= 1.0);
        const isAutoLoad = mode === 'tile' || mode === 'gpx';
        this.sendSlopeToTrainer(isAutoLoad ? state.slope : this.manualSlope);
    }

    parseAndApplyGPX(fileText, fallbackName) {
        const { courseName, waypoints } = GPXParser.parseAuto(fileText, fallbackName);
        const finalName = courseName !== 'カスタムコース' ? courseName : fallbackName.replace(/\.(gpx|kml)$/i, '');
        const activeCourse = new GeoCourseManager(waypoints, finalName, this.loadMode === 'gpx' ? 'gpx' : 'tile');
        this.course = activeCourse;
        this.setPlayState(false);
        this.currentProgress = 0.0;
        this.resetBleDistances();
        this.baseProgressAtBleStart = 0.0;
        this.bleTargetProgress = 0.0;
        this.bleLastSyncTime = performance.now();

        this.ui.updateCourseMeta(this.course, 0.0);
        this.chart.setCourse(this.course);
        this.mapView.setCourse(this.course, this.currentState());
        this.updateState(0.0);

        // OSM 橋・トンネル認識を実行し、完了後に未同期時のみ Tile API 同期、同期済みなら即再描画のみ
        activeCourse.loadOsmStructures().catch((err) => {
            console.warn('OSM structure lookup skipped:', err);
        }).then(() => {
            if (this.course !== activeCourse) return;
            this.ui.updateCourseMeta(this.course, this.currentProgress);
            this.chart.setCourse(this.course);
            if (activeCourse.isTileSynced && !activeCourse.motorwayCrossings?.length) {
                this.mapView.refreshCourseDisplay();
            } else {
                this.mapView.syncCourseElevations();
            }
            this.updateState(this.currentProgress);
        });
    }

    async loadDefaultGPX(url) {
        this.courseFetchCtrl?.abort();
        const ctrl = new AbortController();
        this.courseFetchCtrl = ctrl;
        try {
            const res = await fetch(url, { signal: ctrl.signal });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            this.parseAndApplyGPX(await res.text(), url.split('/').pop());
        } catch (err) {
            if (err.name === 'AbortError') return;
            console.warn(`デフォルトGPX取得エラー (${url}):`, err);
        } finally {
            if (this.courseFetchCtrl === ctrl) this.courseFetchCtrl = null;
        }
    }

    loadGPXFile(file) {
        this.courseFetchCtrl?.abort();
        const reader = new FileReader();
        reader.onload = (e) => {
            try {
                this.parseAndApplyGPX(e.target.result, file.name);
            } catch (err) {
                console.error(err);
                alert(`コース読み込みエラー: ${err.message}`);
            }
        };
        reader.readAsText(file);
    }

    // --- State & Load Control ---

    setPlayState(playing) {
        this.isPlaying = playing;
        this.ui.updatePlayState(playing);
    }

    toggleCameraFree() {
        const nextMode = this.mapView.cameraMode === 'free' ? 'track' : 'free';
        this.ui.updateCameraModeUI(nextMode === 'free');
        this.mapView.setCameraMode(nextMode, this.currentState());
    }

    setManualSlope(slope, switchToManual = true) {
        this.manualSlope = clamp(slope, 0.0, 7.0);
        if (switchToManual && this.loadMode !== 'manual') {
            this.setLoadMode('manual');
        } else {
            this.sendSlopeToTrainer(this.manualSlope);
        }
    }

    sendSlopeToTrainer(targetSlope) {
        const clampedSlope = clamp(targetSlope, 0.0, 7.0);
        if (this.lastSentSlope === clampedSlope) return;
        this.lastSentSlope = clampedSlope;
        this.ui.updateTrainerSlopeDisplay(clampedSlope);
        if (this.bleChannels.trainer.isConnected) this.bleChannels.trainer.sendSlope(clampedSlope);
    }

    // --- BLE Smart Trainer & Sensor Integration ---

    getActiveSpeedChannel() {
        if (this.bleChannels.speed.isConnected) return 'speed';
        if (this.bleChannels.trainer.isConnected) return 'trainer';
        return null;
    }

    resetBleDistances() {
        Object.values(this.bleChannels).forEach((ch) => {
            if (ch.isConnected) ch.resetDistance();
        });
    }

    async connectBle(mode = 'trainer') {
        const ch = this.bleChannels[mode];
        if (!ch || ch.isConnected) return;
        try {
            this.ui.updateBleConnectionState(mode, 'connecting');
            const res = await ch.connect(mode);
            this.ui.updateBleConnectionState(mode, 'connected', res.deviceName);
        } catch (err) {
            console.warn(`BLE (${mode}) connect cancelled or failed:`, err);
            this.ui.updateBleConnectionState(mode, 'disconnected');
            if (err.name !== 'NotFoundError') alert(`Bluetooth接続エラー: ${err.message}`);
        }
    }

    setupBleEvents() {
        const resetSpeedSyncOrigin = () => {
            this.resetBleDistances();
            this.baseProgressAtBleStart = this.currentProgress;
            this.bleTargetProgress = this.currentProgress;
            this.bleLastSyncTime = performance.now();
            this.bleLastProgressTime = this.bleLastSyncTime;
            this.hasBleDistance = false;
        };

        for (const [mode, ch] of Object.entries(this.bleChannels)) {
            ch.on('connected', () => {
                if (mode === 'speed' || (mode === 'trainer' && !this.bleChannels.speed.isConnected)) {
                    resetSpeedSyncOrigin();
                }
            });

            ch.on('disconnected', () => {
                this.ui.updateBleConnectionState(mode, 'disconnected');
                if (mode === 'speed' || mode === 'trainer') {
                    if (this.getActiveSpeedChannel()) {
                        resetSpeedSyncOrigin();
                    } else {
                        this.hasBleDistance = false;
                        this.bleTargetProgress = null;
                        this.bleLastSyncTime = 0;
                    }
                }
            });

            ch.on('data', (data) => {
                const isActiveSpeed = mode === this.getActiveSpeedChannel();
                const useCadence = mode === 'cadence'
                    || (mode === 'speed' && !this.bleChannels.cadence.isConnected)
                    || (mode === 'trainer' && !this.bleChannels.cadence.isConnected && !this.bleChannels.speed.isConnected);

                const metrics = {
                    power: mode === 'trainer' ? data.power : null,
                    cadence: useCadence ? data.cadence : null,
                    speed: isActiveSpeed ? data.speed : null
                };
                if (isActiveSpeed && data.speed !== null) {
                    this.speedKmh = data.speed;
                }
                this.ui.updateBleMetrics(metrics);

                // ケイデンスセンサーは表示専用のため、移動・距離計算には使用しない
                if (isActiveSpeed && data.sessionDistanceMeters !== null && this.course.totalDistance > 0) {
                    this.hasBleDistance = true;
                    const progressDelta = data.sessionDistanceMeters / this.course.totalDistance;
                    const nextTarget = Math.min(1.0, this.baseProgressAtBleStart + progressDelta);
                    if (this.bleTargetProgress === null || nextTarget > this.bleTargetProgress + 1e-7) {
                        this.bleTargetProgress = nextTarget;
                        this.bleLastSyncTime = performance.now();
                        this.bleLastProgressTime = this.bleLastSyncTime;
                    }
                }
            });
        }
    }

    // --- Progress & Main Loop ---

    setManualProgress(progress) {
        this.resetBleDistances();
        this.baseProgressAtBleStart = progress;
        this.bleTargetProgress = progress;
        this.bleLastSyncTime = performance.now();
        this.bleLastProgressTime = this.bleLastSyncTime;
        this.updateState(progress, true);
    }

    resetProgress() {
        if (this.isPlaying) this.setPlayState(false);
        this.setManualProgress(0.0);
    }

    updateState(progress, forceInstant = false) {
        this.currentProgress = isNaN(progress) ? 0.0 : clamp(progress, 0.0, 1.0);
        const state = this.currentState();

        this.ui.updateMetrics(state, this.speedKmh);
        this.ui.setFinishVisible(this.currentProgress >= 1.0);
        const isAutoLoad = this.loadMode === 'tile' || this.loadMode === 'gpx';
        this.sendSlopeToTrainer(isAutoLoad ? state.slope : this.manualSlope);
        this.chart.setProgress(this.currentProgress);

        const isBleMoving = !!this.getActiveSpeedChannel() && this.speedKmh > 0;
        const isMoving = !forceInstant && (this.isPlaying || isBleMoving);
        this.mapView.updateRiderAndCamera(state, forceInstant, isMoving);
    }

    stepFrame(timestamp) {
        // 実効 FPS 計測（0.5秒ごとに控えめ更新）
        this.fpsFrames++;
        if (!this.fpsLastCheck) this.fpsLastCheck = timestamp;
        const fpsElapsed = timestamp - this.fpsLastCheck;
        if (fpsElapsed >= 500) {
            if (this.fpsEl) {
                const fps = Math.round((this.fpsFrames * 1000) / fpsElapsed);
                this.fpsEl.textContent = `${fps}fps`;
            }
            this.fpsFrames = 0;
            this.fpsLastCheck = timestamp;
        }

        // LFO スキャン実行（三角波: 0% ⇄ 7%）
        if (this.loadMode === 'lfo') {
            const period = Math.max(2, this.lfoPeriodSeconds);
            const phase = (((timestamp - this.lfoStartTime) / 1000) % period) / period;
            const tri = phase < 0.5 ? phase * 2 : (1.0 - phase) * 2;
            this.setManualSlope(Math.round(tri * 70) / 10, false);
        }

        const hasSpeedSource = !!this.getActiveSpeedChannel();
        const isBleRiding = hasSpeedSource && this.speedKmh > 0;
        const isBleSyncActive = !this.isPlaying && hasSpeedSource && this.hasBleDistance && this.bleTargetProgress !== null;
        if ((this.isPlaying || isBleRiding || isBleSyncActive) && this.course.totalDistance > 0) {
            if (!this.lastFrameTime) this.lastFrameTime = timestamp;
            const dt = Math.min((timestamp - this.lastFrameTime) / 1000, 0.1);
            this.lastFrameTime = timestamp;

            const distMoved = (this.isPlaying || isBleRiding) ? ((this.speedKmh * 1000) / 3600) * dt : 0;
            let nextProgress = this.currentProgress + distMoved / this.course.totalDistance;

            // 案A: 60fps 速度補間 + BLE実測距離への滑らかな追従 (逆走・バウンス防止 & 停止時はおとなしく減速停止)
            if (isBleSyncActive) {
                const sinceProgress = Math.max(0, (timestamp - this.bleLastProgressTime) / 1000);
                if (sinceProgress > 1.1) {
                    // 1.1秒以上タイヤ回転が進んでいない場合：先行予測を止め、現在速度も緩やかにゼロへ減衰させる
                    this.speedKmh = Math.max(0, this.speedKmh * Math.exp(-dt * 3.0));
                    if (this.speedKmh < 0.3) this.speedKmh = 0;
                    const err = this.bleTargetProgress - nextProgress;
                    if (err > 1e-7) {
                        nextProgress += err * (1 - Math.exp(-dt * 3.0));
                    } else {
                        nextProgress = this.currentProgress + distMoved / this.course.totalDistance * 0.25;
                    }
                } else {
                    const elapsedSinceSync = clamp((timestamp - this.bleLastSyncTime) / 1000, 0, 1.1);
                    const deadReckonMeters = ((this.speedKmh * 1000) / 3600) * elapsedSinceSync;
                    const estimatedTarget = Math.min(1.0, this.bleTargetProgress + deadReckonMeters / this.course.totalDistance);
                    const err = estimatedTarget - nextProgress;
                    if (Math.abs(err) > 1e-7) {
                        const blend = 1 - Math.exp(-dt * 4.0);
                        nextProgress += err * blend;
                    }
                }
                // 絶対逆走（バウンスバック）しない単調増加ガード
                nextProgress = Math.max(this.currentProgress, nextProgress);
            }

            if (nextProgress >= 1.0) {
                if (this.isPlaying) this.setPlayState(false);
                if (this.currentProgress < 1.0) this.updateState(1.0);
            } else if (Math.abs(nextProgress - this.currentProgress) > 1e-7) {
                this.updateState(nextProgress);
            }
        } else {
            this.lastFrameTime = 0;
        }
    }
}

window.addEventListener('DOMContentLoaded', () => new App());
