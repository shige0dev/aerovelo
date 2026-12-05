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
        this.routeEntities = [];
        this.courseProfile = [];
        this.geoidOffset = 37.0;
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
            useBrowserRecommendedResolution: false,
            msaaSamples: 4,
            requestRenderMode: false
        });

        // HiDPI (Retina / Windows拡大率) ネイティブ解像度 + FXAA でジャギーを徹底軽減
        this.viewer.resolutionScale = Math.min(window.devicePixelRatio || 1, 2.0);

        const { scene, camera } = this.viewer;
        scene.globe.show = true;
        scene.globe.baseColor = Cesium.Color.fromCssColorString('#0f172a');
        scene.globe.depthTestAgainstTerrain = false;
        scene.skyAtmosphere.show = true;
        scene.fog.enabled = true;
        scene.highDynamicRange = false;
        if (scene.postProcessStages?.fxaa) {
            scene.postProcessStages.fxaa.enabled = true;
        }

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

        // ライダー & 注視点マーカー エンティティを作成 (高度は sampleHeight で Google 3D Tiles 実地表に合わせる)
        this.riderEntity = this.viewer.entities.add({
            position: Cesium.Cartesian3.fromDegrees(startState.lon, startState.lat, (startState.alt || 0) + 38.5),
            billboard: {
                image: createMarkerDataUrl('#06b6d4', 56),
                width: 24,
                height: 24,
                heightReference: Cesium.HeightReference.NONE,
                disableDepthTestDistance: Number.POSITIVE_INFINITY
            }
        });

        this.fwdEntity = this.viewer.entities.add({
            show: false,
            position: Cesium.Cartesian3.fromDegrees(startState.lon, startState.lat, (startState.alt || 0) + 38.5),
            billboard: {
                image: createMarkerDataUrl('#ef4444', 44, 'F'),
                width: 20,
                height: 20,
                heightReference: Cesium.HeightReference.NONE,
                disableDepthTestDistance: Number.POSITIVE_INFINITY
            }
        });

        this.bwdEntity = this.viewer.entities.add({
            show: false,
            position: Cesium.Cartesian3.fromDegrees(startState.lon, startState.lat, (startState.alt || 0) + 38.5),
            billboard: {
                image: createMarkerDataUrl('#facc15', 44, 'B'),
                width: 20,
                height: 20,
                heightReference: Cesium.HeightReference.NONE,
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
                maximumScreenSpaceError: 4,
                dynamicScreenSpaceError: true,
                dynamicScreenSpaceErrorDensity: 0.00278,
                dynamicScreenSpaceErrorFactor: 2.0,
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

            // 初回 3D タイル読み込み完了時に現地ジオイド高と地盤高度を再計測してコース・走行点を再配置
            tileset.initialTilesLoaded.addEventListener(() => {
                const resync = () => {
                    if (this.currentCourse) {
                        this.rebuildRouteEntities(this.currentCourse);
                    }
                    if (this.lastState) {
                        this.syncTargetMarkers(this.lastState);
                        this.applyCameraTarget(this.lastState, 0, false, true);
                    }
                };
                resync();
                setTimeout(resync, 1500);
            });

            // タイルがロードされたら現在位置とマーカー高度を再同期
            if (this.currentCourse) {
                this.rebuildRouteEntities(this.currentCourse);
            }
            if (this.lastState) {
                this.syncTargetMarkers(this.lastState);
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

        this.rebuildRouteEntities(course);

        if (initialState) {
            this.updateRiderAndCamera(initialState, 0, false, true);
        }
    }

    /**
     * ブリッジ認識区間の前後30mを伸ばした範囲 [extD0, extD1] を取得（重複は統合）
     */
    getExtendedBridgeRanges(course) {
        const ranges = (course?.structureRanges || []).filter((r) => r.type === 'bridge');
        if (!ranges.length) return [];
        const total = course.totalDistance || 0;
        const OFFSET = 30;
        const ext = ranges
            .filter((r) => (r.d1 - r.d0) <= 1500 && (total === 0 || (r.d1 - r.d0) <= total * 0.25))
            .map((r) => ({
                d0: r.extD0 != null ? r.extD0 : Math.max(0, r.d0 - OFFSET),
                d1: r.extD1 != null ? r.extD1 : Math.min(total, r.d1 + OFFSET)
            }))
            .filter((r) => r.d1 > r.d0)
            .sort((a, b) => a.d0 - b.d0);

        const merged = [];
        for (const r of ext) {
            const last = merged[merged.length - 1];
            if (last && r.d0 <= last.d1) {
                last.d1 = Math.max(last.d1, r.d1);
            } else {
                merged.push({ ...r });
            }
        }
        return merged;
    }

    /**
     * コースオブジェクトを生成
     * - 100m 移動平均（前後50m）で地盤の局所凹凸をならし、ブリッジ前後30mは直線補間
     * - 地盤より +2.0m 上空に実寸 3.0m 幅の 3D ネオンリボン + 発光センター芯線を配置
     */
    rebuildRouteEntities(course) {
        if (!this.viewer || this.viewer.isDestroyed() || !course) return;
        const Cesium = window.Cesium;

        for (const ent of this.routeEntities) {
            this.viewer.entities.remove(ent);
        }
        this.routeEntities = [];
        this.courseProfile = [];

        const pts = course.interpolatedPoints || course.rawWaypoints || [];
        if (pts.length < 2) return;

        // 1. ジオメトリ安定化のため約 4m 未満の冗長点を間引く（始点・終点は必ず保持）
        const filtered = [];
        let prevLon = null;
        let prevLat = null;
        for (let i = 0; i < pts.length; i++) {
            const p = pts[i];
            const isEdge = i === 0 || i === pts.length - 1;
            if (!isEdge && prevLon !== null && Math.abs(p.lon - prevLon) < 3.5e-5 && Math.abs(p.lat - prevLat) < 3.5e-5) {
                continue;
            }
            filtered.push(p);
            prevLon = p.lon;
            prevLat = p.lat;
        }
        const n = filtered.length;
        if (n < 2) return;

        const use3d = !!(this.googleTileset && this.googleTileset.show);
        const rawGroundAlts = new Float64Array(n);

        if (use3d) {
            // 2. 現地の Google 3D Tiles ジオイド高オフセットを精密キャリブレーション
            //    カメラ近傍（高精細タイルが確実にある現在地周辺）を優先サンプリングし、
            //    ビル屋上や街路樹の上振れを除外するため最小値付近 (下位15%) を採用＋安全範囲クランプ
            const centerDist = this.lastState?.distance ?? 0;
            const diffs = [];
            // まず現在地周辺 (±250m) から高精細サンプリング
            for (let i = 0; i < n; i++) {
                const d = filtered[i].dist || 0;
                if (Math.abs(d - centerDist) <= 250) {
                    const sampled = this.sampleRaw3DTileHeight(filtered[i].lon, filtered[i].lat);
                    if (sampled !== null) {
                        diffs.push(sampled - (filtered[i].alt || 0));
                    }
                }
            }
            // 近傍で取れなかった場合のみコース全体からサンプリング
            if (diffs.length < 5) {
                const sampleStep = Math.max(1, Math.floor(n / 60));
                for (let i = 0; i < n; i += sampleStep) {
                    const p = filtered[i];
                    const sampled = this.sampleRaw3DTileHeight(p.lon, p.lat);
                    if (sampled !== null) {
                        diffs.push(sampled - (p.alt || 0));
                    }
                }
            }
            if (diffs.length >= 1) {
                diffs.sort((a, b) => a - b);
                // ビルや並木を拾った上振れ値を避けるため下位 15% の値を採用
                const candidate = diffs[Math.floor(diffs.length * 0.15)];
                // 日本周辺（および世界標準）の妥当なジオイド高範囲 (+20m〜+48m) でガード
                if (candidate >= 20.0 && candidate <= 48.0) {
                    this.geoidOffset = candidate;
                } else {
                    this.geoidOffset = 37.0;
                }
            } else {
                this.geoidOffset = 37.0;
            }

            // 3. 各点の地盤高度を算出 (ビル・街路樹による +3m超の上振れを除外し、純粋な路面高を採用)
            for (let i = 0; i < n; i++) {
                const p = filtered[i];
                const baseAlt = (p.alt || 0) + this.geoidOffset;
                const sampled = this.sampleRaw3DTileHeight(p.lon, p.lat);
                if (sampled !== null && sampled >= baseAlt - 2.5 && sampled <= baseAlt + 2.5) {
                    rawGroundAlts[i] = sampled;
                } else {
                    rawGroundAlts[i] = baseAlt;
                }
            }
        } else {
            rawGroundAlts.fill(0);
        }

        // 4. 全幅 100m（前後 50m）の移動平均で局所凹凸を平滑化
        const smoothGroundAlts = new Float64Array(n);
        const HALF_WINDOW = 50.0; // 前後 50m = 全幅 100m
        for (let i = 0; i < n; i++) {
            const dCenter = filtered[i].dist || 0;
            let sum = rawGroundAlts[i];
            let cnt = 1;
            for (let j = i - 1; j >= 0; j--) {
                if (dCenter - (filtered[j].dist || 0) > HALF_WINDOW) break;
                sum += rawGroundAlts[j];
                cnt++;
            }
            for (let j = i + 1; j < n; j++) {
                if ((filtered[j].dist || 0) - dCenter > HALF_WINDOW) break;
                sum += rawGroundAlts[j];
                cnt++;
            }
            smoothGroundAlts[i] = sum / cnt;
        }

        // 5. ブリッジ認識区間（前後 30m 拡張）は両端の平滑化地盤高度を直線で結ぶ
        const bridgeRanges = this.getExtendedBridgeRanges(course);
        for (const r of bridgeRanges) {
            let idx0 = -1;
            let idx1 = -1;
            for (let i = 0; i < n; i++) {
                const d = filtered[i].dist || 0;
                if (idx0 === -1 && d >= r.d0) idx0 = i;
                if (d <= r.d1) idx1 = i;
            }
            if (idx0 >= 0 && idx1 > idx0) {
                const d0 = filtered[idx0].dist || 0;
                const d1 = filtered[idx1].dist || d0 + 1;
                const span = Math.max(0.1, d1 - d0);
                const h0 = smoothGroundAlts[idx0];
                const h1 = smoothGroundAlts[idx1];
                for (let i = idx0; i <= idx1; i++) {
                    const t = clamp(((filtered[i].dist || d0) - d0) / span, 0, 1);
                    smoothGroundAlts[i] = h0 + (h1 - h0) * t;
                }
            }
        }

        // 6. 地盤より +2.0m 上空にコースプロファイルを確定
        const ALT_OFFSET = 2.0;
        const flatRibbon = [];
        const flatGlow = [];
        for (let i = 0; i < n; i++) {
            const p = filtered[i];
            const courseAlt = smoothGroundAlts[i] + ALT_OFFSET;
            this.courseProfile.push({ dist: p.dist || 0, alt: courseAlt });
            flatRibbon.push(p.lon, p.lat, courseAlt);
            flatGlow.push(p.lon, p.lat, courseAlt + 0.12);
        }

        const ribbonPositions = Cesium.Cartesian3.fromDegreesArrayHeights(flatRibbon);
        const glowPositions = Cesium.Cartesian3.fromDegreesArrayHeights(flatGlow);

        // 7. 実寸 3.0m 幅 × 厚さ 0.10m の 3D ネオンリボン帯 (polylineVolume)
        const ribbonShape = [
            new Cesium.Cartesian2(-1.5, -0.05),
            new Cesium.Cartesian2(1.5, -0.05),
            new Cesium.Cartesian2(1.5, 0.05),
            new Cesium.Cartesian2(-1.5, 0.05)
        ];
        this.routeEntities.push(this.viewer.entities.add({
            polylineVolume: {
                positions: ribbonPositions,
                shape: ribbonShape,
                cornerType: Cesium.CornerType.ROUNDED,
                material: Cesium.Color.fromCssColorString('#06b6d4').withAlpha(0.75)
            }
        }));

        // 8. リボン中央上を走る高輝度ネオングロー芯線 (遠景視認性＋発光感)
        this.routeEntities.push(this.viewer.entities.add({
            polyline: {
                positions: glowPositions,
                width: 9,
                clampToGround: false,
                material: new Cesium.PolylineGlowMaterialProperty({
                    glowPower: 0.35,
                    taperPower: 1.0,
                    color: Cesium.Color.fromCssColorString('#e0f2fe')
                }),
                depthFailMaterial: new Cesium.PolylineGlowMaterialProperty({
                    glowPower: 0.25,
                    color: Cesium.Color.fromCssColorString('#06b6d4').withAlpha(0.45)
                })
            }
        }));
    }

    /**
     * 指定経緯度における Google 3D Tiles 表面の実高度（楕円体高）を1点取得（未取得時は null）
     */
    sampleRaw3DTileHeight(lon, lat) {
        const Cesium = window.Cesium;
        if (!this.viewer?.scene || !this.googleTileset || !this.googleTileset.show) return null;
        try {
            const carto = Cesium.Cartographic.fromDegrees(lon, lat);
            const sampled = this.viewer.scene.sampleHeight(carto, [this.riderEntity, this.fwdEntity, this.bwdEntity, ...this.routeEntities]);
            if (typeof sampled === 'number' && !isNaN(sampled) && sampled > -500 && sampled < 9000) {
                return sampled;
            }
        } catch {}
        return null;
    }

    /**
     * 指定距離における 3D コースオブジェクトの正確な高度（地盤100m平均 + 2.0m）を線形補間で返す
     */
    getCourseAltitudeAtDistance(dist, fallbackGpxAlt = 0) {
        const profile = this.courseProfile;
        if (profile && profile.length >= 2 && typeof dist === 'number') {
            if (dist <= profile[0].dist) return profile[0].alt;
            const last = profile[profile.length - 1];
            if (dist >= last.dist) return last.alt;

            // 二分探索で区間を特定
            let lo = 0;
            let hi = profile.length - 1;
            while (hi - lo > 1) {
                const mid = (lo + hi) >> 1;
                if (profile[mid].dist <= dist) lo = mid;
                else hi = mid;
            }
            const a = profile[lo];
            const b = profile[hi];
            const span = b.dist - a.dist;
            const t = span > 0 ? clamp((dist - a.dist) / span, 0, 1) : 0;
            return a.alt + (b.alt - a.alt) * t;
        }
        const use3d = !!(this.googleTileset && this.googleTileset.show);
        return (use3d ? ((fallbackGpxAlt || 0) + this.geoidOffset) : 0) + 2.0;
    }

    syncTargetMarkers(state = this.lastState) {
        if (!state || !this.viewer || this.viewer.isDestroyed()) return;
        const Cesium = window.Cesium;

        // 走行点（ライダー）を 3D コースオブジェクトの直上に配置
        if (this.riderEntity) {
            const courseAlt = this.getCourseAltitudeAtDistance(state.distance, state.alt || 0);
            this.riderEntity.position = Cesium.Cartesian3.fromDegrees(state.lon, state.lat, courseAlt + 0.25);
        }
        if (this.fwdEntity) {
            const visible = !!(state.fwdPoint && this.markerVisible.fwd);
            this.fwdEntity.show = visible;
            if (visible) {
                const d = state.fwdPoint.dist ?? state.distance;
                const alt = this.getCourseAltitudeAtDistance(d, state.fwdPoint.alt || state.alt || 0);
                this.fwdEntity.position = Cesium.Cartesian3.fromDegrees(state.fwdPoint.lon, state.fwdPoint.lat, alt + 0.25);
            }
        }
        if (this.bwdEntity) {
            const visible = !!(state.bwdPoint && this.markerVisible.bwd);
            this.bwdEntity.show = visible;
            if (visible) {
                const d = state.bwdPoint.dist ?? state.distance;
                const alt = this.getCourseAltitudeAtDistance(d, state.bwdPoint.alt || state.alt || 0);
                this.bwdEntity.position = Cesium.Cartesian3.fromDegrees(state.bwdPoint.lon, state.bwdPoint.lat, alt + 0.25);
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
            if (this.currentCourse) {
                this.rebuildRouteEntities(this.currentCourse);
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
        this.viewer.resolutionScale = Math.min(window.devicePixelRatio || 1, 2.0);
        this.viewer.resize();
        if (this.cam.mode !== 'free' && currentState) this.applyCameraTarget(currentState, 0);
    }

    /**
     * カメラ注視点の高度（3D コースオブジェクトの高度に完全同期）
     */
    sampleTargetHeight(dist, lon, lat, fallbackGpxAlt = 0) {
        const rawAlt = this.getCourseAltitudeAtDistance(dist, fallbackGpxAlt);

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

        const courseAlt = this.sampleTargetHeight(state.distance, state.lon, state.lat, state.alt || 0);
        const targetPos = Cesium.Cartesian3.fromDegrees(state.lon + dLon, state.lat + dLat, courseAlt);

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
