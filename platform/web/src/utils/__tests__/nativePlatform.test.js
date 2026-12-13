import { test } from "node:test";
import assert from "node:assert/strict";
import { isNativePlatform } from "../nativePlatform.js";

test("isNativePlatform is true only when Capacitor reports native", () => {
  assert.equal(isNativePlatform({ isNativePlatform: () => true }), true);
  assert.equal(isNativePlatform({ isNativePlatform: () => false }), false);
  assert.equal(isNativePlatform({}), false);
  assert.equal(isNativePlatform(null), false);
  assert.equal(
    isNativePlatform({
      isNativePlatform: () => {
        throw new Error("boom");
      },
    }),
    false
  );
});
