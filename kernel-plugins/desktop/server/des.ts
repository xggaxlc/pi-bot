// Pure-TypeScript DES (FIPS 46-3) for RFB Type 2 VNC Authentication.
// Node 24's OpenSSL 3 omits legacy `des-ecb` by default, so we implement
// single-DES block encryption directly with zero native/legacy flags.

// prettier-ignore
const DES_IP = [
  58, 50, 42, 34, 26, 18, 10, 2,
  60, 52, 44, 36, 28, 20, 12, 4,
  62, 54, 46, 38, 30, 22, 14, 6,
  64, 56, 48, 40, 32, 24, 16, 8,
  57, 49, 41, 33, 25, 17,  9, 1,
  59, 51, 43, 35, 27, 19, 11, 3,
  61, 53, 45, 37, 29, 21, 13, 5,
  63, 55, 47, 39, 31, 23, 15, 7,
];

// prettier-ignore
const DES_FP = [
  40, 8, 48, 16, 56, 24, 64, 32,
  39, 7, 47, 15, 55, 23, 63, 31,
  38, 6, 46, 14, 54, 22, 62, 30,
  37, 5, 45, 13, 53, 21, 61, 29,
  36, 4, 44, 12, 52, 20, 60, 28,
  35, 3, 43, 11, 51, 19, 59, 27,
  34, 2, 42, 10, 50, 18, 58, 26,
  33, 1, 41,  9, 49, 17, 57, 25,
];

// prettier-ignore
const DES_PC1 = [
  57, 49, 41, 33, 25, 17,  9,
   1, 58, 50, 42, 34, 26, 18,
  10,  2, 59, 51, 43, 35, 27,
  19, 11,  3, 60, 52, 44, 36,
  63, 55, 47, 39, 31, 23, 15,
   7, 62, 54, 46, 38, 30, 22,
  14,  6, 61, 53, 45, 37, 29,
  21, 13,  5, 28, 20, 12,  4,
];

// prettier-ignore
const DES_PC2 = [
  14, 17, 11, 24,  1,  5,
   3, 28, 15,  6, 21, 10,
  23, 19, 12,  4, 26,  8,
  16,  7, 27, 20, 13,  2,
  41, 52, 31, 37, 47, 55,
  30, 40, 51, 45, 33, 48,
  44, 49, 39, 56, 34, 53,
  46, 42, 50, 36, 29, 32,
];

const DES_SHIFTS = [1, 1, 2, 2, 2, 2, 2, 2, 1, 2, 2, 2, 2, 2, 2, 1];

// prettier-ignore
const DES_E = [
  32,  1,  2,  3,  4,  5,
   4,  5,  6,  7,  8,  9,
   8,  9, 10, 11, 12, 13,
  12, 13, 14, 15, 16, 17,
  16, 17, 18, 19, 20, 21,
  20, 21, 22, 23, 24, 25,
  24, 25, 26, 27, 28, 29,
  28, 29, 30, 31, 32,  1,
];

// prettier-ignore
const DES_P = [
  16,  7, 20, 21,
  29, 12, 28, 17,
   1, 15, 23, 26,
   5, 18, 31, 10,
   2,  8, 24, 14,
  32, 27,  3,  9,
  19, 13, 30,  6,
  22, 11,  4, 25,
];

// prettier-ignore
const DES_SBOXES: number[][] = [
  [
    14,  4, 13,  1,  2, 15, 11,  8,  3, 10,  6, 12,  5,  9,  0,  7,
     0, 15,  7,  4, 14,  2, 13,  1, 10,  6, 12, 11,  9,  5,  3,  8,
     4,  1, 14,  8, 13,  6,  2, 11, 15, 12,  9,  7,  3, 10,  5,  0,
    15, 12,  8,  2,  4,  9,  1,  7,  5, 11,  3, 14, 10,  0,  6, 13,
  ],
  [
    15,  1,  8, 14,  6, 11,  3,  4,  9,  7,  2, 13, 12,  0,  5, 10,
     3, 13,  4,  7, 15,  2,  8, 14, 12,  0,  1, 10,  6,  9, 11,  5,
     0, 14,  7, 11, 10,  4, 13,  1,  5,  8, 12,  6,  9,  3,  2, 15,
    13,  8, 10,  1,  3, 15,  4,  2, 11,  6,  7, 12,  0,  5, 14,  9,
  ],
  [
    10,  0,  9, 14,  6,  3, 15,  5,  1, 13, 12,  7, 11,  4,  2,  8,
    13,  7,  0,  9,  3,  4,  6, 10,  2,  8,  5, 14, 12, 11, 15,  1,
    13,  6,  4,  9,  8, 15,  3,  0, 11,  1,  2, 12,  5, 10, 14,  7,
     1, 10, 13,  0,  6,  9,  8,  7,  4, 15, 14,  3, 11,  5,  2, 12,
  ],
  [
     7, 13, 14,  3,  0,  6,  9, 10,  1,  2,  8,  5, 11, 12,  4, 15,
    13,  8, 11,  5,  6, 15,  0,  3,  4,  7,  2, 12,  1, 10, 14,  9,
    10,  6,  9,  0, 12, 11,  7, 13, 15,  1,  3, 14,  5,  2,  8,  4,
     3, 15,  0,  6, 10,  1, 13,  8,  9,  4,  5, 11, 12,  7,  2, 14,
  ],
  [
     2, 12,  4,  1,  7, 10, 11,  6,  8,  5,  3, 15, 13,  0, 14,  9,
    14, 11,  2, 12,  4,  7, 13,  1,  5,  0, 15, 10,  3,  9,  8,  6,
     4,  2,  1, 11, 10, 13,  7,  8, 15,  9, 12,  5,  6,  3,  0, 14,
    11,  8, 12,  7,  1, 14,  2, 13,  6, 15,  0,  9, 10,  4,  5,  3,
  ],
  [
    12,  1, 10, 15,  9,  2,  6,  8,  0, 13,  3,  4, 14,  7,  5, 11,
    10, 15,  4,  2,  7, 12,  9,  5,  6,  1, 13, 14,  0, 11,  3,  8,
     9, 14, 15,  5,  2,  8, 12,  3,  7,  0,  4, 10,  1, 13, 11,  6,
     4,  3,  2, 12,  9,  5, 15, 10, 11, 14,  1,  7,  6,  0,  8, 13,
  ],
  [
     4, 11,  2, 14, 15,  0,  8, 13,  3, 12,  9,  7,  5, 10,  6,  1,
    13,  0, 11,  7,  4,  9,  1, 10, 14,  3,  5, 12,  2, 15,  8,  6,
     1,  4, 11, 13, 12,  3,  7, 14, 10, 15,  6,  8,  0,  5,  9,  2,
     6, 11, 13,  8,  1,  4, 10,  7,  9,  5,  0, 15, 14,  2,  3, 12,
  ],
  [
    13,  2,  8,  4,  6, 15, 11,  1, 10,  9,  3, 14,  5,  0, 12,  7,
     1, 15, 13,  8, 10,  3,  7,  4, 12,  5,  6, 11,  0, 14,  9,  2,
     7, 11,  4,  1,  9, 12, 14,  2,  0,  6, 10, 13, 15,  3,  5,  8,
     2,  1, 14,  7,  4, 10,  8, 13, 15, 12,  9,  0,  3,  5,  6, 11,
  ],
];

function getBit(buf: Uint8Array, bit1Based: number): number {
  const idx = bit1Based - 1;
  return (buf[idx >> 3] >> (7 - (idx & 7))) & 1;
}

function permuteBits(src: Uint8Array, table: readonly number[]): Uint8Array {
  const out = new Uint8Array(Math.ceil(table.length / 8));
  for (let i = 0; i < table.length; i++) {
    if (getBit(src, table[i]) === 1) {
      out[i >> 3] |= 1 << (7 - (i & 7));
    }
  }
  return out;
}

function leftShift28(half: number, shift: number): number {
  return ((half << shift) | (half >>> (28 - shift))) & 0x0fffffff;
}

function deriveDesSubkeys(key8: Uint8Array): Uint8Array[] {
  const permuted = permuteBits(key8, DES_PC1); // 56 bits = 7 bytes
  let c = 0;
  let d = 0;
  for (let i = 0; i < 28; i++) {
    const bitC = (permuted[i >> 3] >> (7 - (i & 7))) & 1;
    c = (c << 1) | bitC;
    const j = i + 28;
    const bitD = (permuted[j >> 3] >> (7 - (j & 7))) & 1;
    d = (d << 1) | bitD;
  }

  const subkeys: Uint8Array[] = [];
  const cd = new Uint8Array(7);
  for (let round = 0; round < 16; round++) {
    c = leftShift28(c, DES_SHIFTS[round]);
    d = leftShift28(d, DES_SHIFTS[round]);
    cd.fill(0);
    for (let i = 0; i < 28; i++) {
      if ((c >>> (27 - i)) & 1) cd[i >> 3] |= 1 << (7 - (i & 7));
      const j = i + 28;
      if ((d >>> (27 - i)) & 1) cd[j >> 3] |= 1 << (7 - (j & 7));
    }
    subkeys.push(permuteBits(cd, DES_PC2));
  }
  return subkeys;
}

function desFeistel(right4: Uint8Array, subkey6: Uint8Array): Uint8Array {
  const expanded = permuteBits(right4, DES_E);
  for (let i = 0; i < 6; i++) {
    expanded[i] ^= subkey6[i];
  }

  const sOut = new Uint8Array(4);
  for (let box = 0; box < 8; box++) {
    const base = box * 6;
    const b0 = getBit(expanded, base + 1);
    const b1 = getBit(expanded, base + 2);
    const b2 = getBit(expanded, base + 3);
    const b3 = getBit(expanded, base + 4);
    const b4 = getBit(expanded, base + 5);
    const b5 = getBit(expanded, base + 6);
    const row = (b0 << 1) | b5;
    const col = (b1 << 3) | (b2 << 2) | (b3 << 1) | b4;
    const val = DES_SBOXES[box][row * 16 + col];
    if ((box & 1) === 0) {
      sOut[box >> 1] = val << 4;
    } else {
      sOut[box >> 1] |= val;
    }
  }
  return permuteBits(sOut, DES_P);
}

/** Encrypt an 8-byte block with an 8-byte key using single-DES (FIPS 46-3). */
export function desEncryptBlock(block8: Uint8Array, key8: Uint8Array): Uint8Array {
  const subkeys = deriveDesSubkeys(key8);
  const ip = permuteBits(block8, DES_IP);
  let left = ip.subarray(0, 4);
  let right = ip.subarray(4, 8);

  for (let round = 0; round < 16; round++) {
    const f = desFeistel(right, subkeys[round]);
    const nextRight = new Uint8Array(4);
    for (let i = 0; i < 4; i++) {
      nextRight[i] = left[i] ^ f[i];
    }
    left = right;
    right = nextRight;
  }

  const preOutput = new Uint8Array(8);
  preOutput.set(right, 0);
  preOutput.set(left, 4);
  return permuteBits(preOutput, DES_FP);
}

function reverseByteBits(b: number): number {
  let out = 0;
  for (let i = 0; i < 8; i++) {
    out = (out << 1) | ((b >>> i) & 1);
  }
  return out;
}

/**
 * Encrypt a 16-byte RFB Type 2 challenge using VNC's bit-reversed single-DES key.
 */
export function vncDesEncrypt(challenge: Uint8Array, password: string): Buffer {
  if (challenge.length !== 16) {
    throw new Error(`Expected 16-byte VNC challenge, got ${challenge.length}`);
  }
  const key = new Uint8Array(8);
  const pwBytes = Buffer.from(password, 'latin1');
  const len = Math.min(8, pwBytes.length);
  for (let i = 0; i < len; i++) {
    key[i] = reverseByteBits(pwBytes[i]);
  }
  const out = Buffer.alloc(16);
  out.set(desEncryptBlock(challenge.subarray(0, 8), key), 0);
  out.set(desEncryptBlock(challenge.subarray(8, 16), key), 8);
  return out;
}

const VNC_PASSWD_OBFUSCATION_KEY = new Uint8Array([23, 82, 107, 6, 35, 78, 88, 7]);

/**
 * Encode an up-to-8-character VNC password into the 8-byte `vncpasswd` file format
 * expected by `Xvnc -rfbauth <file>`.
 */
export function encodeVncPasswordFile(password: string): Buffer {
  const key = new Uint8Array(8);
  for (let i = 0; i < 8; i++) {
    key[i] = reverseByteBits(VNC_PASSWD_OBFUSCATION_KEY[i]);
  }
  const block = new Uint8Array(8);
  const pwBytes = Buffer.from(password, 'latin1');
  const len = Math.min(8, pwBytes.length);
  for (let i = 0; i < len; i++) {
    block[i] = pwBytes[i];
  }
  return Buffer.from(desEncryptBlock(block, key));
}
