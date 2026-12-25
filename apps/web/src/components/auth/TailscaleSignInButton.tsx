import { T } from "gt-react";
import { useEffect, useState } from "react";

import { Button } from "../ui/button";

// duhell: the server offers sign-in with the Tailscale identity its Serve vouches for.
const TAILSCALE_SIGN_IN_PATH = "/api/auth/tailscale";

/** Whether the server serving this page signs devices in through Tailscale. */
function useTailscaleSignInAvailable(): boolean {
  const [available, setAvailable] = useState(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks the server once whether it offers the sign-in
  useEffect(() => {
    let cancelled = false;
    void fetch(`${TAILSCALE_SIGN_IN_PATH}?check=1`, { signal: AbortSignal.timeout(10_000) })
      .then((response) => (response.ok ? response.json() : null))
      .then((body: unknown) => {
        if (cancelled) return;
        setAvailable(
          typeof body === "object" &&
            body !== null &&
            (body as { readonly available?: unknown }).available === true,
        );
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);
  return available;
}

export function TailscaleSignInButton({ disabled }: { readonly disabled: boolean }) {
  if (!useTailscaleSignInAvailable()) return null;
  return (
    <div className="mt-6">
      <Button
        disabled={disabled}
        onClick={() => window.location.assign(TAILSCALE_SIGN_IN_PATH)}
        size="sm"
      >
        <T>Sign in with Tailscale</T>
      </Button>
    </div>
  );
}
