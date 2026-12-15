import React from 'react';

const VERSIONS = [
  { v: 1, total: 26, data: 19, ec: 7 },
  { v: 2, total: 44, data: 34, ec: 10 },
  { v: 3, total: 70, data: 55, ec: 15 },
  { v: 4, total: 100, data: 80, ec: 20 },
  { v: 5, total: 134, data: 108, ec: 26 },
];

function gfMul(a: number, b: number): number {
  let r = 0;
  for (let i = 0; i < 8; i++) {
    if (b & 1) r ^= a;
    const hi = a & 0x80;
    a = (a << 1) & 0xff;
    if (hi) a ^= 0x11d;
    b >>= 1;
  }
  return r;
}

function rsCompute(data: number[], ecLen: number): number[] {
  let gen = [1];
  let root = 1;
  for (let i = 0; i < ecLen; i++) {
    const next = new Array(gen.length + 1).fill(0);
    for (let j = 0; j < gen.length; j++) {
      next[j] ^= gen[j];
      next[j + 1] ^= gfMul(gen[j], root);
    }
    gen = next;
    root = gfMul(root, 2);
  }
  const rem = new Array(ecLen).fill(0);
  for (const byte of data) {
    const factor = byte ^ rem[0];
    rem.shift();
    rem.push(0);
    for (let j = 0; j < ecLen; j++) {
      rem[j] ^= gfMul(gen[j + 1], factor);
    }
  }
  return rem;
}

function buildQrMatrix(text: string): boolean[][] {
  const bytes = Array.from(new TextEncoder().encode(text));
  const spec = VERSIONS.find((s) => bytes.length + 2 <= s.data) ?? VERSIONS[4];
  const payload = bytes.slice(0, spec.data - 2);
  const size = 17 + 4 * spec.v;

  const bits: number[] = [];
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1);
  };
  pushBits(0b0100, 4);
  pushBits(payload.length, 8);
  for (const b of payload) pushBits(b, 8);
  pushBits(0, Math.min(4, spec.data * 8 - bits.length));
  while (bits.length % 8 !== 0) bits.push(0);

  const codewords: number[] = [];
  for (let i = 0; i < bits.length; i += 8) {
    let cw = 0;
    for (let j = 0; j < 8; j++) cw = (cw << 1) | bits[i + j];
    codewords.push(cw);
  }
  const pads = [0xec, 0x11];
  while (codewords.length < spec.data) {
    codewords.push(pads[codewords.length % 2]);
  }
  const full = [...codewords, ...rsCompute(codewords, spec.ec)];
  const stream: number[] = [];
  for (const cw of full) {
    for (let i = 7; i >= 0; i--) stream.push((cw >> i) & 1);
  }

  const grid: (boolean | null)[][] = Array.from({ length: size }, () =>
    Array(size).fill(null)
  );
  const placeFinder = (r0: number, c0: number) => {
    for (let r = -1; r <= 7; r++) {
      for (let c = -1; c <= 7; c++) {
        const rr = r0 + r;
        const cc = c0 + c;
        if (rr < 0 || rr >= size || cc < 0 || cc >= size) continue;
        const inOuter = r >= 0 && r <= 6 && c >= 0 && c <= 6;
        const inBorder = r === 0 || r === 6 || c === 0 || c === 6;
        const inCore = r >= 2 && r <= 4 && c >= 2 && c <= 4;
        grid[rr][cc] = inOuter && (inBorder || inCore);
      }
    }
  };
  placeFinder(0, 0);
  placeFinder(0, size - 7);
  placeFinder(size - 7, 0);

  if (spec.v >= 2) {
    const ac = size - 7;
    for (let r = -2; r <= 2; r++) {
      for (let c = -2; c <= 2; c++) {
        grid[ac + r][ac + c] = Math.max(Math.abs(r), Math.abs(c)) !== 1;
      }
    }
  }

  for (let i = 8; i < size - 8; i++) {
    grid[6][i] = i % 2 === 0;
    grid[i][6] = i % 2 === 0;
  }
  grid[size - 8][8] = true;

  const fmt = 0x77c4; // EC Level L, Mask 0
  for (let i = 0; i < 15; i++) {
    const bit = ((fmt >> i) & 1) === 1;
    if (i < 6) grid[8][i] = bit;
    else if (i < 8) grid[8][i + 1] = bit;
    else grid[14 - i][8] = bit;

    if (i < 8) grid[size - 1 - i][8] = bit;
    else grid[8][size - 15 + i] = bit;
  }

  let idx = 0;
  let up = true;
  for (let col = size - 1; col > 0; col -= 2) {
    if (col === 6) col--;
    for (let step = 0; step < size; step++) {
      const r = up ? size - 1 - step : step;
      for (const c of [col, col - 1]) {
        if (grid[r][c] === null) {
          const raw = stream[idx++] ?? 0;
          const masked = (r + c) % 2 === 0 ? raw ^ 1 : raw;
          grid[r][c] = masked === 1;
        }
      }
    }
    up = !up;
  }

  return grid.map((row) => row.map((v) => Boolean(v)));
}

export const QrCodeSvg: React.FC<{ value: string; size?: number }> = ({
  value,
  size = 188,
}) => {
  const matrix = React.useMemo(() => buildQrMatrix(value), [value]);
  const n = matrix.length;
  return (
    <svg
      width={size}
      height={size}
      viewBox={`-2 -2 ${n + 4} ${n + 4}`}
      style={{ background: '#ffffff', borderRadius: 12, display: 'block' }}
      aria-label="Verification QR Code"
    >
      <rect x={-2} y={-2} width={n + 4} height={n + 4} fill="#ffffff" />
      {matrix.map((row, r) =>
        row.map((dark, c) =>
          dark ? (
            <rect key={`${r}-${c}`} x={c} y={r} width={1} height={1} fill="#0f172a" />
          ) : null
        )
      )}
    </svg>
  );
};
