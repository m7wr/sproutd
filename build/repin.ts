// Maintainer-only update of the open native-host pin in inputs/expected*.json.
// Keeps every other field and the file's formatting; refuses a changed runtime digest.
export type GenerationDigests = {
  abi: string;
  "module-a.so": string;
  "libsprout-native.so": string;
  "native-host": string;
};

type Pins = {
  generation?: Partial<GenerationDigests>;
  "native-host-open"?: string;
  [key: string]: unknown;
};

const SOURCE_DIGESTS = ["abi", "module-a.so", "libsprout-native.so"] as const;

/** Return the updated JSON text, or null when native-host-open already matches got.native-host. */
export function repinNativeHostOpen(text: string, got: GenerationDigests, file: string): string | null {
  let pins: Pins;
  try {
    pins = JSON.parse(text) as Pins;
  } catch {
    throw new Error(`${file}: not valid JSON`);
  }
  if (!pins || typeof pins !== "object" || !pins.generation || typeof pins.generation !== "object") {
    throw new Error(`${file}: no generation block to keep`);
  }
  for (const key of SOURCE_DIGESTS) {
    if (pins.generation[key] !== got[key]) {
      throw new Error(`${file}: ${key} differs from the pinned generation; repin only updates native-host-open`);
    }
  }
  if (pins["native-host-open"] === got["native-host"]) return null;
  return `${JSON.stringify({ ...pins, "native-host-open": got["native-host"] }, null, 2)}\n`;
}
