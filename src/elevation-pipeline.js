/**
 * Elevation Pipeline (Single Source of Truth)
 * Derives all course elevations strictly from Google Photorealistic 3D Tiles (Tile API):
 *   1. Sample raw ellipsoid heights from Cesium 3D Tiles (sampleHeightMostDetailed / sampleHeight)
 *   2. Remove building roof / street tree spikes via local lower-envelope filter
 *   3. Smooth local undulations with a 100m moving average (±50m)
 *   4. Linearize OSM bridge & tunnel sections between endpoints extended ±30m outward
 */

import { clamp } from './utils.js';

export const JAPAN_GEOID_OFFSET = 36.7;

/**
 * ビル屋上・街路樹による局所的な急上昇スパイクを除去（前後 ±40m の下位 20% 路面高を基準にクランプ）
 */
function suppressSurfaceSpikes(dists, heights, halfWindowM = 40, spikeThresholdM = 2.5) {
    const n = heights.length;
    const cleaned = Float64Array.from(heights);
    const localVals = [];

    for (let i = 0; i < n; i++) {
        localVals.length = 0;
        const dc = dists[i];
        for (let j = i; j >= 0 && dc - dists[j] <= halfWindowM; j--) {
            localVals.push(heights[j]);
        }
        for (let j = i + 1; j < n && dists[j] - dc <= halfWindowM; j++) {
            localVals.push(heights[j]);
        }
        localVals.sort((a, b) => a - b);
        const floorAlt = localVals[Math.floor(localVals.length * 0.2)];
        if (heights[i] > floorAlt + spikeThresholdM) {
            cleaned[i] = floorAlt;
        }
    }
    return cleaned;
}

/**
 * 全幅 100m（前後 50m）の移動平均で局所凹凸を平滑化
 */
export function smoothMovingAverage(points, alts, halfWindowMeters = 50) {
    const n = points.length;
    const out = new Float64Array(n);
    for (let i = 0; i < n; i++) {
        const dc = points[i].dist || 0;
        let sum = alts[i];
        let cnt = 1;
        for (let j = i - 1; j >= 0 && dc - (points[j].dist || 0) <= halfWindowMeters; j--) {
            sum += alts[j];
            cnt++;
        }
        for (let j = i + 1; j < n && (points[j].dist || 0) - dc <= halfWindowMeters; j++) {
            sum += alts[j];
            cnt++;
        }
        out[i] = sum / cnt;
    }
    return out;
}

/**
 * OSM 橋・トンネル区間の前後 30m 伸ばした両端を直線で結ぶ
 */
export function linearizeStructures(points, alts, structureRanges = [], totalDistance = 0, offsetMeters = 30) {
    if (!structureRanges.length || !points.length) return;
    const n = points.length;
    const orig = Float64Array.from(alts);

    const findNearestIdx = (targetD) => {
        let best = 0;
        let bestDiff = Infinity;
        for (let i = 0; i < n; i++) {
            const diff = Math.abs((points[i].dist || 0) - targetD);
            if (diff < bestDiff) {
                bestDiff = diff;
                best = i;
            }
        }
        return best;
    };

    for (const r of structureRanges) {
        const maxAllowedLen = r.type === 'bridge' ? 1500 : 5000;
        if ((r.d1 - r.d0) > maxAllowedLen || (totalDistance > 0 && (r.d1 - r.d0) > totalDistance * 0.25)) {
            continue;
        }
        const extD0 = Math.max(0, r.d0 - offsetMeters);
        const extD1 = Math.min(totalDistance || points[n - 1].dist || 0, r.d1 + offsetMeters);
        if (extD1 <= extD0) continue;

        const idx0 = findNearestIdx(extD0);
        const idx1 = findNearestIdx(extD1);
        const a0 = orig[idx0];
        const a1 = orig[idx1];

        r.extD0 = extD0;
        r.extD1 = extD1;

        for (let i = 0; i < n; i++) {
            const d = points[i].dist || 0;
            if (d >= extD0 && d <= extD1) {
                const t = clamp((d - extD0) / (extD1 - extD0), 0, 1);
                alts[i] = a0 + (a1 - a0) * t;
            }
        }
    }
}

/**
 * 往路・復路で同じ道路（平面距離 20m 以内・コース距離 100m 以上離れた点）を通過する箇所の高度を
 * より低い路面側へ統一し、往復コースでの高さズレを解消する (O(N) 空間グリッド)
 */
function alignRoundTripHeights(points, keyIndices, keyAlts, radiusM = 20) {
    const m = keyIndices.length;
    if (m < 4) return keyAlts;

    const lat0 = points[keyIndices[0]].lat;
    const kx = Math.cos((lat0 * Math.PI) / 180) * 111320;
    const ky = 110540;
    const cellSize = radiusM;
    const grid = new Map();

    const coords = new Array(m);
    for (let k = 0; k < m; k++) {
        const p = points[keyIndices[k]];
        const x = p.lon * kx;
        const y = p.lat * ky;
        const cx = Math.floor(x / cellSize);
        const cy = Math.floor(y / cellSize);
        coords[k] = { x, y, cx, cy, dist: p.dist || 0 };
        const key = `${cx},${cy}`;
        if (!grid.has(key)) grid.set(key, []);
        grid.get(key).push(k);
    }

    const rSq = radiusM * radiusM;
    const aligned = Float64Array.from(keyAlts);
    for (let k = 0; k < m; k++) {
        const a = coords[k];
        let minAlt = keyAlts[k];
        for (let dx = -1; dx <= 1; dx++) {
            for (let dy = -1; dy <= 1; dy++) {
                const bucket = grid.get(`${a.cx + dx},${a.cy + dy}`);
                if (!bucket) continue;
                for (const otherIdx of bucket) {
                    const b = coords[otherIdx];
                    if (Math.abs(a.dist - b.dist) < 100) continue;
                    const distSq = (a.x - b.x) ** 2 + (a.y - b.y) ** 2;
                    if (distSq <= rSq && keyAlts[otherIdx] < minAlt) {
                        minAlt = keyAlts[otherIdx];
                    }
                }
            }
        }
        aligned[k] = minAlt;
    }
    return aligned;
}

async function sampleBatchHeights(viewer, cartos, excludeEntities) {
    const Cesium = window.Cesium;
    const out = new Array(cartos.length).fill(null);
    if (!Cesium || !viewer || viewer.isDestroyed() || !cartos.length) return out;

    try {
        if (typeof viewer.scene.sampleHeightMostDetailed === 'function') {
            const updated = await viewer.scene.sampleHeightMostDetailed(cartos, excludeEntities);
            if (!viewer || viewer.isDestroyed()) return out;
            for (let k = 0; k < updated.length; k++) {
                const h = updated[k]?.height;
                if (typeof h === 'number' && !isNaN(h) && h > -500 && h < 9000) {
                    out[k] = h;
                }
            }
        }
    } catch (err) {
        console.warn('sampleHeightMostDetailed fallback:', err);
    }

    for (let k = 0; k < cartos.length; k++) {
        if (out[k] !== null) continue;
        try {
            const h = viewer.scene.sampleHeight(cartos[k], excludeEntities);
            if (typeof h === 'number' && !isNaN(h) && h > -500 && h < 9000) {
                out[k] = h;
            }
        } catch {}
    }
    return out;
}

function finalizeElevationProfile(points, keyIndices, sampledHeights, structureRanges, totalDistance) {
    const n = points.length;
    const validKeyIdx = [];
    for (let k = 0; k < sampledHeights.length; k++) {
        if (sampledHeights[k] !== null) validKeyIdx.push(k);
    }
    if (validKeyIdx.length < 2) return null;

    const keyDists = keyIndices.map((idx) => points[idx].dist || 0);
    const keyAlts = new Float64Array(keyIndices.length);
    for (let k = 0; k < keyIndices.length; k++) {
        if (sampledHeights[k] !== null) {
            keyAlts[k] = sampledHeights[k];
            continue;
        }
        let prev = -1;
        let next = -1;
        for (let v = 0; v < validKeyIdx.length; v++) {
            if (validKeyIdx[v] < k) prev = validKeyIdx[v];
            if (validKeyIdx[v] > k && next === -1) next = validKeyIdx[v];
        }
        if (prev !== -1 && next !== -1) {
            const span = Math.max(0.1, keyDists[next] - keyDists[prev]);
            const t = clamp((keyDists[k] - keyDists[prev]) / span, 0, 1);
            keyAlts[k] = sampledHeights[prev] + (sampledHeights[next] - sampledHeights[prev]) * t;
        } else {
            keyAlts[k] = prev !== -1 ? sampledHeights[prev] : sampledHeights[next];
        }
    }

    // スパイク除去（全幅150m） → 往復同地点の高度統一 → 全点展開 → 100m平均 → 橋前後30m直線化
    const despiked = suppressSurfaceSpikes(keyDists, keyAlts, 75, 2.0);
    const aligned = alignRoundTripHeights(points, keyIndices, despiked, 20);

    const rawAlts = new Float64Array(n);
    let seg = 0;
    for (let i = 0; i < n; i++) {
        while (seg < keyIndices.length - 2 && keyIndices[seg + 1] < i) seg++;
        const i0 = keyIndices[seg];
        const i1 = keyIndices[seg + 1];
        const t = i1 > i0 ? clamp((i - i0) / (i1 - i0), 0, 1) : 0;
        rawAlts[i] = aligned[seg] + (aligned[seg + 1] - aligned[seg]) * t;
    }

    const smoothAlts = smoothMovingAverage(points, rawAlts, 50);
    linearizeStructures(points, smoothAlts, structureRanges, totalDistance, 30);

    const diffs = [];
    for (let i = 0; i < n; i += Math.max(1, Math.floor(n / 200))) {
        const gpx = points[i].gpxAlt ?? points[i].alt ?? 0;
        diffs.push(smoothAlts[i] - gpx);
    }
    diffs.sort((a, b) => a - b);
    const tileOffset = diffs.length ? diffs[Math.floor(diffs.length * 0.5)] : JAPAN_GEOID_OFFSET;

    return { tileEllipAlts: smoothAlts, tileOffset };
}

/**
 * Google Photorealistic 3D Tiles からコース全体の地盤高度を 2 段階バッチで算出
 * 1. 現在地周辺 (±3km) を約 45m 間隔で最優先取得して即座に onUpdate 通知
 * 2. 残りの長距離区間はバックグラウンドで 100 点ずつ分割取得して全体を更新
 */
export async function computeTileElevations({
    viewer,
    points,
    structureRanges = [],
    motorwayCrossings = [],
    totalDistance = 0,
    centerDist = 0,
    excludeEntities = [],
    shouldCancel = () => false,
    onUpdate = null
}) {
    const Cesium = window.Cesium;
    if (!Cesium || !viewer || viewer.isDestroyed() || !points || points.length < 2) return null;

    const n = points.length;
    const total = totalDistance || points[n - 1].dist || 1;
    // 約 45m 間隔（最大 700 点）でキーポイントを作成
    const targetCount = clamp(Math.ceil(total / 45), 60, 700);
    const step = Math.max(1, Math.floor(n / targetCount));
    const keyIndices = [];
    for (let i = 0; i < n; i += step) keyIndices.push(i);
    if (keyIndices[keyIndices.length - 1] !== n - 1) keyIndices.push(n - 1);

    const sampledHeights = new Array(keyIndices.length).fill(null);
    const isUnderMotorway = (d) => motorwayCrossings.some((r) => d >= r.d0 && d <= r.d1);

    // Stage 1: 現在地周辺 (±3km) を優先抽出（直交高速道路マスク区間は取得せず前後一般道から補間）
    const priorityBatch = [];
    const restBatch = [];
    for (let k = 0; k < keyIndices.length; k++) {
        const d = points[keyIndices[k]].dist || 0;
        if (isUnderMotorway(d)) continue;
        if (Math.abs(d - centerDist) <= 3000 || keyIndices.length <= 140) {
            priorityBatch.push(k);
        } else {
            restBatch.push(k);
        }
    }

    const fetchAndApplyBatch = async (batchIndices) => {
        if (!batchIndices.length || shouldCancel()) return false;
        const cartos = batchIndices.map((k) => {
            const p = points[keyIndices[k]];
            return Cesium.Cartographic.fromDegrees(p.lon, p.lat);
        });
        const heights = await sampleBatchHeights(viewer, cartos, excludeEntities);
        if (shouldCancel()) return false;
        for (let i = 0; i < batchIndices.length; i++) {
            if (heights[i] !== null) sampledHeights[batchIndices[i]] = heights[i];
        }
        return true;
    };

    if (!(await fetchAndApplyBatch(priorityBatch))) return null;
    let latestResult = finalizeElevationProfile(points, keyIndices, sampledHeights, structureRanges, totalDistance);
    if (latestResult) onUpdate?.(latestResult);

    // Stage 2: 残りの長距離区間を 100 点ずつバックグラウンド分割取得
    if (restBatch.length > 0 && !shouldCancel()) {
        const CHUNK_SIZE = 100;
        for (let offset = 0; offset < restBatch.length; offset += CHUNK_SIZE) {
            await new Promise((r) => setTimeout(r, 120));
            if (shouldCancel()) return latestResult;
            const chunk = restBatch.slice(offset, offset + CHUNK_SIZE);
            await fetchAndApplyBatch(chunk);
        }
        if (!shouldCancel()) {
            const fullResult = finalizeElevationProfile(points, keyIndices, sampledHeights, structureRanges, totalDistance);
            if (fullResult) {
                latestResult = fullResult;
                onUpdate?.(fullResult);
            }
        }
    }

    return latestResult;
}
