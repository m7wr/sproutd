// The two survey rules bench.ts applies to an app's own request, kept here so a test can load them (bench.ts runs on import).

/** The body sproutd's own front end answers with when no app owns the Host (src/native-host.cpp, `404 Not Found`). */
export const SPROUTD_NOT_FOUND = "app not found";

/**
 * The survey's pass rule: the app answered HTTP. Only sproutd's own `app not found` 404 is a failure, because it means the
 * request never reached an app. An app that answers 404 by its own rule is up, and so is any other status.
 */
export function surveyAnswered(engine: string, r: { status: number; body: string }): boolean {
  if (r.status <= 0) return false;
  return !(engine === "sproutd" && r.status === 404 && r.body === SPROUTD_NOT_FOUND);
}

/** The headers to send for a survey request: the app's own, with any Host replaced by the harness's own when the engine routes by Host. */
export function surveyHeaders(own: Record<string, string> | undefined, host: string | undefined): Record<string, string> {
  const headers: Record<string, string> = { ...(own ?? {}) };
  if (host) {
    for (const k of Object.keys(headers)) if (k.toLowerCase() === "host") delete headers[k];
    headers.host = host;
  }
  return headers;
}
