import {expect, test} from "@playwright/test";
import {Redacted} from "effect";

import {createOidcIdentityProvider} from "../../src/identity/oidc-identity-provider.js";
import {browserLoginKinds, privateTeamBrowserAccess} from "../../src/core/browser-access.js";
import {
  createTestInstallation,
  fetchVersion,
  removeTestInstallation,
  reserveLoopbackPort,
  startTestServer,
} from "../support/runtime-harness.js";
import {startStubOidcProvider} from "../support/stub-oidc-provider.js";
import {publishFiles} from "./review-files-fixture.js";

const administratorEmail = "administrator@example.test";
const clientSecret = "stub-oidc-client-secret-with-entropy";

function page(path: string, body: string) {
  return {
    bytes: new TextEncoder().encode(`<!doctype html><html lang="en"><title>${path}</title>${body}</html>`),
    mediaType: "text/html; charset=utf-8",
    path,
  };
}

async function startTeamFixture(browser: Parameters<Parameters<typeof test>[2]>[0]["browser"]) {
  const installation = await createTestInstallation();
  const provider = await startStubOidcProvider({clientSecret});
  provider.claims.email = administratorEmail;
  const port = await reserveLoopbackPort();
  // The content hosts are subdomains of localhost, so this origin is another
  // host but not another site. Cookies stay host-only either way.
  const applicationOrigin = `http://127.0.0.1:${port}`;
  const server = await startTestServer(installation, {
    applicationOrigin,
    bootstrapAdministratorEmail: administratorEmail,
    browserAccess: privateTeamBrowserAccess(browserLoginKinds.oidc),
    interactiveIdentityProvider: createOidcIdentityProvider({
      applicationOrigin,
      clientId: provider.clientId,
      clientSecret: Redacted.make(clientSecret, {label: "oidc-client-secret"}),
      issuer: provider.issuer,
      scopes: "openid email profile",
    }),
    port,
  });
  const context = await browser.newContext();
  const fixture = {context, installation, page: await context.newPage(), server};
  return {
    fixture,
    provider,
    stop: async () => {
      await context.close();
      await server.stop();
      await provider.stop();
      await removeTestInstallation(installation);
    },
  };
}

const bundle = [
  page("index.html", '<h1>Private report</h1><img alt="" src="pixel.svg">'),
  page("notes/one.html", '<h1>Notes</h1><div style="height: 1600px"></div><h2 id="end">End</h2>'),
  {
    bytes: new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>'),
    mediaType: "image/svg+xml",
    path: "pixel.svg",
  },
];

test.describe("Private links opened directly", () => {
  test("AUTH-045-B: a raw version link signs the reader in once and returns to the same file and fragment", async ({browser}) => {
    const {fixture, provider, stop} = await startTeamFixture(browser);
    try {
      const published = await publishFiles(fixture, bundle);
      const raw = published.links.version;

      await fixture.page.goto(raw);
      await expect(fixture.page.locator("h1")).toHaveText("Private report");
      expect(fixture.page.url()).toBe(raw);
      expect(provider.authorizationRequests()).toHaveLength(1);

      // A lost content session is replaced from the application session.
      await fixture.context.clearCookies({name: /content/u});
      await fixture.page.goto(`${raw}notes/one.html#end`);
      await expect(fixture.page.locator("h1")).toHaveText("Notes");
      expect(fixture.page.url()).toBe(`${raw}notes/one.html#end`);
      await expect(fixture.page.locator("#end")).toBeInViewport();
      expect(provider.authorizationRequests()).toHaveLength(1);

      await fixture.page.goto(`${published.links.artifact}?path=notes%2Fone.html`);
      await expect(fixture.page).toHaveURL(/\/review\?/u);
      const preview = fixture.page.frameLocator(".as-artifact-frame").frameLocator("iframe");
      await expect(preview.locator("h1")).toHaveText("Notes");

      // A signed-out reader of the stable link gets the same single sign-in.
      await fixture.context.clearCookies();
      await fixture.page.goto(published.links.artifact);
      await expect(preview.locator("h1")).toHaveText("Private report");
      expect(provider.authorizationRequests()).toHaveLength(2);
    } finally {
      await stop();
    }
  });

  test("AUTH-045-F: only a page load is sent to sign-in, and signing in does not widen access", async ({browser}) => {
    const {fixture, provider, stop} = await startTeamFixture(browser);
    const {server} = fixture;
    const navigation = {
      Accept: "text/html", "Sec-Fetch-Dest": "document", "Sec-Fetch-Mode": "navigate",
    };
    try {
      const published = await publishFiles(fixture, bundle);
      const raw = published.links.version;
      const refusals: readonly (readonly [string, HeadersInit, string])[] = [
        ["GET", {}, raw],
        ["HEAD", navigation, raw],
        ["GET", {Accept: "image/*", "Sec-Fetch-Dest": "image"}, `${raw}pixel.svg`],
        ["GET", {...navigation, "Sec-Fetch-Dest": "iframe"}, raw],
        ["GET", {...navigation, "Sec-Fetch-Mode": "cors", "Sec-Fetch-Dest": "empty"}, raw],
        ["GET", {}, published.links.artifact],
      ];
      const refused = await Promise.all(refusals.map(([method, headers, url]) =>
        fetchVersion(server, url, method, headers)
      ));
      expect(refused.map(({status}) => status)).toEqual(refusals.map(() => 401));

      // The signed-out hop reveals nothing and answers alike for any token.
      const unknown = "0".repeat(36);
      const hops = await Promise.all([new URL(raw).hostname.split(".")[0] ?? "", unknown].map((token) =>
        fetchVersion(server, `${server.baseUrl}/auth/content/${token}`, "GET", navigation)
      ));
      for (const hop of hops) {
        expect(hop.status).toBe(302);
        expect(hop.headers.get("location")).toMatch(/^\/auth\/login\?returnTo=%2Fauth%2Fcontent%2F/u);
        expect(hop.headers.get("cache-control")).toBe("private, no-store");
      }

      // Signed in, an unknown version is missing and a bad path is refused.
      await fixture.page.goto(raw);
      await expect(fixture.page.locator("h1")).toHaveText("Private report");
      const missing = await fixture.page.goto(`${server.baseUrl}/auth/content/${unknown}`);
      expect(missing?.status()).toBe(404);
      const token = new URL(raw).hostname.split(".")[0] ?? "";
      const escaped = await fixture.page.goto(
        `${server.baseUrl}/auth/content/${token}?path=${encodeURIComponent("../other")}`,
      );
      expect(escaped?.status()).toBe(422);

      // Another member's sign-in does not open the owner's restricted version.
      const session = await fixture.page.request.get(`${server.baseUrl}/api/v1/session`);
      expect(session.status()).toBe(200);
      const csrf = (await fixture.context.cookies(server.baseUrl))
        .find(({name}) => name.includes("csrf"))?.value ?? "";
      const admitted = await fixture.page.request.post(`${server.baseUrl}/api/v1/members`, {
        data: {displayName: "Reader", email: "reader@example.test", role: "member"},
        headers: {
          "Idempotency-Key": "admit-reader-for-raw-links",
          Origin: server.baseUrl,
          "Sec-Fetch-Mode": "cors",
          "Sec-Fetch-Site": "same-origin",
          "X-CSRF-Token": csrf,
        },
      });
      expect(admitted.ok(), await admitted.text()).toBe(true);
      const restricted = await fixture.page.request.patch(
        `${server.baseUrl}/api/v1/artifacts/${published.artifact.id}/access`,
        {
          data: {accessSetting: "restricted", expectedCurrentVersionId: published.version.id},
          headers: {
            "Idempotency-Key": "restrict-raw-link-version",
            Origin: server.baseUrl,
            "Sec-Fetch-Mode": "cors",
            "Sec-Fetch-Site": "same-origin",
            "X-CSRF-Token": csrf,
          },
        },
      );
      expect(restricted.ok(), await restricted.text()).toBe(true);
      await fixture.context.clearCookies();
      provider.claims.email = "reader@example.test";
      provider.claims.subject = "stub-oidc-subject-reader";
      expect((await fixture.page.goto(raw))?.status()).toBe(404);
      expect((await fixture.page.goto(published.links.artifact))?.status()).toBe(404);
    } finally {
      await stop();
    }
  });
});
