/**
 * CesiumEngine
 * Manages CesiumJS Viewer lifecycle, HiDPI/FXAA rendering, and Google Photorealistic 3D Tiles.
 * Dedicated strictly to Google Map Tiles API (no fallback globe imagery).
 */

export class CesiumEngine {
    constructor(containerId = 'map', { onStatusChange = null, onTilesReady = null } = {}) {
        this.containerId = containerId;
        this.onStatusChange = onStatusChange;
        this.onTilesReady = onTilesReady;
        this.viewer = null;
        this.tileset = null;
        this.apiKey = '';
        this.init();
    }

    init() {
        const Cesium = window.Cesium;
        if (!Cesium) {
            console.error('CesiumJS failed to load.');
            this.onStatusChange?.('error', 'CesiumJS の読み込みに失敗しました');
            return;
        }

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
            msaaSamples: 1,
            contextOptions: {
                webgl: {
                    powerPreference: 'high-performance'
                }
            },
            requestRenderMode: false
        });

        this.syncResolutionScale();

        const { scene } = this.viewer;
        scene.globe.show = false; // Google Photorealistic 3D Tiles 専任
        scene.backgroundColor = Cesium.Color.fromCssColorString('#0a0f1d');
        scene.skyAtmosphere.show = true;
        scene.skyBox.show = false;
        scene.sun.show = false;
        scene.moon.show = false;
        // ごく薄いフォグのみ有効化し、見た目を霞ませず何十km先の無駄な超遠景タイル要求を防止
        scene.fog.enabled = true;
        scene.fog.density = 0.00008;
        scene.highDynamicRange = false;
        scene.logarithmicDepthBuffer = false;
        // near=2.0m, farToNearRatio=3000 により 2m〜6000m を単一フラスタムで描画し、
        // 走行点前方 (約200m地点) のフラスタム境界板ポリゴン発生を完全に防ぐ
        scene.farToNearRatio = 3000.0;
        if (this.viewer.camera?.frustum) {
            this.viewer.camera.frustum.near = 2.0;
        }
        if (scene.postProcessStages?.fxaa) {
            scene.postProcessStages.fxaa.enabled = true;
        }
        // globe.show = false 環境で FREE モード操作時に adjustHeightForTerrain が undefined.height で落ちるのを防ぐ
        scene.screenSpaceCameraController.enableCollisionDetection = false;
        scene.screenSpaceCameraController.minimumZoomDistance = 10.0;
        scene.screenSpaceCameraController.enableInputs = false;
    }

    syncResolutionScale() {
        if (this.viewer && !this.viewer.isDestroyed()) {
            this.viewer.resolutionScale = Math.min(window.devicePixelRatio || 1, 1.5);
        }
    }

    resize() {
        if (!this.viewer || this.viewer.isDestroyed()) return;
        this.syncResolutionScale();
        this.viewer.resize();
    }

    get isReady() {
        return !!(this.viewer && !this.viewer.isDestroyed() && this.tileset);
    }

    async setGoogleApiKey(apiKey) {
        const key = (apiKey || '').trim();
        this.apiKey = key;

        if (!this.viewer || this.viewer.isDestroyed()) return false;
        const Cesium = window.Cesium;

        if (this.tileset) {
            this.viewer.scene.primitives.remove(this.tileset);
            this.tileset = null;
        }

        if (!key) {
            this.onStatusChange?.('idle', 'API キー未設定');
            return false;
        }

        this.onStatusChange?.('loading', 'Google Earth 3D 読み込み中...');

        try {
            const url = `https://tile.googleapis.com/v1/3dtiles/root.json?key=${encodeURIComponent(key)}`;
            const tileset = await Cesium.Cesium3DTileset.fromUrl(url, {
                showCreditsOnScreen: true,
                // 初回は軽量レベル (16) で手前〜視界を一気に描画し、ロード完了後にレベル 8 へ自動詳細化
                maximumScreenSpaceError: 16,
                dynamicScreenSpaceError: true,
                dynamicScreenSpaceErrorDensity: 0.00278,
                dynamicScreenSpaceErrorFactor: 4.0,
                dynamicScreenSpaceErrorHeightFalloff: 0.25,
                skipLevelOfDetail: true,
                preferLeaves: true,
                cullWithChildrenBounds: true,
                foveatedScreenSpaceError: true,
                foveatedConeSize: 0.25,
                foveatedTimeDelay: 0.2,
                cullRequestsWhileMoving: false,
                loadSiblings: true,
                cacheBytes: 1024 * 1024 * 1024
            });

            if (this.apiKey !== key || !this.viewer || this.viewer.isDestroyed()) {
                tileset.destroy();
                return false;
            }

            this.tileset = this.viewer.scene.primitives.add(tileset);
            this.onStatusChange?.('ok', 'Google Earth 3D 稼働中 (HD)');

            tileset.initialTilesLoaded.addEventListener(() => {
                // 初回表示完了後、目標の高精細レベル (8) へ引き上げ
                tileset.maximumScreenSpaceError = 8;
                tileset.dynamicScreenSpaceErrorFactor = 2.0;
                this.onTilesReady?.();
            });
            return true;
        } catch (err) {
            console.error('Google Photorealistic 3D Tiles load failed:', err);
            const msg = String(err?.message || err || '');
            if (msg.includes('403')) {
                this.onStatusChange?.('error', '403: Map Tiles API 未有効 or キー制限');
            } else if (msg.includes('400')) {
                this.onStatusChange?.('error', '400: API キーが無効です');
            } else {
                this.onStatusChange?.('error', '読込エラー: キー・通信を確認してください');
            }
            return false;
        }
    }
}
