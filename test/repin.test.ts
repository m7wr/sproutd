import { expect, test } from "bun:test";
import { repinNativeHostOpen, type GenerationDigests } from "../build/repin";

const got: GenerationDigests = {
  abi: "abi-1",
  "module-a.so": "module-1",
  "libsprout-native.so": "runtime-1",
  "native-host": "host-new",
};

const pins = {
  note: "keep me",
  generation: {
    abi: "abi-1",
    "module-a.so": "module-1",
    "libsprout-native.so": "runtime-1",
    "native-host": "host-hardened",
  },
  "native-host-open": "host-old",
};

test("updates only native-host-open and keeps the rest and trailing newline", () => {
  const updated = repinNativeHostOpen(`${JSON.stringify(pins, null, 2)}\n`, got, "inputs/expected.json");
  expect(updated).not.toBeNull();
  expect(updated!.endsWith("\n")).toBe(true);
  const parsed = JSON.parse(updated!);
  expect(parsed).toEqual({ ...pins, "native-host-open": "host-new" });
  expect(updated).toBe(`${JSON.stringify({ ...pins, "native-host-open": "host-new" }, null, 2)}\n`);
});

test("returns null when the pin already matches", () => {
  const current = { ...pins, "native-host-open": "host-new" };
  expect(repinNativeHostOpen(JSON.stringify(current), got, "inputs/expected.json")).toBeNull();
});

test("refuses a change in any runtime digest", () => {
  const changed = { ...got, abi: "abi-2" };
  expect(() => repinNativeHostOpen(JSON.stringify(pins), changed, "inputs/expected.json")).toThrow(/abi differs/);
});

test("refuses invalid JSON and missing generation", () => {
  expect(() => repinNativeHostOpen("{", got, "inputs/expected.json")).toThrow(/not valid JSON/);
  expect(() => repinNativeHostOpen(JSON.stringify({ "native-host-open": "x" }), got, "inputs/expected.json")).toThrow(/no generation block/);
});
