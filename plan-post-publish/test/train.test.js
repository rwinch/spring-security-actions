import { describe, expect, it } from "vitest";
import {
  compareVersions,
  planTrain,
  summaryOf,
  trainBranchOf,
  trainOfMilestone,
} from "../src/train.js";

const oss = "spring-projects/spring-security";
const commercial = "spring-projects/spring-security-commercial";
const trainRepository = "spring-io/release-train";

const notFound = () => Object.assign(new Error("Not Found"), { status: 404 });

/**
 * A fake of GitHub that only reads: the milestones (title, description, due date), the tags and
 * the branches of the two repositories, and release-versions.json of the trains.
 */
function fakeOctokit({
  trains = {},
  ossMilestones = [],
  commercialMilestones = [],
  ossTags = [],
  commercialTags = [],
  commercialBranches = [],
} = {}) {
  const milestones = {
    "spring-security": ossMilestones,
    "spring-security-commercial": commercialMilestones,
  };
  const tags = {
    "spring-security": ossTags,
    "spring-security-commercial": commercialTags,
  };
  return {
    paginate: async (method, params) => method(params),
    rest: {
      issues: {
        listMilestones: ({ repo }) =>
          milestones[repo].map((m, i) => ({ number: i + 1, ...m })),
      },
      git: {
        getRef: async ({ repo, ref }) => {
          if (!tags[repo].includes(ref.replace("tags/", ""))) {
            throw notFound();
          }
          return { data: {} };
        },
      },
      repos: {
        getCommit: async ({ ref }) => {
          if (!commercialBranches.includes(ref)) {
            throw Object.assign(new Error("No commit found"), { status: 422 });
          }
          return { data: { sha: `sha-of-${ref}`.padEnd(40, "0") } };
        },
        getContent: async ({ repo, ref, path }) => {
          if (repo !== "release-train" || !(ref in trains)) {
            throw notFound();
          }
          return {
            data: {
              type: "file",
              content: Buffer.from(JSON.stringify(trains[ref])).toString(
                "base64",
              ),
            },
          };
        },
      },
    },
  };
}

const m = (title, extra = {}) => ({ title, state: "open", ...extra });
const input = {
  project: "spring-security",
  ossRepository: oss,
  commercialRepository: commercial,
};
// the plan of one tag, as much as the train needs of it
const planOne = async (v) => ({
  plan: {
    tag: v.releaseVersion,
    merge: v.hotfix ? null : { kind: "oss" },
    copy: !v.hotfix && v.releaseVersion !== "5.8.30",
    deleteBranches: [`release/${v.releaseVersion}`],
    ref: v.ref ? { name: v.ref } : null,
  },
  notices: [],
});

const TRAIN = {
  "2026.11.19": {
    "spring-security": ["7.2.0", "7.0.9.1", "7.0.9", "7.1.3", "5.8.30"],
    "spring-framework": ["7.0.10"],
  },
};
const github = (extra = {}) =>
  fakeOctokit({
    trains: TRAIN,
    ossMilestones: [m("7.0.9"), m("7.1.3"), m("7.2.0")],
    commercialMilestones: [m("7.0.9.1"), m("5.8.30")],
    ossTags: ["7.0.9", "7.1.3", "7.2.0"],
    commercialTags: ["7.0.9.1", "5.8.30"],
    ...extra,
  });
const run = (options, octokit = github()) =>
  planTrain(
    { ...input, train: "2026.11.19", ...options },
    { octokit },
    planOne,
  );

describe("the versions", () => {
  it("are ordered oldest first, a milestone and a release candidate before the release", () => {
    expect(
      [
        "7.1.0",
        "7.0.9.1",
        "7.1.0-RC1",
        "7.0.9",
        "7.1.0-M2",
        "5.8.30",
        "7.1.0-M10",
      ].sort(compareVersions),
    ).toEqual([
      "5.8.30",
      "7.0.9",
      "7.0.9.1",
      "7.1.0-M2",
      "7.1.0-M10",
      "7.1.0-RC1",
      "7.1.0",
    ]);
  });

  it("must be versions", () => {
    expect(() => compareVersions("7.0", "7.1.0")).toThrow(/is not a version/);
  });
});

describe("the date of a train", () => {
  it("is a branch, written with dots or dashes", () => {
    expect(trainBranchOf("2026-11-19")).toBe("2026.11.19");
    expect(trainBranchOf("2026.11.19")).toBe("2026.11.19");
    expect(() => trainBranchOf("next week")).toThrow(/not the date/);
  });

  it("is in the first line of a milestone, and for OSS in its due date", () => {
    const line = {
      description: "Release Train: 2026.11.19\nnotes",
      due_on: "2026-12-01T00:00:00Z",
    };
    expect(trainOfMilestone(line, { useDueDate: true })).toBe("2026.11.19");
    // the due date of an OSS milestone is the train, an instant that is read in UTC
    expect(
      trainOfMilestone(
        { description: "", due_on: "2026-11-19T00:00:00Z" },
        { useDueDate: true },
      ),
    ).toBe("2026.11.19");
    // the due date of the others is the commercial general availability
    expect(
      trainOfMilestone(
        { description: "", due_on: "2026-11-19T00:00:00Z" },
        { useDueDate: false },
      ),
    ).toBeUndefined();
    expect(
      trainOfMilestone(
        { description: "notes\nRelease Train: 2026.11.19" },
        { useDueDate: false },
      ),
    ).toBeUndefined();
  });
});

describe("a train", () => {
  it("plans every version of the project in it, the hotfix too, oldest first", async () => {
    const { plan } = await run();
    expect(plan.train).toBe("2026.11.19");
    expect(plan.complete).toBe(true);
    expect(plan.proceed).toBe(true);
    expect(plan.missing).toEqual([]);
    expect(plan.tags.map((t) => t.tag)).toEqual([
      "5.8.30",
      "7.0.9",
      "7.0.9.1",
      "7.1.3",
      "7.2.0",
    ]);
    expect(plan.versions.map((v) => [v.version, v.kind])).toEqual([
      ["5.8.30", "lts"],
      ["7.0.9", "oss"],
      ["7.0.9.1", "hotfix"],
      ["7.1.3", "oss"],
      ["7.2.0", "oss"],
    ]);
    expect(plan.deleteBranches).toHaveLength(5);
    expect(plan.copyMilestones).toEqual(["7.0.9", "7.1.3", "7.2.0"]);
  });

  it("is found from one version of it, by its milestone", async () => {
    const octokit = github({
      ossMilestones: [
        m("7.0.9", { description: "Release Train: 2026.11.19" }),
        m("7.1.3"),
        m("7.2.0"),
      ],
    });
    const { plan } = await planTrain(
      { ...input, version: "7.0.9" },
      { octokit },
      planOne,
    );
    expect(plan.train).toBe("2026.11.19");
    expect(plan.version).toBe("7.0.9");
  });

  it("is found from the due date of an OSS milestone with no line", async () => {
    const octokit = github({
      ossMilestones: [
        m("7.0.9", { due_on: "2026-11-19T00:00:00Z" }),
        m("7.1.3"),
        m("7.2.0"),
      ],
    });
    const { plan } = await planTrain(
      { ...input, version: "7.0.9" },
      { octokit },
      planOne,
    );
    expect(plan.train).toBe("2026.11.19");
  });

  it("is found from the line of a long-term support milestone", async () => {
    const octokit = github({
      commercialMilestones: [
        m("7.0.9.1"),
        m("5.8.30", { description: "Release Train: 2026.11.19" }),
      ],
    });
    const { plan } = await planTrain(
      { ...input, version: "5.8.30" },
      { octokit },
      planOne,
    );
    expect(plan.train).toBe("2026.11.19");
  });

  it("needs a train, or a version that tells it, and not both", async () => {
    await expect(
      planTrain(input, { octokit: github() }, planOne),
    ).rejects.toThrow(/Give the input version/);
    await expect(
      planTrain(
        { ...input, version: "7.0.9", train: "2026.11.19" },
        { octokit: github() },
        planOne,
      ),
    ).rejects.toThrow(/and not both/);
    await expect(
      planTrain({ ...input, version: "7.0.9" }, { octokit: github() }, planOne),
    ).rejects.toThrow(/no "Release Train:" line/);
    await expect(
      planTrain({ ...input, version: "9.9.9" }, { octokit: github() }, planOne),
    ).rejects.toThrow(/Neither .* has the milestone 9.9.9/);
  });

  it("is not there when it was not created, or has none of the project", async () => {
    await expect(run({ train: "2027.01.14" })).rejects.toThrow(
      /has no branch 2027.01.14/,
    );
    await expect(
      run(
        { project: "spring-ldap" },
        github({ trains: { "2026.11.19": { x: ["1.0.0"] } } }),
      ),
    ).rejects.toThrow(/has no versions of the project/);
  });

  describe("with a tag that is not there", () => {
    const missing = () => github({ ossTags: ["7.0.9", "7.2.0"] });

    it("does nothing, and lists what is missing", async () => {
      const { plan, notices } = await run({}, missing());
      expect(plan.complete).toBe(false);
      expect(plan.proceed).toBe(false);
      expect(plan.missing).toEqual(["7.1.3"]);
      expect(plan.tags).toEqual([]);
      expect(plan.deleteBranches).toEqual([]);
      expect(notices).toEqual([
        expect.objectContaining({ level: "error", title: "Tag missing" }),
      ]);
    });

    it("waits for a hotfix too", async () => {
      const { plan } = await run({}, github({ commercialTags: ["5.8.30"] }));
      expect(plan.missing).toEqual(["7.0.9.1"]);
      expect(plan.proceed).toBe(false);
    });

    it("does what exists when asked to", async () => {
      const { plan, notices } = await run({ processExisting: true }, missing());
      expect(plan.proceed).toBe(true);
      expect(plan.tags.map((t) => t.tag)).toEqual([
        "5.8.30",
        "7.0.9",
        "7.0.9.1",
        "7.2.0",
      ]);
      expect(notices[0].level).toBe("warning");
    });

    it("is planned in a dry run from its release branch, and is said to be missing", async () => {
      const octokit = github({
        ossTags: ["7.0.9", "7.2.0"],
        commercialBranches: ["release/7.1.3"],
      });
      const { plan } = await run({ dryRun: true }, octokit);
      // everything has a tag or a branch, and not everything is published
      expect(plan.complete).toBe(false);
      expect(plan.missing).toEqual([]);
      expect(plan.proceed).toBe(true);
      const version = plan.versions.find((v) => v.version === "7.1.3");
      expect(version.status).toBe("ref");
      expect(plan.tags.map((t) => [t.tag, t.ref?.name ?? null])).toContainEqual(
        ["7.1.3", "release/7.1.3"],
      );
    });

    it("is missing in a dry run too when it has no release branch", async () => {
      const { plan } = await run({ dryRun: true }, missing());
      expect(plan.missing).toEqual(["7.1.3"]);
      expect(plan.proceed).toBe(false);
    });
  });

  it("counts a version with no milestone as missing, unless it is a hotfix", async () => {
    const octokit = github({
      ossMilestones: [m("7.0.9"), m("7.2.0")],
      ossTags: ["7.0.9", "7.1.3", "7.2.0"],
    });
    const { plan } = await run({}, octokit);
    expect(plan.missing).toEqual(["7.1.3"]);
    expect(plan.versions.find((v) => v.version === "7.1.3").reason).toMatch(
      /no milestone 7.1.3 was found/,
    );
    // 7.0.9.1 has a milestone in these, but a hotfix needs none to be told
    const bare = github({ commercialMilestones: [m("5.8.30")] });
    expect((await run({}, bare)).plan.missing).toEqual([]);
  });
});

describe("the summary", () => {
  it("lists the versions by generation, with the links of the tags and of where the missing ones will be", async () => {
    const { plan } = await run({}, github({ ossTags: ["7.0.9", "7.2.0"] }));
    const text = summaryOf(plan);
    expect(text).toContain("### Release train 2026.11.19 of spring-security");
    expect(text).toContain("**Nothing was done: 1 of the 5 versions");
    const rows = text
      .split("\n")
      .filter((l) => l.startsWith("| ") && /\d+\.\d+\.x/.test(l));
    expect(rows.map((r) => r.split(" | ")[0].replace("| ", ""))).toEqual([
      "5.8.x",
      "7.0.x",
      "7.0.x",
      "7.1.x",
      "7.2.x",
    ]);
    expect(text).toContain(
      `[tag 7.0.9](https://github.com/${oss}/releases/tag/7.0.9)`,
    );
    expect(text).toContain(
      `[where the tag will be](https://github.com/${oss}/tags)`,
    );
    expect(text).toContain("the tag 7.1.3 does not exist in");
  });

  it("says it is a dry run, and links the release branch that stands in", async () => {
    const { plan } = await run(
      { dryRun: true },
      github({
        ossTags: ["7.0.9", "7.2.0"],
        commercialBranches: ["release/7.1.3"],
      }),
    );
    const text = summaryOf(plan);
    expect(text).toContain("(dry run)");
    expect(text).toContain(
      `[branch release/7.1.3](https://github.com/${commercial}/tree/release/7.1.3)`,
    );
    expect(text).toContain("the release branch stands in for the tag");
  });
});
