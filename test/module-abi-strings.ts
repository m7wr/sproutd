// The ABI strings of a compiled file, read as src/module-abi.h reads them (abi_strings, holds), for the smokes that check the real files
// of a build (test/queue-class-smoke.ts) and the serve smoke's stand-in runtime (test/sproutd-serve-smoke.ts). Keep the two in step.

const hex = (c: number) => (c >= 48 && c <= 57) || (c >= 97 && c <= 102);

/** Every distinct run of exactly 64 lowercase hex digits with a NUL (or the start or end of the bytes) on both sides. */
export function abiStrings(bytes: Uint8Array): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < bytes.length) {
    if (!hex(bytes[i])) { i++; continue; }
    let j = i;
    while (j < bytes.length && hex(bytes[j])) j++;
    if (j - i === 64 && (i === 0 || bytes[i - 1] === 0) && (j === bytes.length || bytes[j] === 0)) {
      const s = new TextDecoder().decode(bytes.subarray(i, j));
      if (!out.includes(s)) out.push(s);
    }
    i = j;
  }
  return out;
}

/** Whether the bytes hold ABI followed by a NUL anywhere: what the runtime's strcmp needs to admit a module. */
export function holds(bytes: Uint8Array, abi: string): boolean {
  return abi.length > 0 && Buffer.from(bytes).includes(Buffer.from(abi + "\0"));
}
