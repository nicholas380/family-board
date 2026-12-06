import type { Context } from "hono";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { checkAuthorizeRequest, SCOPE, type AuthorizeRequest, type OAuthService } from "../auth/oauth.js";
import { waitText } from "../board/pages.js";
import { Layout } from "../board/Layout.js";
import type { ChatApp } from "../domain/types.js";
import { errorKind, log as defaultLog, type Logger } from "../log.js";

/**
 * OAuth for the ChatGPT plugin and the Claude connector (#190): the
 * discovery documents they read, the sign-in page a person sees once when
 * connecting one, and the token endpoint. The logic is in auth/oauth.ts; MCP itself is routes/mcp.ts.
 */

export interface OAuthDeps {
  oauth: OAuthService;
  /** The service's public URL, e.g. https://family-board-….run.app (no trailing slash). */
  baseUrl: string;
  log?: Logger;
}

/** The MCP endpoint's URL: the resource the assistants' tokens are for. */
export const mcpResource = (baseUrl: string) => `${baseUrl}/mcp`;

/** Where an assistant finds out how to sign in, from /mcp's 401. */
export const resourceMetadataUrl = (baseUrl: string) => `${baseUrl}/.well-known/oauth-protected-resource/mcp`;

/** Mounted at "/": `deps` is null when the board or voice settings aren't set. */
export function oauthRoute(deps: OAuthDeps | null): Hono {
  const route = new Hono();

  if (!deps) {
    route.all("/oauth/*", (c) => c.html(<Message title="Not set up" text="Family Board isn't set up for ChatGPT or Claude yet." />, 503));
    return route;
  }

  const { oauth, baseUrl } = deps;
  const log = deps.log ?? defaultLog;
  const resource = mcpResource(baseUrl);

  // ---- Discovery (RFC 9728, RFC 8414) ----

  const protectedResource = (c: Context) =>
    c.json({
      resource,
      authorization_servers: [baseUrl],
      scopes_supported: [SCOPE],
      bearer_methods_supported: ["header"],
      resource_name: "Family Board",
    });
  route.get("/.well-known/oauth-protected-resource", protectedResource);
  route.get("/.well-known/oauth-protected-resource/mcp", protectedResource);

  route.get("/.well-known/oauth-authorization-server", (c) =>
    c.json({
      issuer: baseUrl,
      authorization_endpoint: `${baseUrl}/oauth/authorize`,
      token_endpoint: `${baseUrl}/oauth/token`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      client_id_metadata_document_supported: true,
      scopes_supported: [SCOPE],
      authorization_response_iss_parameter_supported: true,
    }),
  );

  // ---- Signing in ----

  const back = (request: AuthorizeRequest, params: Record<string, string>) => {
    const url = new URL(request.redirectUri);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    if (request.state !== null) url.searchParams.set("state", request.state);
    url.searchParams.set("iss", baseUrl);
    return url.toString();
  };

  const page = (c: Context, body: Parameters<Context["html"]>[0], status: 200 | 400 | 401 | 429 = 200) => {
    // Never framed, cached or leaked in a Referer.
    c.header("X-Frame-Options", "DENY");
    c.header("Content-Security-Policy", "frame-ancestors 'none'");
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");
    return c.html(body, status);
  };

  route.get("/oauth/authorize", (c) => {
    const checked = checkAuthorizeRequest(c.req.query(), resource);
    if (!checked.ok) {
      if (checked.badClient) {
        log.warn("oauth.bad_client", {});
        return page(c, <Message title="Can't connect" text="This sign-in link isn't from ChatGPT or Claude." />, 400);
      }
      return c.redirect(back(checked.request, { error: checked.error }), 302);
    }
    return page(c, <SignInPage app={checked.request.app} query={c.req.query()} people={oauth.people} name="" />);
  });

  route.post("/oauth/authorize", bodyLimit({ maxSize: 16 * 1024, onError: (c) => c.text("Too large", 413) }), async (c) => {
    const form = strings(await c.req.parseBody());
    const query = pick(form, AUTHORIZE_FIELDS);
    const checked = checkAuthorizeRequest(query, resource);
    if (!checked.ok) {
      if (checked.badClient) {
        return page(c, <Message title="Can't connect" text="This sign-in link isn't from ChatGPT or Claude." />, 400);
      }
      return c.redirect(back(checked.request, { error: checked.error }), 302);
    }
    const name = form.name ?? "";
    const code = (form.code ?? "").replace(/\s/g, "");
    if (form.action === "cancel") return c.redirect(back(checked.request, { error: "access_denied" }), 302);
    if (!oauth.people.includes(name)) {
      return page(c, <SignInPage app={checked.request.app} query={query} people={oauth.people} name="" error="Choose who you are." />, 400);
    }
    if (!/^\d{6}$/.test(code)) {
      return page(c, <SignInPage app={checked.request.app} query={query} people={oauth.people} name={name} error="Type the 6-digit code." />, 400);
    }
    try {
      const result = await oauth.approve(checked.request, name, code);
      if (result.ok) return c.redirect(back(checked.request, { code: result.code }), 302);
      if (result.reason === "locked") {
        return page(c, <Message title="Too many tries" text={`Too many tries, wait ${waitText(result.waitMinutes)} and connect again from ${checked.request.app}.`} />, 429);
      }
      return page(
        c,
        <SignInPage app={checked.request.app} query={query} people={oauth.people} name={name} error="That code didn't work. Wait for the next one and try again." />,
        401,
      );
    } catch (err) {
      log.error("oauth.sign_in_failed", { error: errorKind(err) });
      return page(c, <Message title="Something went wrong" text={`Something went wrong. Please try connecting again from ${checked.request.app}.`} />, 400);
    }
  });

  // ---- Tokens ----

  route.post("/oauth/token", bodyLimit({ maxSize: 16 * 1024, onError: (c) => c.json({ error: "invalid_request" }, 413) }), async (c) => {
    c.header("Cache-Control", "no-store");
    let form: Record<string, string>;
    try {
      form = strings(await c.req.parseBody());
    } catch {
      return c.json({ error: "invalid_request" }, 400);
    }
    try {
      const result = await oauth.token(form);
      if (result.ok) return c.json(result.tokens);
      return c.json({ error: result.error }, result.error === "invalid_client" ? 401 : 400);
    } catch (err) {
      log.error("oauth.token_failed", { error: errorKind(err) });
      return c.json({ error: "server_error" }, 500);
    }
  });

  return route;
}

const AUTHORIZE_FIELDS = ["response_type", "client_id", "redirect_uri", "code_challenge", "code_challenge_method", "state", "resource", "scope"] as const;

function strings(body: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(body)) if (typeof v === "string") out[k] = v;
  return out;
}

function pick(form: Record<string, string>, keys: readonly string[]): Record<string, string | undefined> {
  return Object.fromEntries(keys.filter((k) => form[k] !== undefined).map((k) => [k, form[k]]));
}

const CSS = `
  main { max-width: 560px; }
  fieldset { border: 0; padding: 0; margin: 0 0 20px; }
  legend { font-weight: 700; margin-bottom: 8px; }
  .who label { display: block; padding: 14px 16px; margin: 0 0 8px; border: 2px solid #2E5B45; border-radius: 14px; font-size: 26px; }
  .who input { width: 24px; height: 24px; margin-right: 12px; vertical-align: middle; }
  .code { font-size: 36px; letter-spacing: 8px; width: 7.5em; padding: 8px 12px; border: 2px solid #2E5B45; border-radius: 14px; }
  .btn { font: inherit; font-size: 26px; font-weight: 700; min-height: 64px; padding: 0 28px; margin: 8px 8px 0 0; border: 2px solid #2E5B45; border-radius: 14px; background: #2E5B45; color: #FFF; }
  .btn.secondary { background: transparent; color: #2E5B45; }
  .btn:active { filter: brightness(0.9); }
  .btn:focus-visible, .code:focus-visible { outline: 3px solid #1B1F1C; outline-offset: 2px; }
  .error { color: #9B1C1C; font-weight: bold; }
  .meta { color: #5B574E; font-size: 18px; }
`;

function SignInPage(props: { app: ChatApp; query: Record<string, string | undefined>; people: string[]; name: string; error?: string }) {
  return (
    <Layout title={`Connect ${props.app} to Family Board`}>
      <style dangerouslySetInnerHTML={{ __html: CSS }} />
      <main>
        <h1>Connect {props.app}</h1>
        <p>{props.app} will be able to add tasks, events and shopping to the Family Board as you. It can't change, delete or read anything there.</p>
        {props.error ? <p class="error">{props.error}</p> : null}
        <form method="post" action="/oauth/authorize">
          {AUTHORIZE_FIELDS.map((k) => (props.query[k] !== undefined ? <input type="hidden" name={k} value={props.query[k]} /> : null))}
          <fieldset class="who">
            <legend>Who are you?</legend>
            {props.people.map((p) => (
              <label>
                <input type="radio" name="name" value={p} checked={p === props.name} required />
                {p}
              </label>
            ))}
          </fieldset>
          <p>
            <label>
              Code from the Family Board authenticator app
              <br />
              <input class="code" type="text" name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9 ]{6,7}" maxlength={7} required />
            </label>
          </p>
          <button type="submit" class="btn" name="action" value="connect">
            Connect
          </button>
          <button type="submit" class="btn secondary" name="action" value="cancel" formnovalidate>
            Cancel
          </button>
        </form>
        <p class="meta">You can disconnect it at any time from Screens on the board.</p>
      </main>
    </Layout>
  );
}

function Message(props: { title: string; text: string }) {
  return (
    <Layout title={props.title}>
      <main>
        <h1>{props.title}</h1>
        <p>{props.text}</p>
      </main>
    </Layout>
  );
}
