/**
 * Pure GPX & KML XML Parser
 * Extracts track/route waypoints, course name, and metadata without external dependencies.
 */

export class GPXParser {
    static parseAuto(text, fileName = '') {
        const lower = fileName.toLowerCase();
        if (lower.endsWith('.kml') || (!lower.endsWith('.gpx') && /<kml[\s>]/i.test(text))) {
            return this.parseKml(text);
        }
        return this.parse(text);
    }

    static parse(gpxText) {
        const xmlDoc = new DOMParser().parseFromString(gpxText, 'application/xml');
        let points = Array.from(xmlDoc.querySelectorAll('trkpt'));
        if (points.length === 0) points = Array.from(xmlDoc.querySelectorAll('rtept'));
        if (points.length === 0) {
            throw new Error('GPXファイル内に有効なポイント (<trkpt> または <rtept>) が見つかりませんでした。');
        }

        const waypoints = [];
        for (const pt of points) {
            const lat = parseFloat(pt.getAttribute('lat'));
            const lon = parseFloat(pt.getAttribute('lon'));
            const alt = parseFloat(pt.querySelector('ele')?.textContent);
            if (!isNaN(lat) && !isNaN(lon)) {
                waypoints.push({ lon, lat, alt: isNaN(alt) ? 0 : alt });
            }
        }

        if (waypoints.length < 2) {
            throw new Error('コース作成には最低2点以上の座標が必要です。');
        }

        const nameNode = xmlDoc.querySelector('trk > name') || xmlDoc.querySelector('gpx > metadata > name');
        const courseName = nameNode ? nameNode.textContent.trim() : 'カスタムコース';

        return { courseName, waypoints };
    }

    static parseKml(kmlText) {
        const xmlDoc = new DOMParser().parseFromString(kmlText, 'application/xml');
        const allElems = Array.from(xmlDoc.getElementsByTagName('*'));
        const waypoints = [];

        // 1. 標準 KML (<LineString><coordinates>lon,lat[,alt] ...</coordinates></LineString>)
        const lineStrings = allElems.filter((el) => el.localName === 'LineString');
        for (const ls of lineStrings) {
            const coordEl = Array.from(ls.getElementsByTagName('*')).find((el) => el.localName === 'coordinates');
            if (!coordEl) continue;
            const tokens = coordEl.textContent.trim().split(/\s+/);
            for (const tok of tokens) {
                const parts = tok.split(',');
                if (parts.length < 2) continue;
                const lon = parseFloat(parts[0]);
                const lat = parseFloat(parts[1]);
                const alt = parts.length >= 3 ? parseFloat(parts[2]) : 0;
                if (!isNaN(lat) && !isNaN(lon)) {
                    waypoints.push({ lon, lat, alt: isNaN(alt) ? 0 : alt });
                }
            }
        }

        // 2. Google Earth Track (<gx:Track><gx:coord>lon lat [alt]</gx:coord></gx:Track>)
        if (waypoints.length < 2) {
            const gxCoords = allElems.filter((el) => el.localName === 'coord');
            for (const c of gxCoords) {
                const parts = c.textContent.trim().split(/\s+/);
                if (parts.length < 2) continue;
                const lon = parseFloat(parts[0]);
                const lat = parseFloat(parts[1]);
                const alt = parts.length >= 3 ? parseFloat(parts[2]) : 0;
                if (!isNaN(lat) && !isNaN(lon)) {
                    waypoints.push({ lon, lat, alt: isNaN(alt) ? 0 : alt });
                }
            }
        }

        if (waypoints.length < 2) {
            const hasTour = allElems.some((el) => el.localName === 'Tour' || el.localName === 'FlyTo');
            if (hasTour) {
                throw new Error('KMLが「ツアー」形式です。Google Earth で「パス（線）」を作成して KML エクスポートしてください。');
            }
            throw new Error('KMLファイル内に有効なルート座標 (<LineString> / <gx:Track>) が見つかりませんでした。');
        }

        const placemarkName = allElems.find((el) => el.localName === 'Placemark')
            ?.getElementsByTagName('name')?.[0]?.textContent?.trim();
        const docName = allElems.find((el) => el.localName === 'name')?.textContent?.trim();
        const courseName = placemarkName || docName || 'カスタムコース';

        return { courseName, waypoints };
    }
}
