import { useCallback, useEffect, useRef, useState } from "react";
import { useLocation } from "react-router-dom";
import { Capacitor } from "@capacitor/core";
import { useAuth } from "../../auth/useAuth";
import { useTermsGateDecision } from "../../auth/useTermsGate";
import WhatsNewSheet from "../WhatsNewSheet";
import { CURRENT_RELEASE } from "../../utils/releaseNotes";
import {
  WHATS_NEW_OPEN_EVENT,
  getSeenWhatsNewVersion,
  markWhatsNewSeen,
  resolveEffectiveVersion,
  shouldShowWhatsNew,
} from "../../utils/whatsNew";
import { permissionsPrimerWasDismissed } from "../../utils/permissionsPrimerStorage";

export const PERMISSIONS_PRIMER_DISMISSED_EVENT = "watchman-permissions-primer-dismissed";

/**
 * Auto-shows the "What's New" sheet once per version for signed-in users.
 * Never on auth/SOS routes, while the terms gate is pending, or underneath
 * the first-run permissions primer. Reopenable via the WHATS_NEW_OPEN_EVENT
 * (dispatched by the About/Profile "What's New" triggers).
 */
export default function WhatsNewHost() {
  const { user, sessionReady } = useAuth();
  const { decision } = useTermsGateDecision();
  const { pathname } = useLocation();
  const [open, setOpen] = useState(false);
  const [version, setVersion] = useState(CURRENT_RELEASE.version);
  const [primerDismissed, setPrimerDismissed] = useState(false);
  const versionRef = useRef(CURRENT_RELEASE.version);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      let infoVersion = "";
      try {
        if (Capacitor.isNativePlatform()) {
          const { App } = await import("@capacitor/app");
          infoVersion = (await App.getInfo())?.version || "";
        }
      } catch {
        infoVersion = "";
      }
      if (cancelled) return;
      const effective = resolveEffectiveVersion({
        infoVersion,
        fallbackVersion: CURRENT_RELEASE.version,
      });
      versionRef.current = effective || CURRENT_RELEASE.version;
      setVersion(versionRef.current);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    void permissionsPrimerWasDismissed().then((dismissed) => {
      if (!cancelled) setPrimerDismissed(Boolean(dismissed));
    });
    const onDismissed = () => {
      void permissionsPrimerWasDismissed().then((dismissed) => {
        if (!cancelled && dismissed) setPrimerDismissed(true);
      });
    };
    window.addEventListener(PERMISSIONS_PRIMER_DISMISSED_EVENT, onDismissed);
    window.addEventListener("storage", onDismissed);
    return () => {
      cancelled = true;
      window.removeEventListener(PERMISSIONS_PRIMER_DISMISSED_EVENT, onDismissed);
      window.removeEventListener("storage", onDismissed);
    };
  }, [user?.id]);

  useEffect(() => {
    if (!primerDismissed) return;
    const eligible = shouldShowWhatsNew({
      isAuthenticated: Boolean(sessionReady && user?.id),
      pathname,
      effectiveVersion: versionRef.current,
      releaseVersion: CURRENT_RELEASE.version,
      seenVersion: getSeenWhatsNewVersion(),
      termsPending: decision === "ask",
    });
    if (eligible) setOpen(true);
  }, [sessionReady, user?.id, pathname, decision, primerDismissed, version]);

  useEffect(() => {
    const onOpen = () => setOpen(true);
    window.addEventListener(WHATS_NEW_OPEN_EVENT, onOpen);
    return () => window.removeEventListener(WHATS_NEW_OPEN_EVENT, onOpen);
  }, []);

  const handleClose = useCallback(() => {
    markWhatsNewSeen(versionRef.current);
    setOpen(false);
  }, []);

  if (!sessionReady || !user?.id) return null;
  return <WhatsNewSheet open={open} version={version} onClose={handleClose} />;
}
