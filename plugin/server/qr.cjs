'use strict';
// 零依赖 QR Code 生成器（byte 模式，纠错等级 M，版本 1–10，输出 SVG）
// 仅用于把「https://<relay>/#c=<6位码>」这类短 URL 编码成二维码。
// 严格按 Nayuki QR-Code-generator（MIT）的矩阵构造流程实现。

const ECL_M = 0; // 格式信息里的纠错等级位 = 00

// ECC M：[每块数据码字数, 块数, 每块纠错码字数]
const BLOCKS = {
  1: [[16, 1, 10]],
  2: [[28, 1, 16]],
  3: [[44, 1, 26]],
  4: [[32, 2, 18]],
  5: [[43, 2, 24]],
  6: [[27, 4, 16]],
  7: [[31, 4, 18]],
  8: [[38, 2, 22], [39, 2, 22]],
  9: [[36, 3, 22], [37, 2, 22]],
  10: [[43, 4, 26], [44, 1, 26]],
};

const ALIGN = {
  1: [], 2: [6, 18], 3: [6, 22], 4: [6, 26], 5: [6, 30],
  6: [6, 34], 7: [6, 22, 38], 8: [6, 24, 42], 9: [6, 26, 46], 10: [6, 28, 50],
};

function gfMul(x, y) {
  let z = 0;
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d);
    z ^= ((y >>> i) & 1) * x;
  }
  return z & 0xff;
}

function rsDivisor(degree) {
  const div = new Array(degree).fill(0);
  div[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < degree; j++) {
      div[j] = gfMul(div[j], root);
      if (j + 1 < degree) div[j] ^= div[j + 1];
    }
    root = gfMul(root, 0x02);
  }
  return div;
}

function remainder(data, divisor) {
  const rem = new Array(divisor.length).fill(0);
  for (const b of data) {
    const factor = b ^ rem[0];
    rem.shift();
    rem.push(0);
    for (let i = 0; i < divisor.length; i++) rem[i] ^= gfMul(divisor[i], factor);
  }
  return rem;
}

function chooseVersion(byteLen) {
  for (let v = 1; v <= 10; v++) {
    let cap = 0;
    for (const [dc, nb] of BLOCKS[v]) cap += dc * nb;
    const countBits = v < 10 ? 8 : 16;
    if (4 + countBits + byteLen * 8 <= cap * 8) return v;
  }
  throw new Error('QR payload too long (max ~230 bytes for v10/M)');
}

function encodeData(version, bytes) {
  const groups = BLOCKS[version];
  const totalData = groups.reduce((s, [dc, nb]) => s + dc * nb, 0);
  const countBits = version < 10 ? 8 : 16;
  const bits = [];
  const push = (val, len) => { for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1); };
  push(0b0100, 4);
  push(bytes.length, countBits);
  for (const b of bytes) push(b, 8);
  push(0, Math.min(4, totalData * 8 - bits.length));
  while (bits.length % 8 !== 0) bits.push(0);
  const out = [];
  for (let i = 0; i < bits.length; i += 8) {
    let v = 0;
    for (let j = 0; j < 8; j++) v = (v << 1) | bits[i + j];
    out.push(v);
  }
  const pads = [0xec, 0x11];
  let pi = 0;
  while (out.length < totalData) out.push(pads[pi++ % 2]);
  return out;
}

function buildCodewords(version, bytes) {
  const data = encodeData(version, bytes);
  const blocks = [];
  let offset = 0;
  for (const [dc, nb, ec] of BLOCKS[version]) {
    const divisor = rsDivisor(ec);
    for (let b = 0; b < nb; b++) {
      const chunk = data.slice(offset, offset + dc);
      offset += dc;
      blocks.push({ data: chunk, ecc: remainder(chunk, divisor) });
    }
  }
  const result = [];
  const maxData = Math.max(...blocks.map((b) => b.data.length));
  for (let i = 0; i < maxData; i++) for (const b of blocks) if (i < b.data.length) result.push(b.data[i]);
  const maxEcc = Math.max(...blocks.map((b) => b.ecc.length));
  for (let i = 0; i < maxEcc; i++) for (const b of blocks) if (i < b.ecc.length) result.push(b.ecc[i]);
  return result;
}

function formatBits(mask) {
  let data = (ECL_M << 3) | mask;
  let rem = data;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  return ((data << 10) | rem) ^ 0x5412;
}

function versionBits(version) {
  let rem = version;
  for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
  return (version << 12) | rem;
}

function maskFn(mask, x, y) {
  switch (mask) {
    case 0: return (x + y) % 2 === 0;
    case 1: return y % 2 === 0;
    case 2: return x % 3 === 0;
    case 3: return (x + y) % 3 === 0;
    case 4: return (Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0;
    case 5: return (x * y) % 2 + (x * y) % 3 === 0;
    case 6: return ((x * y) % 2 + (x * y) % 3) % 2 === 0;
    case 7: return ((x + y) % 2 + (x * y) % 3) % 2 === 0;
    default: return false;
  }
}

function penalty(matrix, size) {
  let score = 0;
  for (let i = 0; i < size; i++) {
    let run = 1, prev = matrix[i][0];
    for (let j = 1; j < size; j++) {
      if (matrix[i][j] === prev) run++;
      else { if (run >= 5) score += 3 + (run - 5); run = 1; prev = matrix[i][j]; }
    }
    if (run >= 5) score += 3 + (run - 5);
    run = 1; prev = matrix[0][i];
    for (let j = 1; j < size; j++) {
      if (matrix[j][i] === prev) run++;
      else { if (run >= 5) score += 3 + (run - 5); run = 1; prev = matrix[j][i]; }
    }
    if (run >= 5) score += 3 + (run - 5);
  }
  for (let y = 0; y < size - 1; y++) {
    for (let x = 0; x < size - 1; x++) {
      const v = matrix[y][x];
      if (v === matrix[y][x + 1] && v === matrix[y + 1][x] && v === matrix[y + 1][x + 1]) score += 3;
    }
  }
  const finder = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0];
  const matchAt = (get) => { for (let k = 0; k < finder.length; k++) if (get(k) !== finder[k]) return false; return true; };
  for (let y = 0; y < size; y++) for (let x = 0; x <= size - 11; x++) if (matchAt((k) => matrix[y][x + k])) score += 40;
  for (let x = 0; x < size; x++) for (let y = 0; y <= size - 11; y++) if (matchAt((k) => matrix[y + k][x])) score += 40;
  let dark = 0;
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) dark += matrix[y][x];
  score += (Math.abs(dark * 20 - size * size * 10) / (size * size) | 0) * 10;
  return score;
}

function buildMatrix(version, codewords, mask) {
  const size = version * 4 + 17;
  const matrix = Array.from({ length: size }, () => new Array(size).fill(0));
  const func = Array.from({ length: size }, () => new Array(size).fill(false));
  // Nayuki 约定 setFunctionModule(x, y, dark)
  const set = (x, y, dark) => { if (x >= 0 && y >= 0 && x < size && y < size) { matrix[y][x] = dark ? 1 : 0; func[y][x] = true; } };

  const drawFinder = (cx, cy) => {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const dist = Math.max(Math.abs(dx), Math.abs(dy));
        set(cx + dx, cy + dy, dist !== 2 && dist !== 4);
      }
    }
  };
  drawFinder(3, 3);
  drawFinder(size - 4, 3);
  drawFinder(3, size - 4);
  for (let i = 0; i < size; i++) {
    if (!func[6][i]) set(i, 6, i % 2 === 0);
    if (!func[i][6]) set(6, i, i % 2 === 0);
  }

  const centers = ALIGN[version];
  for (let i = 0; i < centers.length; i++) {
    for (let j = 0; j < centers.length; j++) {
      if ((i === 0 && j === 0) || (i === 0 && j === centers.length - 1) || (i === centers.length - 1 && j === 0)) continue;
      const cx = centers[i], cy = centers[j];
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) set(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
      }
    }
  }

  // 预留格式信息区
  for (let i = 0; i < 9; i++) { if (!func[8][i]) set(i, 8, false); if (!func[i][8]) set(8, i, false); }
  for (let i = 0; i < 8; i++) {
    if (!func[8][size - 1 - i]) set(size - 1 - i, 8, false);
    if (!func[size - 1 - i][8]) set(8, size - 1 - i, false);
  }

  if (version >= 7) {
    const vb = versionBits(version);
    const get = (i) => (vb >>> i) & 1;
    for (let i = 0; i < 18; i++) {
      const a = size - 11 + (i % 3), b = Math.floor(i / 3);
      set(a, b, get(i));
      set(b, a, get(i));
    }
  }

  // 蛇形填数据
  let bitIdx = 0;
  const totalBits = codewords.length * 8;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      const upward = ((right + 1) & 2) === 0;
      const y = upward ? size - 1 - vert : vert;
      for (let dx = 0; dx < 2; dx++) {
        const x = right - dx;
        if (func[y][x]) continue;
        let dark = false;
        if (bitIdx < totalBits) {
          dark = ((codewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1) === 1;
          bitIdx++;
        }
        if (maskFn(mask, x, y)) dark = !dark;
        matrix[y][x] = dark ? 1 : 0;
      }
    }
  }

  // 写格式信息（两份）
  const fb = formatBits(mask);
  const get = (i) => (fb >>> i) & 1;
  for (let i = 0; i <= 5; i++) set(8, i, get(i));
  set(8, 7, get(6));
  set(8, 8, get(7));
  set(7, 8, get(8));
  for (let i = 9; i < 15; i++) set(14 - i, 8, get(i));
  for (let i = 0; i < 8; i++) set(size - 1 - i, 8, get(i));
  for (let i = 8; i < 15; i++) set(8, size - 15 + i, get(i));
  set(8, size - 8, true);
  return { matrix, size };
}

function encode(text) {
  const bytes = Buffer.from(String(text), 'utf8');
  const version = chooseVersion(bytes.length);
  const codewords = buildCodewords(version, bytes);
  let best = null;
  for (let mask = 0; mask < 8; mask++) {
    const { matrix, size } = buildMatrix(version, codewords, mask);
    const score = penalty(matrix, size);
    if (!best || score < best.score) best = { matrix, size, score, version, mask };
  }
  return best;
}

function toSvg(text, { border = 4, scale = 6, fg = '#0d1117', bg = '#ffffff' } = {}) {
  const { matrix, size } = encode(text);
  const dim = (size + border * 2) * scale;
  const parts = [`<svg xmlns="http://www.w3.org/2000/svg" width="${dim}" height="${dim}" viewBox="0 0 ${dim} ${dim}" shape-rendering="crispEdges">`];
  parts.push(`<rect width="${dim}" height="${dim}" fill="${bg}"/>`);
  for (let y = 0; y < size; y++) {
    let x = 0;
    while (x < size) {
      if (!matrix[y][x]) { x++; continue; }
      let run = 1;
      while (x + run < size && matrix[y][x + run]) run++;
      parts.push(`<rect x="${(x + border) * scale}" y="${(y + border) * scale}" width="${run * scale}" height="${scale}" fill="${fg}"/>`);
      x += run;
    }
  }
  parts.push('</svg>');
  return parts.join('');
}

module.exports = { encode, toSvg, chooseVersion };
