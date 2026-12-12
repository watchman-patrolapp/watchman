import { assertEquals } from "jsr:@std/assert@1";
import { isCriticalChatRecord } from "./chatNotify.ts";

Deno.test('F24: resident text "SOS help" with is_critical false is NOT critical', () => {
  assertEquals(
    isCriticalChatRecord({
      visibility: "resident",
      text: "SOS help",
      is_critical: false,
    }),
    false,
  );
  assertEquals(
    isCriticalChatRecord({
      visibility: "resident",
      text: "SOS",
      is_critical: false,
    }),
    false,
  );
  assertEquals(
    isCriticalChatRecord({ visibility: "resident", text: "sos please help" }),
    false,
  );
});

Deno.test("F24: trusted is_critical true IS critical (Batch 8 SOS rows)", () => {
  assertEquals(
    isCriticalChatRecord({
      visibility: "patrol",
      text: "anything",
      is_critical: true,
    }),
    true,
  );
  assertEquals(
    isCriticalChatRecord({
      visibility: "patrol",
      text: "SOS help",
      is_critical: true,
    }),
    true,
  );
});

Deno.test("F24: only boolean true escalates; lookalikes do not", () => {
  assertEquals(
    isCriticalChatRecord({ is_critical: "true", text: "hi" }),
    false,
  );
  assertEquals(isCriticalChatRecord({ is_critical: 1, text: "hi" }), false);
  assertEquals(isCriticalChatRecord(null), false);
  assertEquals(isCriticalChatRecord(undefined), false);
  assertEquals(isCriticalChatRecord({}), false);
});