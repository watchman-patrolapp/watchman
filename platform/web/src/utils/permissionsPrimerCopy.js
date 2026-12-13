/**
 * Pure copy for PermissionsPrimerModal, split by audience.
 * Residents get SOS/home-pin/report wording; patrollers and staff keep the
 * existing patrol / live-map wording verbatim. No React or platform imports
 * so the copy contract can be unit-tested in plain Node.
 *
 * @param {{ isResident?: boolean, isNative?: boolean }} args
 */
export function getPermissionsPrimerCopy({ isResident = false, isNative = false } = {}) {
  if (isResident) {
    return {
      isResident: true,
      isNative,
      introLocationDescription: " for SOS alerts, pinning your home, and quick reports",
      introNotificationDescription: " for emergency alerts and neighbourhood notices",
      intro:
        "Two optional permissions help the neighbourhood watch work better: location for SOS alerts, pinning your home, and quick reports, and notifications for emergency alerts and neighbourhood notices.",
      locationBody:
        "Your location is only used when you send an SOS, pin your home on the map, or tap Use my GPS on a report. Watchman never tracks residents in the background.",
      locationBodySecondary: null,
      notificationsBody: isNative
        ? "Allow notifications so you get urgent SOS alerts, neighbourhood notices, and updates on your reports — even when the app is in the background."
        : "Allow browser notifications so you get urgent SOS alerts, neighbourhood notices, and updates on your reports while this tab is open or in the background.",
      notificationsFootnote: "You can turn this off anytime in system or browser settings.",
      locationGrantedToast: "Location enabled for SOS alerts, your home pin, and reports.",
      locationDeniedToast:
        "Location was blocked. You can allow it later in system settings if you want to send an SOS, pin your home, or use GPS on a report.",
      locationNoFixToast:
        "No position returned (common on desktop). Try again on your phone or enable system location.",
      locationUnavailableToast: "Location is not available in this environment.",
      pushGrantedToast: "Alerts enabled for emergency alerts and neighbourhood notices.",
      pushDeniedToast: "Notifications stay off. You can enable them in app settings later.",
      pushUnavailableToast: "Notifications are not available on this build.",
      webGrantedToast: "Browser notifications enabled for emergency alerts and neighbourhood notices.",
      webDeniedToast: "Notifications blocked in the browser. You can change this in the site settings.",
      doneBody:
        "You are ready to use the app. Location and alerts can be changed anytime in Settings on your device.",
    };
  }

  return {
    isResident: false,
    isNative,
    introLocationDescription: " for patrols and maps",
    introNotificationDescription: " for emergency chat alerts",
    intro:
      "Two optional permissions help the neighbourhood watch work better: location for patrols and maps, and notifications for emergency chat alerts.",
    locationBody: "While on patrol, your position can update the live map for coordinators and nearby members.",
    locationBodySecondary:
      "Location is collected only during a signed-on patrol. On the Android app that includes background location while a patrol notification is showing, so the route continues with the screen off. Tracking stops when the patrol ends.",
    notificationsBody: isNative
      ? "Allow notifications so you can get emergency chat alerts and important updates when the app is in the background."
      : "Allow browser notifications if you want alerts for chat and activity while this tab is open or in the background.",
    notificationsFootnote: "You can turn this off anytime in system or browser settings.",
    locationGrantedToast: "Location enabled for patrols and maps.",
    locationDeniedToast:
      "Location was blocked. You can allow it later in system settings when you start a patrol.",
    locationNoFixToast:
      "No position returned (common on desktop). Try again on your phone or enable system location.",
    locationUnavailableToast: "Location is not available in this environment.",
    pushGrantedToast: "Alerts enabled for emergency chat and updates.",
    pushDeniedToast: "Notifications stay off. You can enable them in app settings later.",
    pushUnavailableToast: "Notifications are not available on this build.",
    webGrantedToast: "Browser notifications enabled.",
    webDeniedToast: "Notifications blocked in the browser. You can change this in the site settings.",
    doneBody:
      "You are ready to use the app. Location and alerts can be changed anytime in Settings on your device.",
  };
}
