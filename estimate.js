'use strict';
/**
 * Liest STL (binär/ASCII) und OBJ, berechnet Volumen, Oberfläche, Maße,
 * Überhänge (→ Stützen) und schätzt daraus Filamentmenge und Druckdauer
 * für einen Prusa Core One+ (Gen2).
 * Annahme: Das Modell ist so ausgerichtet, wie es exportiert wurde (Z = oben, wie in Blender).
 */
const { SLICER, PRINTER } = require('./config');

function parseStl(buf) {
  if (buf.length >= 84) {
    const n = buf.readUInt32LE(80);
    if (84 + n * 50 === buf.length) {
      const pos = new Float32Array(n * 9);
      for (let i = 0; i < n; i++) {
        const o = 84 + i * 50 + 12;
        for (let k = 0; k < 9; k++) pos[i * 9 + k] = buf.readFloatLE(o + k * 4);
      }
      return pos;
    }
  }
  const txt = buf.toString('utf8');
  if (!/^\s*solid/i.test(txt)) throw new Error('Keine gültige STL-Datei.');
  const re = /vertex\s+([-+0-9.eE]+)\s+([-+0-9.eE]+)\s+([-+0-9.eE]+)/g;
  const arr = [];
  let m;
  while ((m = re.exec(txt))) arr.push(+m[1], +m[2], +m[3]);
  if (arr.length === 0 || arr.length % 9 !== 0) throw new Error('Keine gültige STL-Datei.');
  return Float32Array.from(arr);
}

function parseObj(buf) {
  const verts = [];
  const out = [];
  for (const line of buf.toString('utf8').split(/\r?\n/)) {
    if (line.startsWith('v ')) {
      const p = line.trim().split(/\s+/).slice(1, 4).map(Number);
      verts.push(p);
    } else if (line.startsWith('f ')) {
      const idx = line.trim().split(/\s+/).slice(1).map((t) => {
        const i = parseInt(t.split('/')[0], 10);
        return i < 0 ? verts.length + i : i - 1;
      });
      for (let i = 1; i + 1 < idx.length; i++) {
        for (const j of [idx[0], idx[i], idx[i + 1]]) {
          const v = verts[j];
          if (!v) throw new Error('Fehlerhafte OBJ-Datei.');
          out.push(v[0], v[1], v[2]);
        }
      }
    }
  }
  if (out.length === 0) throw new Error('Keine Dreiecke in der OBJ-Datei gefunden.');
  return Float32Array.from(out);
}

function analyzeModel(buf, ext, material) {
  const pos = ext === '.obj' ? parseObj(buf) : parseStl(buf);
  const tris = pos.length / 9;
  if (tris < 4) throw new Error('Das Modell enthält zu wenige Flächen.');

  let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let i = 0; i < pos.length; i += 3) {
    const x = pos[i], y = pos[i + 1], z = pos[i + 2];
    if (!Number.isFinite(x + y + z)) throw new Error('Die Datei enthält ungültige Koordinaten.');
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
    if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
  }
  const size = [maxX - minX, maxY - minY, maxZ - minZ];

  let vol6 = 0, area = 0, supportProj = 0, supportHeightSum = 0;
  const limit = -Math.cos((SLICER.overhangAngleDeg * Math.PI) / 180); // nz < limit => Überhang
  for (let t = 0; t < tris; t++) {
    const o = t * 9;
    const ax = pos[o], ay = pos[o + 1], az = pos[o + 2];
    const bx = pos[o + 3], by = pos[o + 4], bz = pos[o + 5];
    const cx = pos[o + 6], cy = pos[o + 7], cz = pos[o + 8];
    vol6 += ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx);
    const ux = bx - ax, uy = by - ay, uz = bz - az, vx = cx - ax, vy = cy - ay, vz = cz - az;
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz);
    const a = len / 2;
    area += a;
    if (len > 0) {
      const nzn = nz / len;
      const zmin = Math.min(az, bz, cz);
      // Fläche zeigt stark nach unten und schwebt über dem Druckbett -> Stützen nötig
      if (nzn < limit && zmin - minZ > 0.4) {
        supportProj += a * -nzn;
        supportHeightSum += ((az + bz + cz) / 3 - minZ) * a * -nzn;
      }
    }
  }
  const volume = Math.abs(vol6) / 6; // mm³

  const S = SLICER;
  const shell = Math.min(volume, area * S.shellThickness);
  const infill = Math.max(volume - shell, 0) * S.infill;
  const avgSupportH = supportProj > 0 ? supportHeightSum / supportProj : 0;
  const support = supportProj * avgSupportH * S.supportDensity;
  const plasticMm3 = shell + infill + support;

  const grams = (plasticMm3 / 1000) * material.density;
  const layers = Math.ceil(size[2] / S.layerHeight);
  const seconds = plasticMm3 / material.flow + layers * S.secondsPerLayer;
  const durationMin = Math.max(5, Math.round(seconds / 60 + S.warmupMinutes));

  const [bx, by, bz] = PRINTER.volume;
  const fitsFlat = (size[0] <= bx && size[1] <= by) || (size[0] <= by && size[1] <= bx);
  const fits = fitsFlat && size[2] <= bz;

  return {
    fits,
    size,
    volumeCm3: +(volume / 1000).toFixed(2),
    supportShare: +(support / plasticMm3).toFixed(3),
    filamentBaseG: +grams.toFixed(1),
    filamentG: +(grams * S.filamentSurcharge).toFixed(1),
    durationMin,
  };
}

module.exports = { analyzeModel };
