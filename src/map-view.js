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
                this.syncCourseElevations();
                setTimeout(() => this.syncCourseElevations(), 1500);
            }
        });

        this.renderer = new RouteRenderer(this.engine.viewer, initialState);
        this.camera = new ChaseCameraController(this.engine.viewer, containerId, onCameraChange);
        this.camera.applyTarget(initialState, 0, false, true);
    }

    get cameraMode() {
        return this.camera.mode;
    }

    async setGoogleApiKey(apiKey) {
        const ok = await this.engine.setGoogleApiKey(apiKey);
        if (ok && this.currentCourse) {
            this.renderer.renderCourse(this.currentCourse);
            if (this.lastState) {
                this.renderer.syncMarkers(this.lastState);
                this.camera.applyTarget(this.lastState, 0, false, true);
            }
            this.syncCourseElevations();
        }
    }

    setCourse(course, initialState) {
        this.currentCourse = course;
        this.camera.resetBearing();
        this.renderer.renderCourse(course);

        if (initialState) {
            this.updateRiderAndCamera(initialState, 0, false, true);
        }
        this.syncCourseElevations();
    }

    /**
     * Google 3D Tiles からコース全体の地盤高度と定数オフセットを計測し、別枠で保存・反映
     */
    async syncCourseElevations() {
        const course = this.currentCourse;
        if (!course || !this.engine.isReady) return;

        const token = ++this.syncToken;
        const result = await computeTileElevations({
            viewer: this.engine.viewer,
            points: course.interpolatedPoints,
            structureRanges: course.structureRanges,
            totalDistance: course.totalDistance,
            excludeEntities: this.renderer.getAllEntities()
        });

        if (token !== this.syncToken || this.currentCourse !== course || !result) return;

        course.applyTileElevations(result);
        this.renderer.renderCourse(course);
        this.onElevationUpdated?.(course);
    }

    /**
     * 高度モード切替後など、現在のコース確定高度で3Dコース・走行点・カメラを即再描画
     */
    refreshCourseRender(state) {
        if (this.currentCourse) {
            this.renderer.renderCourse(this.currentCourse);
        }
        if (state) {
            this.updateRiderAndCamera(state, 0, false, false);
        }
    }

    setMarkerVisibility(visibility) {
        this.renderer.setMarkerVisibility(visibility);
        if (this.lastState) this.renderer.syncMarkers(this.lastState);
    }

    updateRiderAndCamera(state, duration = 0, isMoving = false, forceCamera = false) {
        this.lastState = state;
        this.renderer.syncMarkers(state);
        this.camera.applyTarget(state, duration, isMoving, forceCamera);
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
            this.camera.applyTarget(currentState, 0);
        }
    }
}
