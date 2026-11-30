# dispatch-post-publish

Asks the **commercial** repository to run Post Publish for the release train of a version. A tag pushed to the OSS repository or to the commercial one does nothing else for the merges: all the tags of a train are processed together, in one run, in the commercial repository (see [docs/post-publish.md](../docs/post-publish.md)). The action sends the event `post-publish` with the payload `version` and `dry_run` (`repository_dispatch`, which runs the workflow on the default branch of the repository).

| Input | Required | What it is |
|---|---|---|
| `repository` | yes | The commercial repository, `owner/repo`. |
| `version` | yes | The tag that was pushed, a version of the train. |
| `dry-run` | no, `false` | `true` asks for a dry run. |
| `event-type` | no, `post-publish` | The type that the workflow lists in `repository_dispatch`. |
| `token` | yes | A token that can dispatch to the repository: **Contents: Read and write** (fine-grained) or `repo` (classic). |

Tags that are pushed together send one event each. Each starts a run that waits its turn, finds the train complete, and the first one does the work: the others find everything merged.
