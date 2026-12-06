/**
 * MapViewController (Facade)
 * Coordinates CesiumEngine, RouteRenderer, ChaseCameraController, and elevation-pipeline.js.
 */

import { CesiumEngine } from './map/cesium-engine.js';
import { RouteRenderer } from './map/route-renderer.js';
import { ChaseCameraController } from './map/chase-camera.js';
import { computeTileElevations } from './elevation-pipeline.js';

export class MapViewController {
    constructor(
        containerId = 'map',
        initialState = { lon: 135.500, lat: 34.702, bearing: 0, alt: 10, ellipAlt: 46.7 },
        { onCameraChange = null, onApiStatusChange = null, onElevationUpdated = null } = {}
    ) {
        this.onElevationUpdated = onElevationUpdated;
        this.currentCourse = null;
        this.lastState = initialState;
        this.syncToken = 0;

        this.engine = new CesiumEngine(containerId, {
            onStatusChange: onApiStatusChange,
            onTilesReady: () => {
                // 手前の表示用タイルが揃ったあと、少し遅らせてコース全体の標高を取得（帯域競合を回避）
                setTimeout(() => this.syncCourseElevations(), 1200);
            }
        });

        this.renderer = new RouteRenderer(this.engine.viewer, initialState);
        this.camera = new ChaseCameraController(this.engine.viewer, containerId, onCameraChange);
        this.camera.applyTarget(initialState, true, false, true);
    }

    get cameraMode() {
        return this.camera.mode;
    }

    /**
     * Cesium の 1 フレーム描画直前 (scene.preRender) に毎フレーム同期実行するフックを登録
     * 走行計算・走行点座標更新・カメラ更新を 1 本のループ内で 0 フレーム遅延実行する
     */
    onFrame(callback) {
        const viewer = this.engine.viewer;
        if (viewer && !viewer.isDestroyed()) {
            viewer.scene.preRender.addEventListener(() => callback(performance.now()));
            return true;
        }
        return false;
    }

    async setGoogleApiKey(apiKey) {
        const ok = await this.engine.setGoogleApiKey(apiKey);
        if (ok && this.currentCourse) {
            this.renderer.renderCourse(this.currentCourse, this.lastState?.distance ?? 0);
            if (this.lastState) {
                this.renderer.syncMarkers(this.lastState);
                this.camera.applyTarget(this.lastState, true, false, true);
            }
        }
    }

    setCourse(course, initialState) {
        this.currentCourse = course;
        this.camera.resetBearing();
        const dist = initialState?.distance ?? this.lastState?.distance ?? 0;
        this.renderer.renderCourse(course, dist);

        if (initialState) {
            this.updateRiderAndCamera(initialState, true, false, true);
        }
        this.syncCourseElevations();
    }

    refreshCourseDisplay() {
        if (this.currentCourse) {
            this.renderer.renderCourse(this.currentCourse, this.lastState?.distance ?? 0);
        }
    }

    /**
     * Google 3D Tiles からコース全体の地盤高度と定数オフセットを 2 段階バッチで計測し反映
     */
    async syncCourseElevations() {
        const course = this.currentCourse;
        if (!course || !this.engine.isReady) return;

        const token = ++this.syncToken;
        const shouldCancel = () => token !== this.syncToken || this.currentCourse !== course;

        await computeTileElevations({
            viewer: this.engine.viewer,
            points: course.interpolatedPoints,
            structureRanges: course.structureRanges,
            motorwayCrossings: course.motorwayCrossings,
            totalDistance: course.totalDistance,
            centerDist: this.lastState?.distance ?? 0,
            excludeEntities: this.renderer.getAllEntities(),
            shouldCancel,
            onUpdate: (result) => {
                if (shouldCancel() || !result) return;
                course.applyTileElevations(result);
                this.renderer.renderCourse(course, this.lastState?.distance ?? 0);
                this.onElevationUpdated?.(course);
            }
        });
    }

    setMarkerVisibility(visibility) {
        this.renderer.setMarkerVisibility(visibility);
        if (this.lastState) this.renderer.syncMarkers(this.lastState);
    }

    updateRiderAndCamera(state, instant = false, isMoving = false, forceCamera = false) {
        this.lastState = state;
        if (this.currentCourse && typeof state?.distance === 'number') {
            this.renderer.ensureWindowForDistance(this.currentCourse, state.distance);
        }
        this.renderer.syncMarkers(state);
        this.camera.applyTarget(state, instant, isMoving, forceCamera);
    }

    setCameraMode(mode, currentState) {
        this.camera.setMode(mode, currentState);
    }

    setCameraParams(params, currentState) {
        this.camera.setParams(params, currentState);
    }

    resize(currentState) {
        this.engine.resize();
        if (this.camera.mode !== 'free' && currentState) {
            this.camera.applyTarget(currentState, false);
        }
    }
}
