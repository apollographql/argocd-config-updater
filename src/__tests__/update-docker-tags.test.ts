import { describe, it, expect } from "vitest";
import { readFile } from "fs/promises";
import { join } from "path";
import {
  DockerRegistryClient,
  GetAllEquivalentTagsOptions,
} from "../artifactRegistry.js";
import { GitHubClient } from "../github.js";
import { updateDockerTags } from "../update-docker-tags.js";
import { PrefixingLogger } from "../log.js";

async function fixture(filename: string): Promise<string> {
  return await readFile(
    join(__dirname, "__fixtures__", "update-docker-tags", filename),
    "utf-8",
  );
}

describe("action", () => {
  it("updates docker tags", async () => {
    const contents = await fixture("sample.yaml");
    const dockerRegistryClient: DockerRegistryClient = {
      async getDigestForTag(): Promise<string> {
        return "mock-digest";
      },
      async getAllEquivalentTags({ tag }: GetAllEquivalentTagsOptions) {
        return (
          {
            "from-mutable": [
              "from-mutable---000123-abcd",
              "another",
              "from-mutable",
            ],
            "from-something-random": [
              "bla---000123-abcd",
              "from-something-random---000123-abcd",
            ],
            "needs-update": ["needs-update---000200-dbca"],
            "can-stay-same": [
              "can-stay-same---0123-abcd",
              "can-stay-same---0124-bbcd",
            ],
            "should-roll-back-not-forward": [
              "should-roll-back-not-forward---000100-abcd",
              "should-roll-back-not-forward---000200-dcba",
            ],
          }[tag] ?? []
        );
      },
      async getGitCommitsBetweenTags() {
        return { type: "no-commits" };
      },
    };
    const logger = PrefixingLogger.silent();
    const newContents = await updateDockerTags(
      contents,
      dockerRegistryClient,
      null,
      new Set<string>(),
      logger,
    );
    expect(newContents).toMatchSnapshot();

    // It should be idempotent in this case.
    expect(
      await updateDockerTags(
        newContents,
        dockerRegistryClient,
        null,
        new Set<string>(),
        logger,
      ),
    ).toBe(newContents);

    // Update the original one but with one service frozen.
    const frozenContents = await updateDockerTags(
      contents,
      dockerRegistryClient,
      null,
      new Set<string>(["some-service-dev2"]),
      logger,
    );
    expect(frozenContents).toMatchSnapshot();
  });

  describe("when the mutable tag moves to an older commit", () => {
    const logger = PrefixingLogger.silent();
    const dockerRegistryClient: DockerRegistryClient = {
      async getDigestForTag(): Promise<string> {
        return "mock-digest";
      },
      async getAllEquivalentTags({ tag }: GetAllEquivalentTagsOptions) {
        return (
          {
            race: ["race", "race---0000104-2026.12-gaaa104"],
            revert: [
              "revert",
              "revert---0000100-2026.12-gaaa100",
              "revert---0000106-2026.12-gaaa106",
            ],
            "from-pr": ["from-pr", "from-pr---0000104-2026.12-gaaa104"],
            forward: ["forward", "forward---0000107-2026.12-gaaa107"],
            "null-git-config": [
              "null-git-config",
              "null-git-config---0000104-2026.12-gaaa104",
            ],
            "no-commit": ["no-commit", "no-commit---0000104-2026.12-gaaa104"],
          }[tag] ?? []
        );
      },
      async getGitCommitsBetweenTags() {
        return { type: "no-commits" };
      },
    };

    // Commits `aaaNNN` are on main in order; the PR commit `bbb110` is based
    // on `aaa104`.
    function commitIsAncestor(ancestor: string, descendant: string): boolean {
      const ancestorNumber = +ancestor.slice(3);
      const descendantNumber = +descendant.slice(3);
      if (!ancestor.startsWith("aaa")) {
        return ancestor === descendant;
      }
      if (descendant.startsWith("bbb")) {
        return ancestorNumber <= 104;
      }
      return ancestorNumber <= descendantNumber;
    }

    function gitHubClient(
      isAncestor: GitHubClient["isAncestor"],
    ): GitHubClient {
      return {
        async resolveRefToSHA() {
          throw new Error("unexpected");
        },
        async getTreeSHAForPath() {
          throw new Error("unexpected");
        },
        async getSymlinkTarget() {
          throw new Error("unexpected");
        },
        async getCommitInfo() {
          throw new Error("unexpected");
        },
        async getCommitSHAsForPath() {
          throw new Error("unexpected");
        },
        isAncestor,
        async getPullRequest() {
          throw new Error("unexpected");
        },
      };
    }

    function tagFor(contents: string, environment: string): string {
      const match = contents.match(
        new RegExp(`^${environment}:\\n(?:  .*\\n)*?    tag: (\\S+)$`, "m"),
      );
      if (!match) {
        throw new Error(`no tag for ${environment}`);
      }
      return match[1];
    }

    it("keeps the current tag instead of moving backward", async () => {
      const contents = await fixture("moved-backward.yaml");
      const isAncestorCalls: string[] = [];
      const newContents = await updateDockerTags(
        contents,
        dockerRegistryClient,
        gitHubClient(async ({ repoURL, ancestorSHA, descendantSHA }) => {
          expect(repoURL).toBe("https://github.com/example/repo.git");
          isAncestorCalls.push(`${ancestorSHA}...${descendantSHA}`);
          return commitIsAncestor(ancestorSHA, descendantSHA);
        }),
        new Set<string>(),
        logger,
      );

      expect(tagFor(newContents, "race")).toBe(
        "race---0000105-2026.12-gaaa105",
      );
      // A newer build produced the same image as an older one (eg, a revert),
      // so we still move to the earliest equivalent tag.
      expect(tagFor(newContents, "revert")).toBe(
        "revert---0000100-2026.12-gaaa100",
      );
      // The current tag came from a PR, so it isn't compared with main.
      expect(tagFor(newContents, "from-pr")).toBe(
        "from-pr---0000104-2026.12-gaaa104",
      );
      expect(tagFor(newContents, "null-git-config")).toBe(
        "null-git-config---0000105-2026.12-gaaa105",
      );
      expect(tagFor(newContents, "no-commit")).toBe(
        "no-commit---0000104-2026.12-gaaa104",
      );
      expect(tagFor(newContents, "forward")).toBe(
        "forward---0000107-2026.12-gaaa107",
      );
      expect(isAncestorCalls).toStrictEqual([
        "aaa104...aaa105",
        "aaa100...aaa105",
        "aaa106...aaa105",
        "aaa104...aaa105",
        "aaa107...aaa105",
      ]);
    });

    it("follows the mutable tag if GitHub can't answer", async () => {
      const contents = await fixture("moved-backward.yaml");
      const newContents = await updateDockerTags(
        contents,
        dockerRegistryClient,
        gitHubClient(async () => {
          throw new Error("GitHub is sad");
        }),
        new Set<string>(),
        logger,
      );
      expect(tagFor(newContents, "race")).toBe(
        "race---0000104-2026.12-gaaa104",
      );
    });

    it("follows the mutable tag without a GitHub client", async () => {
      const contents = await fixture("moved-backward.yaml");
      const newContents = await updateDockerTags(
        contents,
        dockerRegistryClient,
        null,
        new Set<string>(),
        logger,
      );
      expect(tagFor(newContents, "race")).toBe(
        "race---0000104-2026.12-gaaa104",
      );
    });
  });
});
