import {
  SourceControlProviderKind,
  type SourceControlRepositoryOrigin,
} from "@t3tools/contracts/sourceControl";
import { expect, it } from "vite-plus/test";

import "~/index.css";

import { render } from "../../../test/render";
import { RepositoryOriginMarks, RepositoryOriginRowView } from "./ThreadRepositoryOrigin";

const github = SourceControlProviderKind.make("github");

const origin = (
  owner: string,
  name: string,
  facts: SourceControlRepositoryOrigin["facts"],
): SourceControlRepositoryOrigin => ({
  provider: github,
  host: "github.com",
  owner,
  name,
  webUrl: `https://github.com/${owner}/${name}`,
  facts,
});

const ownPrivate = origin("acme", "widgets", {
  visibility: "private",
  ownerKind: "user",
  ownedByViewer: true,
});
const orgPublic = origin("octo-org", "app", {
  visibility: "public",
  ownerKind: "organization",
  ownedByViewer: false,
});

it("names a single repository and says it is private and the user's own", async () => {
  await using screen = await render(
    <div className="w-80">
      <RepositoryOriginRowView origin={ownPrivate} fallbackName="widgets" />
    </div>,
  );
  const row = screen.getByRole("group", { name: /^Repository acme\/widgets/ });
  await expect.element(row).toBeVisible();
  await expect.element(screen.getByText("acme/widgets", { exact: true })).toBeVisible();
  await expect.element(screen.getByRole("img", { name: "Private" })).toBeVisible();
  await expect.element(screen.getByRole("img", { name: "Your own account" })).toBeVisible();
  // The same 32px as every other row in the panel.
  expect(row.element().getBoundingClientRect().height).toBe(32);
});

it("marks a public repository in the warning color and names its organization", async () => {
  await using screen = await render(
    <RepositoryOriginRowView origin={orgPublic} fallbackName="app" />,
  );
  await expect.element(screen.getByRole("img", { name: "Public" })).toHaveClass("text-warning");
  await expect
    .element(screen.getByRole("img", { name: "Organization octo-org" }))
    .toHaveClass("text-muted-foreground");
});

it("says when a repository is not on GitHub", async () => {
  const otherHost: SourceControlRepositoryOrigin = {
    provider: SourceControlProviderKind.make("unknown"),
    host: "git.example.test",
    facts: null,
  };
  await using screen = await render(
    <>
      <RepositoryOriginRowView origin={null} fallbackName="scratch-tool" />
      <RepositoryOriginRowView origin={otherHost} fallbackName="tool" />
    </>,
  );
  await expect.element(screen.getByText("scratch-tool", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("Local only", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("git.example.test", { exact: true })).toBeVisible();
  expect(screen.container.querySelectorAll("[role=img]")).toHaveLength(0);
});

it("shows only the remote when GitHub could not say more", async () => {
  await using screen = await render(
    <RepositoryOriginRowView origin={origin("acme", "signed-out", null)} fallbackName="x" />,
  );
  await expect.element(screen.getByText("acme/signed-out", { exact: true })).toBeVisible();
  expect(screen.container.querySelectorAll("[role=img]")).toHaveLength(0);
});

it("gives each listed repository its own marks, and says where a local one lives", async () => {
  await using screen = await render(
    <div className="flex w-96 flex-col">
      <RepositoryOriginMarks origin={ownPrivate} showPlace />
      <RepositoryOriginMarks origin={orgPublic} showPlace />
      <RepositoryOriginMarks origin={null} showPlace />
    </div>,
  );
  await expect.element(screen.getByRole("img", { name: "Private" })).toBeVisible();
  await expect.element(screen.getByRole("img", { name: "Public" })).toHaveClass("text-warning");
  await expect.element(screen.getByRole("img", { name: "Organization octo-org" })).toBeVisible();
  await expect
    .element(screen.getByRole("img", { name: "Only on this machine, no remote" }))
    .toBeVisible();
  // A GitHub repository needs no place mark; its section already says GitHub.
  expect(screen.container.querySelectorAll("[role=img]")).toHaveLength(5);
});
