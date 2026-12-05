/**
 * RouteRenderer
 * Pure presentation layer for the 3D neon course ribbon (+2.0m above smoothed ground)
 * and rider / look-target markers. Performs zero elevation recalculation.
 */

export const COURSE_ALT_OFFSET_M = 2.0;

function createMarkerDataUrl(colorHex, size = 48, label = '') {
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    const c = size / 2;

    const grad = ctx.createRadialGradient(c, c, size * 0.1, c, c, size * 0.46);
    grad.addColorStop(0, colorHex);
    grad.addColorStop(0.6, colorHex);
    grad.addColorStop(1, 'transparent');
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(c, c, size * 0.46, 0, Math.PI * 2);
    ctx.fill();

    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = Math.max(2, size * 0.07);
    ctx.beginPath();
    ctx.arc(c, c, size * 0.28, 0, Math.PI * 2);
    ctx.stroke();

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

export class RouteRenderer {
    constructor(viewer, initialState) {
        this.viewer = viewer;
        this.routeEntities = [];
        this.markerVisible = { fwd: false, bwd: false };
        this.billboards = null;
        this.riderBillboard = null;
        this.fwdBillboard = null;
        this.bwdBillboard = null;
        this._riderPos = new window.Cesium.Cartesian3();
        this._fwdPos = new window.Cesium.Cartesian3();
        this._bwdPos = new window.Cesium.Cartesian3();
        this.initMarkers(initialState);
    }

    initMarkers(startState) {
        const Cesium = window.Cesium;
        if (!Cesium || !this.viewer || this.viewer.isDestroyed()) return;

        const baseAlt = (startState.ellipAlt ?? ((startState.alt || 0) + 36.7)) + COURSE_ALT_OFFSET_M + 0.25;
        const initPos = Cesium.Cartesian3.fromDegrees(startState.lon, startState.lat, baseAlt);

        // 低レベル BillboardCollection を使用し、Entity再評価・遅延ゼロで直接座標更新
        this.billboards = this.viewer.scene.primitives.add(
            new Cesium.BillboardCollection({ scene: this.viewer.scene })
        );

        this.riderBillboard = this.billboards.add({
            position: initPos,
            image: createMarkerDataUrl('#06b6d4', 56),
            width: 24,
            height: 24,
            disableDepthTestDistance: Number.POSITIVE_INFINITY
        });

        this.fwdBillboard = this.billboards.add({
            show: false,
            position: initPos,
            image: createMarkerDataUrl('#ef4444', 44, 'F'),
            width: 20,
            height: 20,
            disableDepthTestDistance: Number.POSITIVE_INFINITY
        });

        this.bwdBillboard = this.billboards.add({
            show: false,
            position: initPos,
            image: createMarkerDataUrl('#facc15', 44, 'B'),
            width: 20,
            height: 20,
            disableDepthTestDistance: Number.POSITIVE_INFINITY
        });
    }

    getAllEntities() {
        return [this.billboards, ...this.routeEntities].filter(Boolean);
    }

    /**
     * course.interpolatedPoints の確定 ellipAlt + 2.0m を使って 3D ネオンリボンを描画
     */
    renderCourse(course) {
        const Cesium = window.Cesium;
        if (!Cesium || !this.viewer || this.viewer.isDestroyed() || !course) return;

        for (const ent of this.routeEntities) {
            this.viewer.entities.remove(ent);
        }
        this.routeEntities = [];

        const pts = course.interpolatedPoints || [];
        if (pts.length < 2) return;

        // 約 4m 未満の冗長点を間引き（始点・終点は必ず保持）
        const flatRibbon = [];
        const flatGlow = [];
        let prevLon = null;
        let prevLat = null;
        for (let i = 0; i < pts.length; i++) {
            const p = pts[i];
            const isEdge = i === 0 || i === pts.length - 1;
            if (!isEdge && prevLon !== null && Math.abs(p.lon - prevLon) < 3.5e-5 && Math.abs(p.lat - prevLat) < 3.5e-5) {
                continue;
            }
            const courseAlt = p.ellipAlt + COURSE_ALT_OFFSET_M;
            flatRibbon.push(p.lon, p.lat, courseAlt);
            flatGlow.push(p.lon, p.lat, courseAlt + 0.12);
            prevLon = p.lon;
            prevLat = p.lat;
        }

        if (flatRibbon.length < 6) return;

        const ribbonPositions = Cesium.Cartesian3.fromDegreesArrayHeights(flatRibbon);
        const glowPositions = Cesium.Cartesian3.fromDegreesArrayHeights(flatGlow);

        // 1. 実寸 3.0m 幅の 3D 外帯（遠近法により手前が太く、遠くへ向かって自然に細くなる）
        const outerShape = [
            new Cesium.Cartesian2(-1.5, -0.05),
            new Cesium.Cartesian2(1.5, -0.05),
            new Cesium.Cartesian2(1.5, 0.05),
            new Cesium.Cartesian2(-1.5, 0.05)
        ];
        this.routeEntities.push(this.viewer.entities.add({
            polylineVolume: {
                positions: ribbonPositions,
                shape: outerShape,
                cornerType: Cesium.CornerType.ROUNDED,
                material: Cesium.Color.fromCssColorString('#06b6d4').withAlpha(0.72)
            }
        }));

        // 2. 実寸 0.8m 幅の 3D 光芯帯（こちらも実寸メートル幅で遠近法に完全追従）
        const coreShape = [
            new Cesium.Cartesian2(-0.4, -0.04),
            new Cesium.Cartesian2(0.4, -0.04),
            new Cesium.Cartesian2(0.4, 0.08),
            new Cesium.Cartesian2(-0.4, 0.08)
        ];
        this.routeEntities.push(this.viewer.entities.add({
            polylineVolume: {
                positions: ribbonPositions,
                shape: coreShape,
                cornerType: Cesium.CornerType.ROUNDED,
                material: Cesium.Color.fromCssColorString('#e0f2fe').withAlpha(0.92)
            }
        }));

        // 3. 建物・地形の後ろに隠れた区間のみ、透明度を高めた薄い実線でゴースト表示
        this.routeEntities.push(this.viewer.entities.add({
            polyline: {
                positions: glowPositions,
                width: 2.5,
                clampToGround: false,
                material: Cesium.Color.TRANSPARENT,
                depthFailMaterial: Cesium.Color.fromCssColorString('#38bdf8').withAlpha(0.18)
            }
        }));
    }

    setMarkerVisibility(visibility) {
        Object.assign(this.markerVisible, visibility);
    }

    /**
     * 走行点（ライダー）および前後注視点マーカーを 3D コースリボンの直上へ直接更新（GC・遅延ゼロ）
     */
    syncMarkers(state) {
        const Cesium = window.Cesium;
        if (!state || !Cesium || !this.viewer || this.viewer.isDestroyed()) return;

        if (this.riderBillboard) {
            const alt = state.ellipAlt + COURSE_ALT_OFFSET_M + 0.25;
            this.riderBillboard.position = Cesium.Cartesian3.fromDegrees(
                state.lon, state.lat, alt, Cesium.Ellipsoid.WGS84, this._riderPos
            );
        }
        if (this.fwdBillboard) {
            const visible = !!(state.fwdPoint && this.markerVisible.fwd);
            this.fwdBillboard.show = visible;
            if (visible) {
                const alt = (state.fwdPoint.ellipAlt ?? state.ellipAlt) + COURSE_ALT_OFFSET_M + 0.25;
                this.fwdBillboard.position = Cesium.Cartesian3.fromDegrees(
                    state.fwdPoint.lon, state.fwdPoint.lat, alt, Cesium.Ellipsoid.WGS84, this._fwdPos
                );
            }
        }
        if (this.bwdBillboard) {
            const visible = !!(state.bwdPoint && this.markerVisible.bwd);
            this.bwdBillboard.show = visible;
            if (visible) {
                const alt = (state.bwdPoint.ellipAlt ?? state.ellipAlt) + COURSE_ALT_OFFSET_M + 0.25;
                this.bwdBillboard.position = Cesium.Cartesian3.fromDegrees(
                    state.bwdPoint.lon, state.bwdPoint.lat, alt, Cesium.Ellipsoid.WGS84, this._bwdPos
                );
            }
        }
    }
}
