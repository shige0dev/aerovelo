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
        r.alt0 = a0 - JAPAN_GEOID_OFFSET;
        r.alt1 = a1 - JAPAN_GEOID_OFFSET;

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
 * Google Photorealistic 3D Tiles からコース全体の地盤高度（楕円体高）を算出する単一パイプライン
 * @returns {Promise<Float64Array|null>} points と同じ長さの確定地盤楕円体高配列（未取得時は null）
 */
export async function computeTileElevations({ viewer, points, structureRanges = [], totalDistance = 0, excludeEntities = [] }) {
    const Cesium = window.Cesium;
    if (!Cesium || !viewer || viewer.isDestroyed() || !points || points.length < 2) return null;

    const n = points.length;
    // 約 35m 刻み（最大 120 点）でサンプリングし、表示用タイルの帯域を圧迫せず高速に実測
    const step = Math.max(1, Math.ceil(n / 120));
    const keyIndices = [];
    for (let i = 0; i < n; i += step) keyIndices.push(i);
    if (keyIndices[keyIndices.length - 1] !== n - 1) keyIndices.push(n - 1);

    const cartos = keyIndices.map((idx) => Cesium.Cartographic.fromDegrees(points[idx].lon, points[idx].lat));
    let sampledHeights = new Array(keyIndices.length).fill(null);

    // 1. 最詳細タイルからの非同期サンプリングを試行（失敗時は同期 sampleHeight へフォールバック）
    try {
        if (typeof viewer.scene.sampleHeightMostDetailed === 'function') {
            const updated = await viewer.scene.sampleHeightMostDetailed(cartos, excludeEntities);
            if (!viewer || viewer.isDestroyed()) return null;
            for (let k = 0; k < updated.length; k++) {
                const h = updated[k]?.height;
                if (typeof h === 'number' && !isNaN(h) && h > -500 && h < 9000) {
                    sampledHeights[k] = h;
                }
            }
        }
    } catch (err) {
        console.warn('sampleHeightMostDetailed fallback:', err);
    }

    // 未取得点があれば同期 sampleHeight で補完
    for (let k = 0; k < keyIndices.length; k++) {
        if (sampledHeights[k] !== null) continue;
        try {
            const h = viewer.scene.sampleHeight(cartos[k], excludeEntities);
            if (typeof h === 'number' && !isNaN(h) && h > -500 && h < 9000) {
                sampledHeights[k] = h;
            }
        } catch {}
    }

    // 有効サンプルが 2 点未満ならまだ 3D タイル未ロード
    const validKeyIdx = [];
    for (let k = 0; k < sampledHeights.length; k++) {
        if (sampledHeights[k] !== null) validKeyIdx.push(k);
    }
    if (validKeyIdx.length < 2) return null;

    // 欠損キーポイントを前後の有効サンプルから線形補間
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

    // 2. ビル屋上・街路樹のスパイクを除去
    const cleanedKeyAlts = suppressSurfaceSpikes(keyDists, keyAlts, 40, 2.5);

    // 3. 全コース点列へ線形展開
    const rawAlts = new Float64Array(n);
    let seg = 0;
    for (let i = 0; i < n; i++) {
        while (seg < keyIndices.length - 2 && keyIndices[seg + 1] < i) seg++;
        const i0 = keyIndices[seg];
        const i1 = keyIndices[seg + 1];
        const t = i1 > i0 ? clamp((i - i0) / (i1 - i0), 0, 1) : 0;
        rawAlts[i] = cleanedKeyAlts[seg] + (cleanedKeyAlts[seg + 1] - cleanedKeyAlts[seg]) * t;
    }

    // 4. 全幅 100m（前後 50m）移動平均で局所凹凸を平滑化
    const smoothAlts = smoothMovingAverage(points, rawAlts, 50);

    // 5. ブリッジ・トンネル認識区間の前後 30m を直線で結ぶ
    linearizeStructures(points, smoothAlts, structureRanges, totalDistance, 30);

    // 6. 入力 GPX 原本高度 (gpxAlt) と 3D Tiles 路面高度の定数オフセット (ジオイド高 + 気圧ズレ) を中央値で算出
    const diffs = [];
    for (let i = 0; i < n; i += Math.max(1, Math.floor(n / 200))) {
        const gpx = points[i].gpxAlt ?? points[i].alt ?? 0;
        diffs.push(smoothAlts[i] - gpx);
    }
    diffs.sort((a, b) => a - b);
    const tileOffset = diffs.length ? diffs[Math.floor(diffs.length * 0.5)] : JAPAN_GEOID_OFFSET;

    return { tileEllipAlts: smoothAlts, tileOffset };
}
