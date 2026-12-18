import {expect, test} from "@playwright/test";

import {listThreadsOverApi} from "./comment-api.js";
import {
  type BrowserFixture,
  localLogin,
  startBrowserFixture,
  stopBrowserFixture,
} from "./browser-fixture.js";
import {publishFiles} from "./review-files-fixture.js";

function page(path: string, body: string) {
  return {
    bytes: new TextEncoder().encode(`<!doctype html><html lang="en"><title>${path}</title>${body}</html>`),
    mediaType: "text/html; charset=utf-8",
    path,
  };
}

const spacer = '<div style="height: 1600px"></div>';

const report = page("index.html", `<h1>Report</h1>
  <a id="source" href="src/reviewer's%20notes.md.html#s1">Literature review</a>
  <a id="missing" href="src/absent.html">Missing source</a>
  <a id="data" href="src/data.json">Data</a>
  <a id="other-site" href="https://blocked.example/">Other site</a>
  <a id="new-tab" href="src/reviewer's%20notes.md.html" target="_blank">New tab</a>
  <a id="owned" href="src/reviewer's%20notes.md.html">Authored action</a>
  <a id="self" href="index.html#end">End of this file</a>
  <svg width="200" height="30"><a id="svg-self" href="#end"><text y="20">End from diagram</text></a></svg>
  <svg width="200" height="30"><a id="svg-source" href="src/reviewer's%20notes.md.html"><text y="20">Source from diagram</text></a></svg>
  ${spacer}<h2 id="end">End</h2>
  <script>
    document.getElementById("owned").addEventListener("click", (event) => {
      event.preventDefault();
      event.target.textContent = "Handled";
    });
  </script>`);

const files = [
  report,
  page("src/reviewer's notes.md.html", `<h1>Sources</h1><a id="own" href="reviewer%27s notes.md.html#s1">Section one</a><a id="back" href="../">Back to report</a>
    <ol id="hashes"></ol>
    <script>addEventListener("hashchange", () => {
      document.getElementById("hashes").append(Object.assign(document.createElement("li"), {textContent: location.hash}));
    });</script>
    ${spacer}<h2 id="s1">Section one</h2>${spacer}`),
  {bytes: new TextEncoder().encode("{}"), mediaType: "application/json", path: "src/data.json"},
];

async function openReport(fixture: BrowserFixture, entry = files) {
  const published = await publishFiles(fixture, entry, {mode: "interact"});
  await localLogin(fixture);
  await fixture.page.goto(
    `${fixture.server.baseUrl}/review?project=prj_default&artifact=${published.artifact.id}&version=${published.version.id}`,
  );
  const preview = fixture.page.frameLocator(".as-artifact-frame").frameLocator("iframe");
  await expect(preview.locator("h1")).toBeVisible();
  const selectedPath = () => new URL(fixture.page.url()).searchParams.get("path");
  return {preview, published, selectedPath};
}

// The trace recorder evaluates in every frame, which grants the user activation
// one of these tests needs to be absent.
test.use({trace: "off"});

test.describe("Review links between an artifact's own files", () => {
  test("CMT-024-B: a link to another file selects it at its fragment, keeps comments working, and Back returns", async ({browser}) => {
    const fixture = await startBrowserFixture(browser);
    try {
      const {preview, published, selectedPath} = await openReport(fixture);

      await preview.locator("#source").click();
      await expect(preview.locator("h1")).toHaveText("Sources");
      expect(selectedPath()).toBe("src/reviewer's notes.md.html");
      expect(await preview.locator("body").evaluate(() => window.location.href)).toBe("about:srcdoc#s1");
      await expect(preview.locator("#s1")).toBeInViewport();
      await expect(preview.locator("#hashes li")).toHaveText(["#s1"]);

      await fixture.page.getByRole("button", {name: "Annotate mode"}).click();
      await preview.locator("#s1").click();
      await fixture.page.getByRole("textbox", {name: "Comment on selection"}).fill("Cite this section.");
      await fixture.page.getByRole("button", {name: "Post comment"}).click();
      await expect(fixture.page.getByRole("article").filter({hasText: "Cite this section."})).toBeVisible();
      const threads = await listThreadsOverApi(fixture, published.artifact.id);
      expect(threads.map(({path}) => path)).toEqual(["src/reviewer's notes.md.html"]);

      await fixture.page.goBack();
      await expect(preview.locator("h1")).toHaveText("Report");
      await fixture.page.goForward();
      await expect(preview.locator("h1")).toHaveText("Sources");

      await fixture.page.getByRole("button", {name: "Interact mode"}).click();
      await preview.locator("#own").click();
      await expect(preview.locator("#s1")).toBeInViewport();
      await preview.locator("body").evaluate(() => window.scrollTo(0, 0));
      await preview.locator("#back").click();
      await expect(preview.locator("h1")).toHaveText("Report");
      await preview.locator("#svg-source").click();
      await expect(preview.locator("h1")).toHaveText("Sources");
      await preview.locator("#back").click();
      await expect(preview.locator("h1")).toHaveText("Report");
      await preview.locator("#self").click();
      await expect(preview.locator("#end")).toBeInViewport();
      await preview.locator("body").evaluate(() => window.scrollTo(0, 0));
      await preview.locator("#svg-self").click();
      await expect(preview.locator("#end")).toBeInViewport();
      expect(selectedPath()).toBe("index.html");
    } finally {
      await stopBrowserFixture(fixture);
    }
  });

  test("CMT-024-F: missing files, unpreviewable files, other sites, and forged messages never leave the sandbox or the version", async ({browser}) => {
    const fixture = await startBrowserFixture(browser);
    const {page: tab} = fixture;
    try {
      const opened: string[] = [];
      fixture.context.on("page", (created) => opened.push(created.url()));
      const contentNavigations: string[] = [];
      tab.on("request", (request) => {
        if (request.isNavigationRequest() && request.url().includes("//review-")) {
          contentNavigations.push(request.url());
        }
      });
      const {preview, selectedPath} = await openReport(fixture);

      await preview.locator("#owned").click();
      await expect(preview.locator("#owned")).toHaveText("Handled");
      await preview.locator("#new-tab").click();
      expect(selectedPath()).toBeNull();

      await preview.locator("#missing").click();
      await expect(tab.getByRole("heading", {name: "File not found"})).toBeVisible();
      await tab.goBack();
      await expect(preview.locator("h1")).toHaveText("Report");
      await preview.locator("#data").click();
      await expect(tab.getByRole("heading", {name: "Preview not supported"})).toBeVisible();
      await expect(tab.getByRole("link", {name: "Download file"})).toBeVisible();
      await tab.goBack();
      await expect(preview.locator("h1")).toHaveText("Report");

      // A document can post the relay message itself. After a gesture it may
      // select a file of its own version, never open a web address from outside
      // the sandbox.
      await preview.locator("#owned").click();
      await expect(preview.locator("#owned")).toHaveText("Handled");
      await preview.locator("body").evaluate(() => {
        window.parent.postMessage({
          kind: "external", target: "https://blocked.example/", type: "as-markdown-link",
        }, "*");
        window.parent.postMessage({
          kind: "path", target: "../../api/v1/session", type: "as-markdown-link",
        }, "*");
      });
      await expect(tab.getByRole("heading", {name: "File not found"})).toBeVisible();
      expect(selectedPath()).toBe("../../api/v1/session");
      expect(new URL(tab.url()).pathname).toBe("/review");
      expect(opened).toEqual([]);
      expect(contentNavigations).toEqual([]);

      // Without a gesture it selects nothing. Every locator and evaluation
      // counts as a gesture here, so watch only the network and the address.
      const forger = await publishFiles(fixture, [page("index.html", `<h1>Forger</h1><script>
        parent.postMessage({kind: "path", target: "src/absent.html", type: "as-markdown-link"}, "*");
        new Image().src = "ran.svg";
      </script>`)], {mode: "interact", name: "Forger"});
      const ran = tab.waitForRequest(/ran\.svg$/u);
      await tab.goto(
        `${fixture.server.baseUrl}/review?project=prj_default&artifact=${forger.artifact.id}&version=${forger.version.id}`,
      );
      await ran;
      await tab.waitForTimeout(1_000);
      expect(selectedPath()).toBeNull();
    } finally {
      await stopBrowserFixture(fixture);
    }
  });
});
