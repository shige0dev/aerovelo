/**
 * RouteRenderer
 * Pure presentation layer for the 3D neon course ribbon (+2.0m above smoothed ground)
 * and rider / look-target markers. Performs zero elevation recalculation.
 */

export const COURSE_ALT_OFFSET_M = 2.0;

// 軽負荷スライディングウィンドウ設定: 後方 500m 〜 前方 2.5km を描画し、前方残りが 2.0km 未満で約 500m ごとに再構築
const WINDOW_BACK_M = 500;
const WINDOW_AHEAD_M = 2500;
const MIN_AHEAD_M = 2000;
const MIN_BACK_M = 150;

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
        this.routePrimitives = [];
        this.renderedCourse = null;
        this.renderedStartDist = 0;
        this.renderedEndDist = 0;
        this.isFullCourseRendered = false;
        this.markerVisible = { fwd: false, bwd: false };
        this.billboards = null;
        this.riderBillboard = null;
        this.fwdBillboard = null;
        this.bwdBillboard = null;
        const Cesium = window.Cesium;
        this._riderPos = Cesium ? new Cesium.Cartesian3() : null;
        this._fwdPos = Cesium ? new Cesium.Cartesian3() : null;
        this._bwdPos = Cesium ? new Cesium.Cartesian3() : null;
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
        return [this.billboards, ...this.routeEntities, ...this.routePrimitives].filter(Boolean);
    }

    /**
     * ねじれ・法線反転による黒い歪みメッシュが一切起きない平坦 3D リボン GeometryInstance を生成
     */
    createFlatRibbonInstance(centers, widthMeters, color) {
        const Cesium = window.Cesium;
        const n = centers.length;
        if (n < 2) return null;

        const halfW = widthMeters * 0.5;
        const positions = new Float64Array(n * 2 * 3);
        const indices = n * 2 > 65535 ? new Uint32Array((n - 1) * 6) : new Uint16Array((n - 1) * 6);

        const up = new Cesium.Cartesian3();
        const fwd = new Cesium.Cartesian3();
        const right = new Cesium.Cartesian3();
        const leftPt = new Cesium.Cartesian3();
        const rightPt = new Cesium.Cartesian3();

        for (let i = 0; i < n; i++) {
            const c = centers[i];
            Cesium.Cartesian3.normalize(c, up);

            const prev = centers[Math.max(0, i - 1)];
            const next = centers[Math.min(n - 1, i + 1)];
            Cesium.Cartesian3.subtract(next, prev, fwd);
            if (Cesium.Cartesian3.magnitudeSquared(fwd) < 1e-6) {
                Cesium.Cartesian3.clone(Cesium.Cartesian3.UNIT_X, fwd);
            } else {
                Cesium.Cartesian3.normalize(fwd, fwd);
            }

            Cesium.Cartesian3.cross(fwd, up, right);
            if (Cesium.Cartesian3.magnitudeSquared(right) < 1e-6) {
                Cesium.Cartesian3.clone(Cesium.Cartesian3.UNIT_Y, right);
            } else {
                Cesium.Cartesian3.normalize(right, right);
            }

            Cesium.Cartesian3.multiplyByScalar(right, halfW, rightPt);
            Cesium.Cartesian3.subtract(c, rightPt, leftPt);
            Cesium.Cartesian3.add(c, rightPt, rightPt);

            const base = i * 6;
            positions[base]     = leftPt.x;
            positions[base + 1] = leftPt.y;
            positions[base + 2] = leftPt.z;
            positions[base + 3] = rightPt.x;
            positions[base + 4] = rightPt.y;
            positions[base + 5] = rightPt.z;
        }

        for (let i = 0; i < n - 1; i++) {
            const v = i * 2;
            const idx = i * 6;
            indices[idx]     = v;
            indices[idx + 1] = v + 1;
            indices[idx + 2] = v + 3;
            indices[idx + 3] = v;
            indices[idx + 4] = v + 3;
            indices[idx + 5] = v + 2;
        }

        const geometry = new Cesium.Geometry({
            attributes: {
                position: new Cesium.GeometryAttribute({
                    componentDatatype: Cesium.ComponentDatatype.DOUBLE,
                    componentsPerAttribute: 3,
                    values: positions
                })
            },
            indices,
            primitiveType: Cesium.PrimitiveType.TRIANGLES,
            boundingSphere: Cesium.BoundingSphere.fromVertices(positions)
        });

        return new Cesium.GeometryInstance({
            geometry,
            attributes: {
                color: Cesium.ColorGeometryInstanceAttribute.fromColor(color)
            }
        });
    }

    /**
     * 現在距離が描画済みウィンドウの前方 2.0km / 後方 150m バッファを出た場合のみ再構築（通常走行中は負荷ゼロ）
     */
    ensureWindowForDistance(course, dist) {
        if (!course) return;
        if (this.renderedCourse !== course) {
            this.renderCourse(course, dist);
            return;
        }
        if (this.isFullCourseRendered) return;

        const total = course.totalDistance || 0;
        const needBackward = dist < this.renderedStartDist + MIN_BACK_M && this.renderedStartDist > 0;
        const needForward = dist > this.renderedEndDist - MIN_AHEAD_M && this.renderedEndDist < total;
        if (needBackward || needForward) {
            this.renderCourse(course, dist);
        }
    }

    /**
     * course.interpolatedPoints の確定 ellipAlt + 2.0m を使って現在地周辺の 3D ネオンリボンを描画
     */
    renderCourse(course, centerDist = 0) {
        const Cesium = window.Cesium;
        if (!Cesium || !this.viewer || this.viewer.isDestroyed() || !course) return;

        for (const ent of this.routeEntities) {
            this.viewer.entities.remove(ent);
        }
        this.routeEntities = [];

        for (const prim of this.routePrimitives) {
            this.viewer.scene.primitives.remove(prim);
        }
        this.routePrimitives = [];

        const pts = course.interpolatedPoints || [];
        if (pts.length < 2) return;

        const total = course.totalDistance || pts[pts.length - 1].dist || 0;
        const isFull = total <= (WINDOW_BACK_M + WINDOW_AHEAD_M);
        const startDist = isFull ? 0 : Math.max(0, centerDist - WINDOW_BACK_M);
        const endDist = isFull ? total : Math.min(total, centerDist + WINDOW_AHEAD_M);

        this.renderedCourse = course;
        this.renderedStartDist = startDist;
        this.renderedEndDist = endDist;
        this.isFullCourseRendered = isFull;

        // ウィンドウ範囲を抽出（前後の境界点を1点ずつ含めて途切れを防止）
        let slicePts = pts;
        if (!isFull) {
            let i0 = 0;
            let i1 = pts.length - 1;
            for (let i = 0; i < pts.length; i++) {
                if (pts[i].dist <= startDist) i0 = i;
                if (pts[i].dist >= endDist) { i1 = i; break; }
            }
            if (i1 <= i0) i1 = Math.min(pts.length - 1, i0 + 1);
            slicePts = pts.slice(i0, i1 + 1);
        }
        if (slicePts.length < 2) return;

        // 約 5m 未満の冗長点を間引き（始点・終点は必ず保持）
        const flatAura = [];
        const flatBody = [];
        const flatGlow = [];
        let prevLon = null;
        let prevLat = null;
        for (let i = 0; i < slicePts.length; i++) {
            const p = slicePts[i];
            const isEdge = i === 0 || i === slicePts.length - 1;
            if (!isEdge && prevLon !== null && Math.abs(p.lon - prevLon) < 4.5e-5 && Math.abs(p.lat - prevLat) < 4.5e-5) {
                continue;
            }
            const courseAlt = p.ellipAlt + COURSE_ALT_OFFSET_M;
            flatAura.push(p.lon, p.lat, courseAlt);
            flatBody.push(p.lon, p.lat, courseAlt + 0.06);
            flatGlow.push(p.lon, p.lat, courseAlt + 0.14);
            prevLon = p.lon;
            prevLat = p.lat;
        }

        if (flatAura.length < 6) return;

        const auraPositions = Cesium.Cartesian3.fromDegreesArrayHeights(flatAura);
        const bodyPositions = Cesium.Cartesian3.fromDegreesArrayHeights(flatBody);
        const glowPositions = Cesium.Cartesian3.fromDegreesArrayHeights(flatGlow);

        // 1. 実寸 3.4m 外帯 + 1.4m 本帯を 1 つの Primitive に統合してドローコールを削減
        const instances = [
            this.createFlatRibbonInstance(auraPositions, 3.4, Cesium.Color.fromCssColorString('#00f0ff').withAlpha(0.32)),
            this.createFlatRibbonInstance(bodyPositions, 1.4, Cesium.Color.fromCssColorString('#00e5ff').withAlpha(0.85))
        ].filter(Boolean);

        if (instances.length) {
            const ribbonPrim = new Cesium.Primitive({
                geometryInstances: instances,
                appearance: new Cesium.PerInstanceColorAppearance({
                    flat: true,
                    translucent: true,
                    closed: false,
                    renderState: {
                        cull: { enabled: false }
                    }
                }),
                asynchronous: false
            });
            this.viewer.scene.primitives.add(ribbonPrim);
            this.routePrimitives.push(ribbonPrim);
        }

        // 3. 自己発光ネオングロー芯線（建物裏は自然遮蔽）
        this.routeEntities.push(this.viewer.entities.add({
            polyline: {
                positions: glowPositions,
                width: 9,
                clampToGround: false,
                material: new Cesium.PolylineGlowMaterialProperty({
                    glowPower: 0.35,
                    taperPower: 1.0,
                    color: Cesium.Color.fromCssColorString('#00f0ff')
                })
            }
        }));

        // 4. 純白ハイライト芯（ネオン管の中心の白い輝き）
        this.routeEntities.push(this.viewer.entities.add({
            polyline: {
                positions: glowPositions,
                width: 2.5,
                clampToGround: false,
                material: Cesium.Color.WHITE.withAlpha(0.95)
            }
        }));

        // 5. 建物・地形の後ろに隠れた区間のみ、透明度を高めた薄い実線でゴースト表示
        this.routeEntities.push(this.viewer.entities.add({
            polyline: {
                positions: glowPositions,
                width: 2.5,
                clampToGround: false,
                material: Cesium.Color.TRANSPARENT,
                depthFailMaterial: Cesium.Color.fromCssColorString('#00e5ff').withAlpha(0.18)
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
