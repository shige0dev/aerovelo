/**
 * 3D Google Earth Photorealistic 3D Tiles & Chase Camera Controller (CesiumJS)
 * Renders Google Map Tiles API Photorealistic 3D Tiles (with ESRI satellite fallback),
 * clamped 3D course route, rider & look-target markers, and smooth chase camera.
 */

import { clamp } from './utils.js';

function createMarkerDataUrl(colorHex, size = 48, label = '') {
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    const c = size / 2;

    // 外側グロー
    const grad = ctx.createRadialGradient(c, c, size * 0.1, c, c, size * 0.46);
    grad.addColorStop(0, colorHex);
    grad.addColorStop(0.6, colorHex);
    grad.addColorStop(1, 'transparent');
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(c, c, size * 0.46, 0, Math.PI * 2);
    ctx.fill();

    // 白リング
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = Math.max(2, size * 0.07);
    ctx.beginPath();
    ctx.arc(c, c, size * 0.28, 0, Math.PI * 2);
    ctx.stroke();

    // 中心コア
    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.arc(c, c, size * 0.14, 0, Math.PI * 2);
    ctx.fill();

    if (label) {
        ctx.fillStyle = '#0f172a';
        ctx.font = `bold ${Math.round(size * 0.22)}px sans-serif`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(label, c, c);
    }
    return canvas.toDataURL();
}

export class MapViewController {
    constructor(containerId = 'map', initialState = { lon: 135.500, lat: 34.702, bearing: 0, alt: 10 }, onCameraChange = null, onApiStatusChange = null) {
        this.containerId = containerId;
        this.onCameraChange = onCameraChange;
        this.onApiStatusChange = onApiStatusChange;

        this.cam = {
            mode: 'track', // 'track' | 'free'
            isTransitioning: false,
            smooth: 5,     // 0 = OFF, 1〜10 = スムージング度合い
            bearing: null,
            orbit: 0,
            pitch: 68,     // MapLibre互換: 20〜75° (90°=水平, 0°=真下)
            zoom: 16.5     // MapLibre互換: 13.0〜18.0
        };

        this.lastState = initialState;
        this.markerVisible = { fwd: false, bwd: false, earth3d: true };
        this.viewer = null;
        this.googleTileset = null;
        this.googleApiKey = '';
        this.routeEntity = null;
        this.riderEntity = null;
        this.fwdEntity = null;
        this.bwdEntity = null;
        this.smoothedGroundAlt = null;
        this.currentCourse = null;

        this.initCesium(initialState);
        this.setupMainScreenSwipe();
    }

    get cameraMode() {
        return this.cam.mode;
    }

    initCesium(startState) {
        const Cesium = window.Cesium;
        if (!Cesium) {
            console.error('CesiumJS failed to load.');
            this.onApiStatusChange?.('error', 'CesiumJS の読み込みに失敗しました');
            return;
        }

        // Cesium ion トークン不要構成 (Google API キーのみで完結)
        Cesium.Ion.defaultAccessToken = '';

        this.viewer = new Cesium.Viewer(this.containerId, {
            baseLayer: false,
            baseLayerPicker: false,
            geocoder: false,
            homeButton: false,
            infoBox: false,
            navigationHelpButton: false,
            sceneModePicker: false,
            selectionIndicator: false,
            timeline: false,
            animation: false,
            fullscreenButton: false,
            vrButton: false,
            creditContainer: document.getElementById('cesium-credits') || undefined,
            msaaSamples: 4,
            requestRenderMode: false
        });

        const { scene, camera } = this.viewer;
        scene.globe.show = true;
        scene.globe.baseColor = Cesium.Color.fromCssColorString('#0f172a');
        scene.globe.depthTestAgainstTerrain = false;
        scene.skyAtmosphere.show = true;
        scene.fog.enabled = true;
        scene.highDynamicRange = false;

        // フォールバック用 ESRI World Imagery (APIキー未設定時・3D Earth OFF時)
        Cesium.ArcGisMapServerImageryProvider.fromUrl(
            'https://services.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer'
        ).then((provider) => {
            if (this.viewer && !this.viewer.isDestroyed()) {
                this.viewer.imageryLayers.addImageryProvider(provider);
            }
        }).catch((err) => {
            console.warn('ESRI fallback imagery load error:', err);
        });

        // Track モード初期状態では Cesium 標準のカメラドラッグを無効化 (自前スワイプで制御)
        scene.screenSpaceCameraController.enableInputs = false;

        // FREE モードでの回転・ズームをコンパスや HUD と同期
        camera.percentageChanged = 0.01;
        camera.changed.addEventListener(() => {
            if (this.cam.mode === 'free') {
                const deg = (Cesium.Math.toDegrees(camera.heading) + 360) % 360;
                this.onCameraChange?.({ bearing: deg });
            }
        });

        // ライダー & 注視点マーカー エンティティを作成
        this.riderEntity = this.viewer.entities.add({
            position: Cesium.Cartesian3.fromDegrees(startState.lon, startState.lat),
            billboard: {
                image: createMarkerDataUrl('#06b6d4', 56),
                width: 24,
                height: 24,
                heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
                disableDepthTestDistance: Number.POSITIVE_INFINITY
            }
        });

        this.fwdEntity = this.viewer.entities.add({
            show: false,
            position: Cesium.Cartesian3.fromDegrees(startState.lon, startState.lat),
            billboard: {
                image: createMarkerDataUrl('#ef4444', 44, 'F'),
                width: 20,
                height: 20,
                heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
                disableDepthTestDistance: Number.POSITIVE_INFINITY
            }
        });

        this.bwdEntity = this.viewer.entities.add({
            show: false,
            position: Cesium.Cartesian3.fromDegrees(startState.lon, startState.lat),
            billboard: {
                image: createMarkerDataUrl('#facc15', 44, 'B'),
                width: 20,
                height: 20,
                heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
                disableDepthTestDistance: Number.POSITIVE_INFINITY
            }
        });

        // 初期カメラ位置を適用
        this.applyCameraTarget(startState, 0, false, true);
    }

    /**
     * Google Maps Platform (Map Tiles API) キーを設定し、Photorealistic 3D Tiles をロード
     */
    async setGoogleApiKey(apiKey) {
        const key = (apiKey || '').trim();
        this.googleApiKey = key;

        if (!this.viewer || this.viewer.isDestroyed()) return;
        const Cesium = window.Cesium;

        // 既存の Google 3D Tileset を破棄
        if (this.googleTileset) {
            this.viewer.scene.primitives.remove(this.googleTileset);
            this.googleTileset = null;
        }
        this.smoothedGroundAlt = null;

        if (!key) {
            this.viewer.scene.globe.show = true;
            this.onApiStatusChange?.('idle', '未設定 (衛星写真モード)');
            return;
        }

        this.onApiStatusChange?.('loading', 'Google Earth 3D 読み込み中...');

        try {
            const url = `https://tile.googleapis.com/v1/3dtiles/root.json?key=${encodeURIComponent(key)}`;
            const tileset = await Cesium.Cesium3DTileset.fromUrl(url, {
                showCreditsOnScreen: true,
                maximumScreenSpaceError: 6,
                dynamicScreenSpaceError: true,
                dynamicScreenSpaceErrorDensity: 0.00278,
                dynamicScreenSpaceErrorFactor: 4.0,
                dynamicScreenSpaceErrorHeightFalloff: 0.25,
                skipLevelOfDetail: true,
                preferLeaves: true
            });

            // ロード中に別のキーへ変更されていたら破棄
            if (this.googleApiKey !== key || !this.viewer || this.viewer.isDestroyed()) {
                tileset.destroy();
                return;
            }

            this.googleTileset = this.viewer.scene.primitives.add(tileset);
            const show3d = !!this.markerVisible.earth3d;
            this.googleTileset.show = show3d;
            this.viewer.scene.globe.show = !show3d;

            this.onApiStatusChange?.('ok', 'Google Earth 3D 稼働中 (HD)');

            // タイルがロードされたら現在位置を再描画
            if (this.lastState) {
                this.applyCameraTarget(this.lastState, 0, false, true);
            }
        } catch (err) {
            console.error('Google Photorealistic 3D Tiles load failed:', err);
            this.viewer.scene.globe.show = true;
            const msg = String(err?.message || err || '');
            if (msg.includes('403')) {
                this.onApiStatusChange?.('error', '403: Map Tiles API 未有効 or キー制限');
            } else if (msg.includes('400')) {
                this.onApiStatusChange?.('error', '400: API キーが無効です');
            } else {
                this.onApiStatusChange?.('error', '読込エラー: キー・通信を確認してください');
            }
        }
    }

    setCourse(course, initialState) {
        this.currentCourse = course;
        this.cam.bearing = null;
        this.cam.isTransitioning = false;
        this.smoothedGroundAlt = null;

        if (!this.viewer || this.viewer.isDestroyed() || !course) return;
        const Cesium = window.Cesium;

        // 既存コースラインを削除
        if (this.routeEntity) {
            this.viewer.entities.remove(this.routeEntity);
            this.routeEntity = null;
        }

        // 3D 地形・Google 3D Tiles 表面に完全密着するルートラインを描画
        const pts = course.points || [];
        if (pts.length >= 2) {
            const flatDegrees = [];
            for (let i = 0; i < pts.length; i++) {
                flatDegrees.push(pts[i].lon, pts[i].lat);
            }
            this.routeEntity = this.viewer.entities.add({
                polyline: {
                    positions: Cesium.Cartesian3.fromDegreesArray(flatDegrees),
                    width: 7,
                    clampToGround: true,
                    classificationType: Cesium.ClassificationType.BOTH,
                    material: new Cesium.PolylineOutlineMaterialProperty({
                        color: Cesium.Color.fromCssColorString('#06b6d4').withAlpha(0.92),
                        outlineWidth: 2,
                        outlineColor: Cesium.Color.WHITE.withAlpha(0.85)
                    })
                }
            });
        }

        if (initialState) {
            this.updateRiderAndCamera(initialState, 0, false, true);
        }
    }

    syncTargetMarkers(state = this.lastState) {
        if (!state || !this.viewer || this.viewer.isDestroyed()) return;
        const Cesium = window.Cesium;

        if (this.riderEntity) {
            this.riderEntity.position = Cesium.Cartesian3.fromDegrees(state.lon, state.lat);
        }
        if (this.fwdEntity) {
            const visible = !!(state.fwdPoint && this.markerVisible.fwd);
            this.fwdEntity.show = visible;
            if (visible) {
                this.fwdEntity.position = Cesium.Cartesian3.fromDegrees(state.fwdPoint.lon, state.fwdPoint.lat);
            }
        }
        if (this.bwdEntity) {
            const visible = !!(state.bwdPoint && this.markerVisible.bwd);
            this.bwdEntity.show = visible;
            if (visible) {
                this.bwdEntity.position = Cesium.Cartesian3.fromDegrees(state.bwdPoint.lon, state.bwdPoint.lat);
            }
        }
    }

    setMarkerVisibility(visibility) {
        Object.assign(this.markerVisible, visibility);
        if (typeof visibility.earth3d === 'boolean' && this.viewer && !this.viewer.isDestroyed()) {
            if (this.googleTileset) {
                this.googleTileset.show = visibility.earth3d;
                this.viewer.scene.globe.show = !visibility.earth3d;
            } else {
                this.viewer.scene.globe.show = true;
            }
        }
        this.syncTargetMarkers();
    }

    updateRiderAndCamera(state, duration = 0, isMoving = false, forceCamera = false) {
        this.lastState = state;
        this.syncTargetMarkers(state);

        if (forceCamera || (!this.cam.isTransitioning && this.cam.mode !== 'free')) {
            this.applyCameraTarget(state, duration, isMoving, forceCamera);
        }
    }

    setCameraMode(mode, currentState) {
        this.cam.mode = mode;
        if (this.viewer && !this.viewer.isDestroyed()) {
            const isFree = mode === 'free';
            if (isFree) {
                // lookAt ロックを解除して自由飛行モードへ
                this.viewer.camera.lookAtTransform(window.Cesium.Matrix4.IDENTITY);
            }
            this.viewer.scene.screenSpaceCameraController.enableInputs = isFree;
        }
        if (mode !== 'free' && currentState) {
            this.cam.bearing = null;
            this.applyCameraTarget(currentState, 0, false, true);
        }
    }

    setSmoothing(val) {
        this.cam.smooth = clamp(Number(val) || 0, 0, 10);
    }

    /**
     * メイン画面スワイプによるカメラアングル（横スワイプ: ライダー上下を境に反転）およびピッチ調整（縦スワイプ）
     */
    setupMainScreenSwipe() {
        const container = document.getElementById(this.containerId);
        if (!container) return;

        let isDragging = false;
        let startX = 0, startY = 0;
        let startPitch = 0, startOrbit = 0;
        let pendingPitch = null, pendingOrbit = null;
        let isAboveRider = true;
        let rafId = null;

        const flushCameraUpdate = () => {
            rafId = null;
            let changed = false;
            if (pendingPitch !== null && pendingPitch !== this.cam.pitch) {
                this.cam.pitch = pendingPitch;
                changed = true;
            }
            if (pendingOrbit !== null && pendingOrbit !== this.cam.orbit) {
                this.cam.orbit = pendingOrbit;
                changed = true;
            }
            if (changed && this.lastState) {
                this.onCameraChange?.({ pitch: this.cam.pitch, orbit: this.cam.orbit });
                this.applyCameraTarget(this.lastState, 0);
            }
        };

        container.addEventListener('pointerdown', (e) => {
            if (this.cam.mode !== 'track') return;
            if (e.target.closest('#top-bar, #hud-metrics, #bottom-bar, .floating-dialog, .compass-widget, .cesium-credits-bar')) return;

            isDragging = true;
            startX = e.clientX;
            startY = e.clientY;
            startPitch = this.cam.pitch;
            startOrbit = this.cam.orbit;
            pendingPitch = startPitch;
            pendingOrbit = startOrbit;

            const rect = container.getBoundingClientRect();
            const riderScreenY = rect.top + rect.height * 0.65;
            isAboveRider = startY < riderScreenY;

            container.setPointerCapture?.(e.pointerId);
            e.preventDefault();
        }, { passive: false });

        container.addEventListener('pointermove', (e) => {
            if (!isDragging || this.cam.mode !== 'track') return;
            e.preventDefault();
            const dx = e.clientX - startX;
            const dy = e.clientY - startY;

            const nextPitch = clamp(Math.round((startPitch - dy * 0.2) * 10) / 10, 20, 75);
            const direction = isAboveRider ? 1 : -1;
            const deltaAngle = dx * 0.35 * direction;
            const nextOrbit = clamp(Math.round(startOrbit + deltaAngle), -180, 180);

            if (nextPitch !== pendingPitch || nextOrbit !== pendingOrbit) {
                pendingPitch = nextPitch;
                pendingOrbit = nextOrbit;
                if (!rafId) {
                    rafId = requestAnimationFrame(flushCameraUpdate);
                }
            }
        }, { passive: false });

        const endDrag = (e) => {
            if (isDragging) {
                isDragging = false;
                try { container.releasePointerCapture?.(e.pointerId); } catch {}
                if (rafId) {
                    cancelAnimationFrame(rafId);
                    flushCameraUpdate();
                }
            }
        };
        container.addEventListener('pointerup', endDrag);
        container.addEventListener('pointercancel', endDrag);

        // Track モード時のマウスホイールによるズーム調整
        container.addEventListener('wheel', (e) => {
            if (this.cam.mode !== 'track') return;
            if (e.target.closest('.floating-dialog, #hud-metrics, #bottom-bar')) return;
            e.preventDefault();
            const delta = e.deltaY < 0 ? 0.25 : -0.25;
            const nextZoom = clamp(Math.round((this.cam.zoom + delta) * 10) / 10, 13.0, 18.0);
            if (nextZoom !== this.cam.zoom) {
                this.cam.zoom = nextZoom;
                this.onCameraChange?.({ zoom: this.cam.zoom });
                if (this.lastState) this.applyCameraTarget(this.lastState, 0);
            }
        }, { passive: false });
    }

    setCameraParams({ pitch, zoom, orbit, smooth }, currentState) {
        if (typeof pitch === 'number') this.cam.pitch = pitch;
        if (typeof zoom === 'number') this.cam.zoom = zoom;
        if (typeof orbit === 'number') this.cam.orbit = orbit;
        if (typeof smooth === 'number') this.setSmoothing(smooth);
        if (this.cam.mode !== 'free' && currentState) this.applyCameraTarget(currentState, 0);
    }

    resize(currentState) {
        if (!this.viewer || this.viewer.isDestroyed()) return;
        this.viewer.resize();
        if (this.cam.mode !== 'free' && currentState) this.applyCameraTarget(currentState, 0);
    }

    /**
     * ライダー位置の実際の地表高度（Google 3D Tiles 楕円体高）をサンプリング＆スムージング
     */
    sampleTargetHeight(lon, lat, fallbackGpxAlt = 0) {
        const Cesium = window.Cesium;
        const use3d = !!(this.googleTileset && this.googleTileset.show);
        let rawAlt = use3d ? (fallbackGpxAlt + 37.0) : 0;

        if (use3d && this.viewer?.scene) {
            try {
                const carto = Cesium.Cartographic.fromDegrees(lon, lat);
                const sampled = this.viewer.scene.sampleHeight(carto, [this.riderEntity, this.fwdEntity, this.bwdEntity]);
                if (typeof sampled === 'number' && !isNaN(sampled) && sampled > -500 && sampled < 9000) {
                    rawAlt = sampled;
                }
            } catch {}
        }

        if (this.smoothedGroundAlt === null) {
            this.smoothedGroundAlt = rawAlt;
        } else {
            this.smoothedGroundAlt += (rawAlt - this.smoothedGroundAlt) * 0.25;
        }
        return this.smoothedGroundAlt;
    }

    applyCameraTarget(state, duration = 0, isMoving = false, forceCamera = false) {
        if (!this.viewer || this.viewer.isDestroyed() || (!forceCamera && this.cam.mode === 'free') || !state) return;
        const Cesium = window.Cesium;

        const targetBearing = (state.bearing - this.cam.orbit + 360) % 360;

        if (this.cam.smooth === 0 || this.cam.bearing === null || duration > 0 || !isMoving) {
            this.cam.bearing = targetBearing;
        } else {
            const diff = ((targetBearing - this.cam.bearing + 540) % 360) - 180;
            const scale = 1 + this.cam.smooth * 0.8;
            const factor = 0.4 / scale;
            const maxStep = 7.5 / scale;
            const step = clamp(diff * factor, -maxStep, maxStep);
            this.cam.bearing = (this.cam.bearing + step + 360) % 360;
        }

        // MapLibre 互換の zoom (13.0〜18.0) → カメラ距離 (m)
        const range = 140 * Math.pow(2, 16.5 - this.cam.zoom);
        // MapLibre 互換の pitch (20〜75°) → Cesium pitch (-70°〜-15°)
        const pitchRad = Cesium.Math.toRadians(clamp(this.cam.pitch - 90, -85, -8));
        const headingRad = Cesium.Math.toRadians(this.cam.bearing);

        // ライダーを画面下寄りに配置するため、進行方向へ少し前方を注視
        const lookAheadMeters = range * 0.26;
        const latRad = Cesium.Math.toRadians(state.lat);
        const dLat = (lookAheadMeters * Math.cos(headingRad)) / 111320;
        const dLon = (lookAheadMeters * Math.sin(headingRad)) / (111320 * Math.max(0.2, Math.cos(latRad)));

        const groundAlt = this.sampleTargetHeight(state.lon, state.lat, state.alt || 0);
        const targetPos = Cesium.Cartesian3.fromDegrees(state.lon + dLon, state.lat + dLat, groundAlt + 2.0);

        this.viewer.camera.lookAt(
            targetPos,
            new Cesium.HeadingPitchRange(headingRad, pitchRad, range)
        );
        if (this.cam.mode === 'free') {
            this.viewer.camera.lookAtTransform(Cesium.Matrix4.IDENTITY);
        }

        // コンパスを最新方位へ同期
        this.onCameraChange?.({ bearing: this.cam.bearing });
    }
}
