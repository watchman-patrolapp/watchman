import assert from "node:assert/strict";
import test from "node:test";
import { getPermissionsPrimerCopy } from "../permissionsPrimerCopy.js";

function allText(copy) {
  return Object.values(copy).filter((v) => typeof v === "string").join("\n");
}

test("resident copy explains SOS, home pin and reports without patrol wording", () => {
  const copy = getPermissionsPrimerCopy({ isResident: true, isNative: true });
  assert.equal(
    copy.locationBody,
    "Your location is only used when you send an SOS, pin your home on the map, or tap Use my GPS on a report. Watchman never tracks residents in the background.",
  );
  assert.match(copy.intro, /location for SOS alerts, pinning your home, and quick reports/);
  assert.match(copy.intro, /notifications for emergency alerts and neighbourhood notices/);
  assert.match(copy.notificationsBody, /urgent SOS alerts/);
  assert.match(copy.notificationsBody, /neighbourhood notices/);
  assert.match(copy.notificationsBody, /updates on your reports/);

  const text = allText(copy);
  assert.doesNotMatch(text, /While on patrol/);
  assert.doesNotMatch(text, /start a patrol/);
  assert.doesNotMatch(text, /signed-on patrol/);
  assert.doesNotMatch(text, /live map/);
});

test("resident toasts are resident-appropriate on native and web", () => {
  const native = getPermissionsPrimerCopy({ isResident: true, isNative: true });
  assert.match(native.locationGrantedToast, /SOS alerts, your home pin, and reports/);
  assert.match(native.locationDeniedToast, /send an SOS, pin your home, or use GPS on a report/);
  assert.doesNotMatch(native.locationDeniedToast, /start a patrol/);
  assert.match(native.pushGrantedToast, /emergency alerts and neighbourhood notices/);

  const web = getPermissionsPrimerCopy({ isResident: true, isNative: false });
  assert.match(web.webGrantedToast, /emergency alerts and neighbourhood notices/);
  assert.match(web.notificationsBody, /browser notifications/);
});

test("patroller copy preserves the exact existing patrol and live-map wording", () => {
  const copy = getPermissionsPrimerCopy({ isResident: false, isNative: true });
  assert.match(copy.locationBody, /While on patrol, your position can update the live map/);
  assert.match(copy.locationBodySecondary, /collected only during a signed-on patrol/);
  assert.match(copy.locationBodySecondary, /Tracking stops when the patrol ends/);
  assert.equal(copy.introLocationDescription, " for patrols and maps");
  assert.equal(copy.introNotificationDescription, " for emergency chat alerts");
  assert.equal(copy.locationGrantedToast, "Location enabled for patrols and maps.");
  assert.equal(
    copy.locationDeniedToast,
    "Location was blocked. You can allow it later in system settings when you start a patrol.",
  );
  assert.equal(copy.pushGrantedToast, "Alerts enabled for emergency chat and updates.");
  assert.equal(
    copy.notificationsBody,
    "Allow notifications so you can get emergency chat alerts and important updates when the app is in the background.",
  );

  const web = getPermissionsPrimerCopy({ isResident: false, isNative: false });
  assert.equal(
    web.notificationsBody,
    "Allow browser notifications if you want alerts for chat and activity while this tab is open or in the background.",
  );
  assert.equal(web.webGrantedToast, "Browser notifications enabled.");
});

test("defaults to patroller wording when no audience is specified", () => {
  const copy = getPermissionsPrimerCopy();
  assert.equal(copy.isResident, false);
  assert.match(allText(copy), /While on patrol/);
});
