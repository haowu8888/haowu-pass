// 轻量纯前端 QR 码生成器（ISO/IEC 18004，Byte 模式，纠错等级 M，支持版本 1-10）
const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
for (let i = 0, x = 1; i < 255; i += 1) {
  EXP[i] = x;
  EXP[i + 255] = x;
  LOG[x] = i;
  x <<= 1;
  if (x & 256) x ^= 0x11d;
}

const mul = (a, b) => (a && b ? EXP[LOG[a] + LOG[b]] : 0);

function rsPoly(deg) {
  let poly = [1];
  for (let i = 0; i < deg; i += 1) {
    const next = new Array(poly.length + 1).fill(0);
    for (let j = 0; j < poly.length; j += 1) {
      next[j] ^= poly[j];
      next[j + 1] ^= mul(poly[j], EXP[i]);
    }
    poly = next;
  }
  return poly;
}

function rsEncode(data, ecLen) {
  const gen = rsPoly(ecLen);
  const buf = new Uint8Array(data.length + ecLen);
  buf.set(data);
  for (let i = 0; i < data.length; i += 1) {
    const coef = buf[i];
    if (!coef) continue;
    for (let j = 0; j < gen.length; j += 1) buf[i + j] ^= mul(gen[j], coef);
  }
  return buf.slice(data.length);
}

// [dataBytes, ecPerBlock, g1Blocks, g1Data, g2Blocks, g2Data] (Level M)
const VERSIONS = [
  null,
  [16, 10, 1, 16, 0, 0],
  [28, 16, 1, 28, 0, 0],
  [44, 26, 1, 44, 0, 0],
  [64, 18, 2, 32, 0, 0],
  [86, 24, 2, 43, 0, 0],
  [108, 16, 4, 27, 0, 0],
  [124, 18, 4, 31, 0, 0],
  [154, 22, 2, 38, 2, 39],
  [182, 22, 3, 36, 2, 37],
  [216, 26, 4, 43, 1, 44]
];

const ALIGN = [null, [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]];

const MASKS = [
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (_r, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0
];

function bchFormat(mask) {
  const data = mask; // Level M = 00 -> (0 << 3) | mask
  let rem = data << 10;
  for (let i = 14; i >= 10; i -= 1) if ((rem >> i) & 1) rem ^= 0x537 << (i - 10);
  return ((data << 10) | rem) ^ 0x5412;
}

function bchVersion(ver) {
  let rem = ver << 12;
  for (let i = 17; i >= 12; i -= 1) if ((rem >> i) & 1) rem ^= 0x1f25 << (i - 12);
  return (ver << 12) | rem;
}

function encodeCodewords(bytes) {
  let ver = 1;
  for (; ver < VERSIONS.length; ver += 1) {
    const capBits = VERSIONS[ver][0] * 8;
    const lenBits = ver <= 9 ? 8 : 16;
    if (4 + lenBits + bytes.length * 8 <= capBits) break;
  }
  if (ver >= VERSIONS.length) throw new Error('内容太长，无法生成二维码');
  const [dataTotal, ecLen, g1B, g1D, g2B, g2D] = VERSIONS[ver];
  const bits = [];
  const push = (val, n) => { for (let i = n - 1; i >= 0; i -= 1) bits.push((val >> i) & 1); };
  push(0b0100, 4);
  push(bytes.length, ver <= 9 ? 8 : 16);
  for (const b of bytes) push(b, 8);
  const maxBits = dataTotal * 8;
  push(0, Math.min(4, maxBits - bits.length));
  while (bits.length % 8) bits.push(0);
  const data = [];
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0;
    for (let j = 0; j < 8; j += 1) byte = (byte << 1) | bits[i + j];
    data.push(byte);
  }
  for (let i = 0; data.length < dataTotal; i += 1) data.push(i % 2 === 0 ? 0xec : 0x11);

  const blocks = [];
  let offset = 0;
  for (let i = 0; i < g1B; i += 1) {
    const d = data.slice(offset, offset + g1D);
    blocks.push({ d, e: rsEncode(d, ecLen) });
    offset += g1D;
  }
  for (let i = 0; i < g2B; i += 1) {
    const d = data.slice(offset, offset + g2D);
    blocks.push({ d, e: rsEncode(d, ecLen) });
    offset += g2D;
  }
  const out = [];
  for (let i = 0; i < Math.max(g1D, g2D); i += 1) {
    for (const b of blocks) if (i < b.d.length) out.push(b.d[i]);
  }
  for (let i = 0; i < ecLen; i += 1) {
    for (const b of blocks) out.push(b.e[i]);
  }
  return { ver, codewords: out };
}

function buildMatrix(ver, codewords) {
  const size = ver * 4 + 17;
  const grid = Array.from({ length: size }, () => new Int8Array(size).fill(-1));
  const fixed = Array.from({ length: size }, () => new Uint8Array(size));
  const set = (r, c, v) => { grid[r][c] = v ? 1 : 0; fixed[r][c] = 1; };

  const finder = (r0, c0) => {
    for (let dr = -1; dr <= 7; dr += 1) {
      for (let dc = -1; dc <= 7; dc += 1) {
        const r = r0 + dr;
        const c = c0 + dc;
        if (r < 0 || c < 0 || r >= size || c >= size) continue;
        const on = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6 && (
          dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
        set(r, c, on);
      }
    }
  };
  finder(0, 0);
  finder(0, size - 7);
  finder(size - 7, 0);

  for (const r0 of ALIGN[ver]) {
    for (const c0 of ALIGN[ver]) {
      if (fixed[r0][c0]) continue;
      for (let dr = -2; dr <= 2; dr += 1) {
        for (let dc = -2; dc <= 2; dc += 1) {
          set(r0 + dr, c0 + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
        }
      }
    }
  }

  for (let i = 8; i < size - 8; i += 1) {
    if (!fixed[6][i]) set(6, i, i % 2 === 0);
    if (!fixed[i][6]) set(i, 6, i % 2 === 0);
  }
  set(size - 8, 8, 1);

  for (let i = 0; i < 9; i += 1) {
    if (i !== 6) {
      fixed[8][i] = 1;
      fixed[i][8] = 1;
    }
  }
  for (let i = 0; i < 8; i += 1) {
    fixed[8][size - 1 - i] = 1;
    if (i < 7) fixed[size - 1 - i][8] = 1;
  }

  if (ver >= 7) {
    const vbits = bchVersion(ver);
    for (let i = 0; i < 18; i += 1) {
      const bit = (vbits >> i) & 1;
      set(Math.floor(i / 3), size - 11 + (i % 3), bit);
      set(size - 11 + (i % 3), Math.floor(i / 3), bit);
    }
  }

  let bitIdx = 0;
  const totalBits = codewords.length * 8;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right -= 1;
    for (let step = 0; step < size; step += 1) {
      const up = ((size - 1 - right) >> 1) % 2 === 0;
      const r = up ? size - 1 - step : step;
      for (const c of [right, right - 1]) {
        if (fixed[r][c]) continue;
        const bit = bitIdx < totalBits ? (codewords[bitIdx >> 3] >> (7 - (bitIdx & 7))) & 1 : 0;
        grid[r][c] = bit;
        bitIdx += 1;
      }
    }
  }

  let bestMask = 0;
  let bestScore = Infinity;
  let bestGrid = null;

  for (let m = 0; m < 8; m += 1) {
    const candidate = grid.map((row, r) => row.map((v, c) => (fixed[r][c] ? v : v ^ (MASKS[m](r, c) ? 1 : 0))));
    const fmt = bchFormat(m);
    for (let i = 0; i < 15; i += 1) {
      const bit = (fmt >> i) & 1;
      if (i < 6) candidate[8][i] = bit;
      else if (i < 8) candidate[8][i + 1] = bit;
      else candidate[8][size - 15 + i] = bit;

      if (i < 8) candidate[size - 1 - i][8] = bit;
      else if (i < 9) candidate[7][8] = bit;
      else candidate[14 - i][8] = bit;
    }
    const score = penalty(candidate);
    if (score < bestScore) {
      bestScore = score;
      bestMask = m;
      bestGrid = candidate;
    }
  }
  return { size, grid: bestGrid, mask: bestMask };
}

function penalty(g) {
  const n = g.length;
  let score = 0;
  for (let r = 0; r < n; r += 1) {
    let run = 1;
    let runC = 1;
    for (let i = 1; i < n; i += 1) {
      run = g[r][i] === g[r][i - 1] ? run + 1 : 1;
      if (run === 5) score += 3;
      else if (run > 5) score += 1;
      runC = g[i][r] === g[i - 1][r] ? runC + 1 : 1;
      if (runC === 5) score += 3;
      else if (runC > 5) score += 1;
    }
  }
  for (let r = 0; r < n - 1; r += 1) {
    for (let c = 0; c < n - 1; c += 1) {
      const s = g[r][c] + g[r][c + 1] + g[r + 1][c] + g[r + 1][c + 1];
      if (s === 0 || s === 4) score += 3;
    }
  }
  return score;
}

export function encodeQr(text) {
  const bytes = new TextEncoder().encode(String(text));
  const { ver, codewords } = encodeCodewords(bytes);
  return buildMatrix(ver, codewords);
}

export function qrSvgDataUrl(text, margin = 3) {
  const { size, grid } = encodeQr(text);
  const full = size + margin * 2;
  let d = '';
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      if (grid[r][c]) d += `M${c + margin},${r + margin}h1v1h-1z`;
    }
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${full} ${full}" shape-rendering="crispEdges"><rect width="${full}" height="${full}" fill="#fff"/><path d="${d}" fill="#000"/></svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}
