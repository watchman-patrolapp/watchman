import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const read = (...parts) => readFileSync(join(here, ...parts), "utf8");

const dashboard = read("..", "AdminDashboard.jsx");
const menu = read("..", "..", "components", "admin", "AdminToolsMenu.jsx");
const appRoutes = read("..", "..", "routes", "AppRoutes.jsx");
const lazyPages = read("..", "..", "routes", "lazyPages.js");

const panels = [
  {
    label: "Countries",
    path: "/admin/countries",
    page: "AdminCountries.jsx",
    panel: "CountriesAdminSection",
    lazy: "AdminCountries",
  },
  {
    label: "Push New Version Alert",
    path: "/admin/push-version-alert",
    page: "AdminPushVersionAlert.jsx",
    panel: "AppUpdatePushPanel",
    lazy: "AdminPushVersionAlert",
  },
  {
    label: "Play Integrity Verdicts",
    path: "/admin/play-integrity",
    page: "AdminPlayIntegrity.jsx",
    panel: "PlayIntegrityPanel",
    lazy: "AdminPlayIntegrity",
  },
];

test("Admin Dashboard no longer renders the three global panels inline", () => {
  for (const { panel } of panels) {
    assert.doesNotMatch(dashboard, new RegExp(panel));
  }
  assert.doesNotMatch(dashboard, /canManageCountries/);
});

test("AdminToolsMenu PLATFORM group links to the dedicated pages behind the global-admin guard", () => {
  for (const { label, path } of panels) {
    assert.match(
      menu,
      new RegExp(`label: "${label}"[\\s\\S]*?to: "${path}"[\\s\\S]*?show: isGlobalAppUser \\|\\| isPlatformConsoleUser`),
    );
  }
});

test("each dedicated page wraps its panel with an Admin Dashboard back link", () => {
  for (const { page, panel } of panels) {
    const source = read("..", page);
    assert.match(source, new RegExp(`import ${panel} from`));
    assert.match(source, /backTo="\/admin"/);
    assert.match(source, /backLabel="← Admin Dashboard"/);
    assert.match(source, /dark:bg-gray-900/);
  }
});

test("dedicated routes are lazy-loaded and guarded like other global-admin routes", () => {
  for (const { path, lazy } of panels) {
    assert.match(lazyPages, new RegExp(`export const ${lazy} = lazy\\(\\(\\) => import\\("\\.\\./pages/${lazy}"\\)\\)`));
    assert.match(
      appRoutes,
      new RegExp(`path="${path}"[\\s\\S]*?<RequireRole allowedRoles=\\{GLOBAL_APP_ROLES\\} allowPlatformConsole>[\\s\\S]*?<${lazy} />`),
    );
  }
});

test("Pilot readiness page, route, and menu button are removed", () => {
  assert.equal(existsSync(join(here, "..", "PilotReadiness.jsx")), false);
  assert.doesNotMatch(menu, /pilot-readiness|Pilot readiness/);
  assert.doesNotMatch(appRoutes, /PilotReadiness|pilot-readiness/);
  assert.doesNotMatch(lazyPages, /PilotReadiness/);
});
