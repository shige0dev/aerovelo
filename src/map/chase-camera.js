/**
 * ChaseCameraController
 * Manages Track/Free camera modes, smooth bearing chase, compass sync, and swipe/wheel gestures.
 * Uses the course's finalized ellipAlt + 2.0m directly with zero height resampling.
 */

import { clamp } from '../utils.js';
import { COURSE_ALT_OFFSET_M } from './route-renderer.js';

export class ChaseCameraController {
    constructor(viewer, containerId, onCameraChange = null) {
        this.viewer = viewer;
        this.containerId = containerId;
        this.onCameraChange = onCameraChange;
        this.lastState = null;

        this.cam = {
            mode: 'track', // 'track' | 'free'
            smooth: 5,     // 0 = OFF, 1〜10
            bearing: null,
            orbit: 0,
            pitch: 68,     // 20〜75° (90°=水平, 0°=真下)
            zoom: 16.5     // 13.0〜18.0
        };

        this.bindCameraEvents();
        this.setupSwipeAndWheel();
    }

    get mode() {
        return this.cam.mode;
    }

    resetBearing() {
        this.cam.bearing = null;
    }

    bindCameraEvents() {
        const Cesium = window.Cesium;
        if (!Cesium || !this.viewer || this.viewer.isDestroyed()) return;

        const { camera } = this.viewer;
        camera.percentageChanged = 0.01;
        camera.changed.addEventListener(() => {
            if (this.cam.mode === 'free' && Number.isFinite(camera.heading)) {
                const deg = (Cesium.Math.toDegrees(camera.heading) + 360) % 360;
                this.onCameraChange?.({ bearing: deg });
            }
        });
    }

    setMode(mode, currentState) {
        this.cam.mode = mode;
        if (this.viewer && !this.viewer.isDestroyed()) {
            const isFree = mode === 'free';
            if (isFree) {
                this.viewer.camera.lookAtTransform(window.Cesium.Matrix4.IDENTITY);
            }
            const ctrl = this.viewer.scene.screenSpaceCameraController;
            ctrl.enableCollisionDetection = false;
            ctrl.enableInputs = isFree;
        }
        if (mode !== 'free' && currentState) {
            this.cam.bearing = null;
            this.applyTarget(currentState, true, false, true);
        }
    }

    setParams({ pitch, zoom, orbit, smooth }, currentState) {
        if (typeof pitch === 'number') this.cam.pitch = pitch;
        if (typeof zoom === 'number') this.cam.zoom = zoom;
        if (typeof orbit === 'number') this.cam.orbit = orbit;
        if (typeof smooth === 'number') this.cam.smooth = clamp(Number(smooth) || 0, 0, 10);
        if (this.cam.mode !== 'free' && currentState) {
            this.applyTarget(currentState, false);
        }
    }

    applyTarget(state, instant = false, isMoving = false, forceCamera = false) {
        const Cesium = window.Cesium;
        if (!Cesium || !this.viewer || this.viewer.isDestroyed() || !state) return;
        this.lastState = state;
        if (!forceCamera && this.cam.mode === 'free') return;

        const targetBearing = (state.bearing - this.cam.orbit + 360) % 360;

        if (this.cam.smooth === 0 || this.cam.bearing === null || instant || !isMoving) {
            this.cam.bearing = targetBearing;
        } else {
            const diff = ((targetBearing - this.cam.bearing + 540) % 360) - 180;
            const scale = 1 + this.cam.smooth * 0.8;
            const factor = 0.4 / scale;
            const maxStep = 7.5 / scale;
            const step = clamp(diff * factor, -maxStep, maxStep);
            this.cam.bearing = (this.cam.bearing + step + 360) % 360;
        }

        const range = 140 * Math.pow(2, 16.5 - this.cam.zoom);
        const pitchRad = Cesium.Math.toRadians(clamp(this.cam.pitch - 90, -85, -8));
        const headingRad = Cesium.Math.toRadians(this.cam.bearing);

        // ライダーを画面下寄りに収めるため、進行方向へ少し前方を注視
        const lookAheadMeters = range * 0.26;
        const latRad = Cesium.Math.toRadians(state.lat);
        const dLat = (lookAheadMeters * Math.cos(headingRad)) / 111320;
        const dLon = (lookAheadMeters * Math.sin(headingRad)) / (111320 * Math.max(0.2, Math.cos(latRad)));

        const courseAlt = state.ellipAlt + COURSE_ALT_OFFSET_M;
        const targetPos = Cesium.Cartesian3.fromDegrees(state.lon + dLon, state.lat + dLat, courseAlt);

        this.viewer.camera.lookAt(
            targetPos,
            new Cesium.HeadingPitchRange(headingRad, pitchRad, range)
        );
        if (this.cam.mode === 'free') {
            this.viewer.camera.lookAtTransform(Cesium.Matrix4.IDENTITY);
        }

        this.onCameraChange?.({ bearing: this.cam.bearing });
    }

    setupSwipeAndWheel() {
        const container = document.getElementById(this.containerId);
        if (!container) return;

        let isDragging = false;
        let startX = 0, startY = 0;
        let startPitch = 0, startOrbit = 0;
        let pendingPitch = null, pendingOrbit = null;
        let isAboveRider = true;
        let rafId = null;

        const flush = () => {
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
                this.applyTarget(this.lastState, 0);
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
            isAboveRider = startY < (rect.top + rect.height * 0.65);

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
            const nextOrbit = clamp(Math.round(startOrbit + dx * 0.35 * direction), -180, 180);

            if (nextPitch !== pendingPitch || nextOrbit !== pendingOrbit) {
                pendingPitch = nextPitch;
                pendingOrbit = nextOrbit;
                if (!rafId) rafId = requestAnimationFrame(flush);
            }
        }, { passive: false });

        const endDrag = (e) => {
            if (isDragging) {
                isDragging = false;
                try { container.releasePointerCapture?.(e.pointerId); } catch {}
                if (rafId) {
                    cancelAnimationFrame(rafId);
                    flush();
                }
            }
        };
        container.addEventListener('pointerup', endDrag);
        container.addEventListener('pointercancel', endDrag);

        container.addEventListener('wheel', (e) => {
            if (this.cam.mode !== 'track') return;
            if (e.target.closest('.floating-dialog, #hud-metrics, #bottom-bar')) return;
            e.preventDefault();
            const delta = e.deltaY < 0 ? 0.25 : -0.25;
            const nextZoom = clamp(Math.round((this.cam.zoom + delta) * 10) / 10, 13.0, 18.0);
            if (nextZoom !== this.cam.zoom) {
                this.cam.zoom = nextZoom;
                this.onCameraChange?.({ zoom: this.cam.zoom });
                if (this.lastState) this.applyTarget(this.lastState, 0);
            }
        }, { passive: false });
    }
}
