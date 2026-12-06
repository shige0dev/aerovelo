/**
 * GeoCourseManager
 * Preserves original GPX elevations (gpxAlt) without overwriting them,
 * stores Tile API corrected elevations separately (tileEllipAlts + tileOffset),
 * and lets the user switch seamlessly between 'gpx' (raw GPX slope/load) and 'tile' (3D corrected).
 */

import { clamp, lerp, haversineDistance, calcBearing } from './utils.js';
import { fetchOsmStructures } from './osm-structures.js';
import { JAPAN_GEOID_OFFSET, linearizeStructures } from './elevation-pipeline.js';

export const DEFAULT_LAKE_ROUTE = [
    { lon: 138.5830, lat: 35.4740, alt: 902 },
    { lon: 138.5885, lat: 35.4785, alt: 905 },
    { lon: 138.5950, lat: 35.4815, alt: 908 },
    { lon: 138.6015, lat: 35.4800, alt: 914 },
    { lon: 138.6070, lat: 35.4755, alt: 922 },
    { lon: 138.6095, lat: 35.4690, alt: 918 },
    { lon: 138.6065, lat: 35.4625, alt: 912 },
    { lon: 138.5990, lat: 35.4590, alt: 907 },
    { lon: 138.5910, lat: 35.4600, alt: 904 },
    { lon: 138.5845, lat: 35.4645, alt: 903 },
    { lon: 138.5815, lat: 35.4700, alt: 902 },
    { lon: 138.5830, lat: 35.4740, alt: 902 }
];

export class GeoCourseManager {
    constructor(waypoints = DEFAULT_LAKE_ROUTE, name = 'コース', elevationMode = 'gpx') {
        this.name = name;
        this.rawWaypoints = waypoints;
        this.structureRanges = [];
        this.motorwayCrossings = [];
        this.osmStructuresChecked = false;
        this.osmStatus = 'pending';
        this.osmSource = '';
        this.interpolatedPoints = [];
        this.totalDistance = 0;
        this.cumDistances = [];

        // 非破壊の2系統高度管理:
        //   gpxAlt: 入力GPXそのまま（不変・トレーナー負荷用オプション）
        //   tileEllipAlts: Google 3D Tiles 補正高度（3Dコース表示・標高グラフに常時使用）
        this.slopeSource = elevationMode === 'gpx' ? 'gpx' : 'tile';
        this.tileEllipAlts = null;
        this.tileOffset = JAPAN_GEOID_OFFSET;
        this.isTileSynced = false;

        this.initInterpolation();
    }

    /**
     * OpenStreetMap から橋・トンネル区間を取得する（入力 GPX の gpxAlt には一切触れない）
     */
    async loadOsmStructures() {
        if (this.osmStructuresChecked) return true;
        this.osmStructuresChecked = true;
        const res = await fetchOsmStructures(this.interpolatedPoints);
        if (!res) {
            this.osmStructuresChecked = false;
            this.osmStatus = 'error';
            return false;
        }
        this.osmStatus = 'ok';
        this.osmSource = res.source || 'OSM API v0.6';
        this.structureRanges = GeoCourseManager.mergeStructureRanges(res.ranges || []);
        this.motorwayCrossings = res.motorwayCrossings || [];

        if (this.tileEllipAlts) {
            linearizeStructures(this.interpolatedPoints, this.tileEllipAlts, this.structureRanges, this.totalDistance, 30);
            this.applyActiveElevationMode();
        }
        return true;
    }

    /**
     * elevation-pipeline.js で算出した Tile API 補正高度と定数オフセットを別枠で保存
     */
    applyTileElevations({ tileEllipAlts, tileOffset } = {}) {
        if (typeof tileOffset === 'number' && !isNaN(tileOffset)) {
            this.tileOffset = tileOffset;
        }
        if (tileEllipAlts && tileEllipAlts.length === this.interpolatedPoints.length) {
            this.tileEllipAlts = Float64Array.from(tileEllipAlts);
            this.isTileSynced = true;
        }
        this.applyActiveElevationMode();
    }

    /**
     * トレーナー負荷・勾配の算出元を切替 ('tile': 3D補正勾配 / 'gpx': 元GPX実測勾配)
     * ※ 3Dコース表示・標高グラフは常に3D補正後のまま維持
     */
    setSlopeSource(mode) {
        this.slopeSource = mode === 'gpx' ? 'gpx' : 'tile';
    }

    /**
     * 3D表示・標高グラフ用の高度を反映（常に3D Tile補正後を優先、未取得時のみGPX仮高度）
     */
    applyActiveElevationMode() {
        const pts = this.interpolatedPoints;
        for (let i = 0; i < pts.length; i++) {
            const p = pts[i];
            if (this.tileEllipAlts) {
                p.ellipAlt = this.tileEllipAlts[i];
                p.alt = p.ellipAlt - JAPAN_GEOID_OFFSET;
            } else {
                p.alt = p.gpxAlt;
                p.ellipAlt = p.gpxAlt + this.tileOffset;
            }
        }
    }

    static mergeStructureRanges(ranges) {
        const valid = (ranges || []).filter((r) => r && r.d1 > r.d0);
        if (!valid.length) return [];
        valid.sort((a, b) => a.d0 - b.d0 || a.d1 - b.d1);
        const merged = [{ ...valid[0] }];
        for (let i = 1; i < valid.length; i++) {
            const cur = valid[i];
            const prev = merged[merged.length - 1];
            const maxLen = cur.type === 'bridge' ? 1500 : 5000;
            const candidateEnd = Math.max(prev.d1, cur.d1);
            if (cur.type === prev.type && cur.d0 <= prev.d1 + 60 && (candidateEnd - prev.d0) <= maxLen) {
                prev.d1 = candidateEnd;
                if (!prev.name && cur.name) prev.name = cur.name;
            } else {
                merged.push({ ...cur });
            }
        }
        return merged;
    }

    getStructureSummary() {
        const bridges = (this.structureRanges || []).filter((r) => r.type === 'bridge');
        const tunnels = (this.structureRanges || []).filter((r) => r.type === 'tunnel');
        return {
            bridges,
            tunnels,
            bridgeCount: bridges.length,
            tunnelCount: tunnels.length,
            osmStatus: this.osmStatus,
            osmSource: this.osmSource
        };
    }

    initInterpolation() {
        this.cumDistances = [0];
        let total = 0;
        for (let i = 0; i < this.rawWaypoints.length - 1; i++) {
            const p1 = this.rawWaypoints[i], p2 = this.rawWaypoints[i + 1];
            total += haversineDistance(p1.lon, p1.lat, p2.lon, p2.lat);
            this.cumDistances.push(total);
        }
        this.totalDistance = total;
        this.structureRanges = [];

        const SAMPLES = Math.min(4000, Math.max(1000, Math.round(total / 5)));
        const pts = [];
        let segIdx = 0;

        for (let i = 0; i <= SAMPLES; i++) {
            const targetDist = (i / SAMPLES) * total;
            while (segIdx < this.cumDistances.length - 2 && targetDist > this.cumDistances[segIdx + 1]) {
                segIdx++;
            }
            const d0 = this.cumDistances[segIdx], d1 = this.cumDistances[segIdx + 1];
            const r = d1 > d0 ? (targetDist - d0) / (d1 - d0) : 0;
            const p0 = this.rawWaypoints[segIdx], p1 = this.rawWaypoints[segIdx + 1];
            const gpxAlt = lerp(p0.alt, p1.alt, r);
            pts.push({
                dist: targetDist,
                lon: lerp(p0.lon, p1.lon, r),
                lat: lerp(p0.lat, p1.lat, r),
                gpxAlt,
                alt: gpxAlt,
                ellipAlt: gpxAlt + this.tileOffset
            });
        }

        this.interpolatedPoints = pts;
        this.rawWaypoints = null;
        this.applyActiveElevationMode();
    }

    /**
     * 指定距離の補間点（lon, lat, alt, ellipAlt）を取得
     */
    sampleAtDist(targetDist) {
        const clampedDist = clamp(targetDist, 0, this.totalDistance);
        const pts = this.interpolatedPoints;
        const sampleCount = pts.length - 1;
        if (sampleCount <= 0) {
            const p = pts[0] || { dist: 0, lon: 0, lat: 0, gpxAlt: 0, alt: 0, ellipAlt: JAPAN_GEOID_OFFSET };
            return { ...p };
        }
        const exactIdx = (clampedDist / (this.totalDistance || 1)) * sampleCount;
        const idx = clamp(Math.floor(exactIdx), 0, sampleCount - 1);
        const r = exactIdx - idx;
        const pA = pts[idx], pB = pts[idx + 1];

        return {
            dist: clampedDist,
            lon: lerp(pA.lon, pB.lon, r),
            lat: lerp(pA.lat, pB.lat, r),
            gpxAlt: lerp(pA.gpxAlt, pB.gpxAlt, r),
            alt: lerp(pA.alt, pB.alt, r),
            ellipAlt: lerp(pA.ellipAlt, pB.ellipAlt, r)
        };
    }

    /**
     * 指定距離地点における勾配（%・トレーナー負荷用）を算出
     * - 'gpx' オプション: 入力GPX原本 (gpxAlt) からそのまま勾配を算出（サイコン実測傾斜を忠実に負荷へ反映）
     * - 'tile' (標準): 3D Tile 補正高度（橋・トンネルは前後30m直線勾配）から算出
     */
    getSlopeAtDist(targetDist) {
        const clampedDist = clamp(targetDist, 0, this.totalDistance);
        const useGpx = this.slopeSource === 'gpx';

        if (!useGpx) {
            const struct = this.getStructureAtDist(clampedDist);
            if (struct && (struct.extD1 ?? struct.d1) - (struct.extD0 ?? struct.d0) > 2) {
                const d0 = struct.extD0 ?? struct.d0;
                const d1 = struct.extD1 ?? struct.d1;
                const s0 = this.sampleAtDist(d0);
                const s1 = this.sampleAtDist(d1);
                return Math.round(((s1.alt - s0.alt) / (d1 - d0)) * 1000) / 10;
            }
        }

        const key = useGpx ? 'gpxAlt' : 'alt';
        const d = clampedDist;
        const num =
            1.0 * (this.sampleAtDist(d + 30)[key]  - this.sampleAtDist(d - 30)[key]) +
            2.0 * (this.sampleAtDist(d + 60)[key]  - this.sampleAtDist(d - 60)[key]) +
            3.0 * (this.sampleAtDist(d + 90)[key]  - this.sampleAtDist(d - 90)[key]) +
            4.0 * (this.sampleAtDist(d + 120)[key] - this.sampleAtDist(d - 120)[key]) +
            5.0 * (this.sampleAtDist(d + 150)[key] - this.sampleAtDist(d - 150)[key]);

        return Math.round((num / 33.0) * 10) / 10;
    }

    getStateAtProgress(progress, speedKmh = 25, fwdMult = 2.0, bwdMult = 1.0) {
        const u = clamp(progress, 0, 1);
        const dist = u * this.totalDistance;
        const cur = this.sampleAtDist(dist);

        const v = Math.max(1, speedKmh);
        const fwdDist = v * Math.max(0, fwdMult);
        const bwdDist = v * Math.max(0, bwdMult);

        const p0 = bwdDist === 0 ? cur : this.sampleAtDist(dist - bwdDist);
        const p1 = fwdDist === 0 ? cur : this.sampleAtDist(dist + fwdDist);
        let b0 = p0, b1 = p1;

        if (b1.dist <= b0.dist) {
            const span = Math.max(1, fwdDist || bwdDist);
            b0 = this.sampleAtDist(Math.max(0, dist - span * 0.5));
            b1 = this.sampleAtDist(Math.min(this.totalDistance, b0.dist + span));
        }

        return {
            u,
            distance: dist,
            lon: cur.lon,
            lat: cur.lat,
            alt: cur.alt,
            ellipAlt: cur.ellipAlt,
            bearing: calcBearing(b0.lon, b0.lat, b1.lon, b1.lat),
            slope: this.getSlopeAtDist(dist),
            structure: this.getStructureAtDist(dist),
            fwdPoint: { lon: p1.lon, lat: p1.lat, ellipAlt: p1.ellipAlt },
            bwdPoint: { lon: p0.lon, lat: p0.lat, ellipAlt: p0.ellipAlt }
        };
    }

    getStructureAtDist(dist) {
        const ranges = this.structureRanges;
        if (!ranges || !ranges.length) return null;
        for (const r of ranges) {
            const d0 = r.extD0 ?? r.d0;
            const d1 = r.extD1 ?? r.d1;
            if (dist >= d0 && dist <= d1) return r;
        }
        return null;
    }
}
