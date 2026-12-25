import * as Atom from "effect/reactivity/Atom";

import { APP_VERSION, HOSTED_APP_CHANNEL } from "~/branding";
import { environmentCatalog } from "~/connection/catalog";
import { isElectron } from "~/env";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { serverEnvironment } from "~/state/server";
import { newerServedBuild } from "./servedBuild.logic";
import { updateEverythingRunAtom } from "./updateEverythingRun";

// duhell: a browser page is the build of the server that served it. Once that server runs a newer
// build (updated from here, from another client, or by hand), the page reloads into it, after any
// update run here has finished. Once per build, so a server still handing out the old page cannot
// loop it (DUHELL.md, "Update check in the browser").
const SERVED_BUILD_RELOAD_KEY = "t3code:served-build-reload:v1";
const SERVED_BUILD_RELOAD_DELAY_MS = 1_000;

function servesThisPage(httpBaseUrl: string): boolean {
  try {
    return new URL(httpBaseUrl).origin === window.location.origin;
  } catch {
    return false;
  }
}

const newerServedBuildAtom = Atom.make((get): string | null => {
  if (isElectron || HOSTED_APP_CHANNEL !== null || import.meta.env.DEV) return null;
  for (const [environmentId, entry] of get(environmentCatalog.catalogValueAtom).entries) {
    if (entry.target._tag !== "PrimaryConnectionTarget") continue;
    if (!servesThisPage(entry.target.httpBaseUrl)) return null;
    return newerServedBuild(
      APP_VERSION,
      get(serverEnvironment.configValueAtom(environmentId))?.environment.serverVersion,
    );
  }
  return null;
}).pipe(Atom.withLabel("served-build-newer"));

function servedBuildReloaded(build: string): boolean {
  try {
    return window.sessionStorage.getItem(SERVED_BUILD_RELOAD_KEY) === build;
  } catch {
    // Without storage nothing stops a reload loop, so never reload.
    return true;
  }
}

export function servedBuildReloadPending(): boolean {
  const build = appAtomRegistry.get(newerServedBuildAtom);
  return build !== null && !servedBuildReloaded(build);
}

export function startServedBuildReload(): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const check = () => {
    clearTimeout(timer);
    if (!servedBuildReloadPending() || appAtomRegistry.get(updateEverythingRunAtom) !== null) {
      return;
    }
    // Lets a run that just closed save its result for the reloaded page first.
    timer = setTimeout(() => {
      const build = appAtomRegistry.get(newerServedBuildAtom);
      if (build === null || servedBuildReloaded(build)) return;
      if (appAtomRegistry.get(updateEverythingRunAtom) !== null) return;
      try {
        window.sessionStorage.setItem(SERVED_BUILD_RELOAD_KEY, build);
      } catch {
        return;
      }
      window.location.reload();
    }, SERVED_BUILD_RELOAD_DELAY_MS);
  };
  const stopBuild = appAtomRegistry.subscribe(newerServedBuildAtom, check, { immediate: true });
  const stopRun = appAtomRegistry.subscribe(updateEverythingRunAtom, check);
  return () => {
    clearTimeout(timer);
    stopBuild();
    stopRun();
  };
}
