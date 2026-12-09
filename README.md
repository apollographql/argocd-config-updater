# ArgoCD Config Updater

This action can be used inside a GitHub workflow to update YAML config files
based on external events. Specifically, these are config files for Apollo's
particular use of ArgoCD. We use an `apollo-application` Helm chart to define
the ArgoCD Applications in our environment. This action knows how to make
several kinds of updates to the application configuration.

Specifically, if our repository has a chart with this Chart.yaml:

```yaml
apiVersion: v2
name: some-app
description: some-app installations
type: application
version: 0.1.0

dependencies:
  - name: apollo-application
    version: '>= 0.1.0'
    repository: https://some.repository.example/apollo-application
    alias: dev
  - name: apollo-application
    version: '>= 0.1.0'
    repository: https://some.repository.example/apollo-application
    alias: staging
  - name: apollo-application
    version: '>= 0.1.0'
    repository: https://some.repository.example/apollo-application
    alias: prod
```

and this values.yaml:

```yaml
global:
  gitConfig:
    repoURL: https://github.com/some-org/some-repository-of-charts.git
    path: charts/some-app
  dockerImage:
    repository: some-app

dev:
  gitConfig:
    trackMutableRef: main
    ref: c8e6a2a5ee0fa3950d190c835f4190f19e321f92
  dockerImage:
    trackMutableTag: main
    tag: main---0000123-abcd0123

staging:
  promote:
    from: dev
  gitConfig:
    ref: c8e6a2a5ee0fa3950d190c835f4190f19e321f92
  dockerImage:
    tag: main---0000100-cbcd0123

prod:
  promote:
    from: staging
  gitConfig:
    ref: c8e6a2a5ee0fa3950d190c835f4190f19e321f92
  dockerImage:
    tag: main---0000100-cbcd0123
```

`apollo-application` is a chart that uses the `gitConfig` and `dockerImage`
configuration to generate an ArgoCD Application resource.

Running this action can do three different things, depending on which inputs are
provided. You must provide the `files` input, which is a glob pattern for which
files to update.

The effect of this action is to rewrite YAML files in the repository.
It is designed for use with other actions that can
[commit and push the changes](https://github.com/stefanzweifel/git-auto-commit-action)
or [maintain PRs containing the changes](https://github.com/peter-evans/create-pull-request/).
Specifically, Apollo uses `git-auto-commit-action` for `trackMutableRef` and
`trackMutableTag`, and `create-pull-request` for `promote`.

## Updating git refs

For each top-level section with a `gitConfig` block, if the `gitConfig` block
contains the keys `repoURL`, `path`, `trackMutableRef` and `ref`, then this
action can update the value at `ref` to be equal to the current git SHA for the
ref named by `trackMutableRef` in the repository named by `repoURL`. (The
`repoURL` and `path` keys may also be found in a `gitConfig` block under the
top-level `global` block. You may also specify the mutable ref to track under
the key `track` at the same level as `gitConfig`; in this case, the same value
will be used for Docker tag tracking.)

If the value at `ref` is already a git commit SHA, and the subtree named by
`path` is identical at the commit it names and the commit named by
`trackMutableRef` (based on comparing tree SHAs), it will not change the value.
This means that changes to other parts of the repository will not result in
"no-op" changes to this line.

There is one exception: if the commit at `ref` is not in the history of the
commit named by `trackMutableRef`, the value is changed to the current git SHA
for `trackMutableRef` even though the subtree is identical. This typically
happens when a section temporarily tracks a PR branch and then goes back to
tracking the main branch after the PR is squash-merged: the PR's head commit and
the squashed commit on the main branch have identical trees, but only the latter
is in the main branch's history. Making this change ensures that `ref` ends up
as a commit on the branch being tracked, which (among other things) lets later
promotions describe which commits they contain. (This also means that
force-pushing a tracked branch updates `ref` even if the subtree is unchanged.)

As a convenience, if `trackMutableRef` has the form `pr-123` followed by digits,
it is converted to `pull/123/head`, which is the ref syntax GitHub uses for PRs.

The effect of using `trackMutableRef` is similar to just specifying the mutable
ref directly as the ref which the ArgoCD application tracks. But by explicitly
changing the config file for each update, you can clearly see the difference
between different environments, including environments that are not updated
automatically in this way. Then, `promote` blocks (see below) can copy the git
SHA to another application which does not use `trackMutableRef`.

This functionality uses the GitHub API, which requires a GitHub API token to be
passed via the `github-token` input. This token needs to have read access to
code and metadata in all repositories that are referenced by `repoURL`.

## Updating Docker tags

For each top-level section with a `dockerImage` block, if the `dockerImage`
block contains the keys `repository`, `trackMutableTag` and `tag`, then this
action can update the value at `tag` to be equal to an "immutable" tag which
points at the same image version as the tag named in `trackMutableTag` for the
image named by `repository`. (The `repository` key may also be found in a
`dockerImage` block under the top-level `global` block. You may also specify the
mutable tag to track under the key `track` at the same level as `dockerImage`;
in this case, the same value will be used for git ref tracking.)

Specifically, this automation treats as immutable any tag starting with the
value of `trackMutableTag` followed by `---`. The assumption is that a build
process creates these immutable tags and also updates the shorter mutable tag.

This specifically works with Docker images hosted at Google Artifact Registry.
All docker images must be in the same AR registry, named by the
`update-docker-tags-for-artifact-registry-repository` input, which has the form
`projects/PROJECT/locations/LOCATION/repositories/REPOSITORY`.

(Naming is a bit confusing here, because Docker uses the word "repository" to
mean "a bunch of similar images that have different versions and tags", and
Artifact Registry uses the word "repository" to mean "a collection of Docker
repositories and other kinds of packages". The repository named in the action
input is an AR repository; the repository named in the `dockerImage` section is
a Docker repository (ie, image name).)

If the value at `tag` already points at the same image version as the value at
`trackMutableTag` (and it starts with the `trackMutableTag` value and `---`)
then it is left alone. Otherwise, it is set to the tag pointing at the same
version as `trackMutableTag` of the `TAG---*` format which comes
lexicographically first.

There is one exception: builds can finish out of order, so the mutable tag can
briefly point at an image built from an older commit than the one in `tag`. If
the action has a `github-token`, the section (or `global`) has a
`gitConfig.repoURL`, the current `tag` starts with the `trackMutableTag` value
and `---`, and every `TAG---*` tag on the new image ends in `-g<commit>` for a
commit in the history of the current tag's commit, then `tag` is left alone
until a newer build moves the mutable tag forward.

Like with `trackMutableRef`, this is helpful for making something which can be
"promoted", but in addition, pointing Kubernetes containers at mutable Docker
tags isn't very helpful because deployments will not restart just because the
tag points at a new image. This mechanism means that changes to the mutable tag
will actually lead to rollouts.

This functionality uses the Google Cloud Platform API, which requires read
access to the Artifact Registry repository in question (specifically, the
`artifactregistry.tags.get` and `artifactregistry.versions.get` permissions).
You should run the `google-github-actions/auth` action before this one.

### Producing the tags: the `compute-image-tags` action

A build that wants to be followed this way has to publish two tags per image:
the mutable one (`main`, `pr-123`, ...) and an immutable one of the form
`<mutable>---<7-digit first-parent commit depth>-<commit year.month>.b<7-digit run number>.<2-digit attempt>-g<commit sha>`,
for example `main---0000123-2026.11.b0000456.01-g0123abcd...`. Tags of one
mutable stream then sort in commit order; the month lets a retention job age
tags out by name; the run number and attempt give every job execution its own
tag, so an immutable tag is written once and never moved, even by a re-run; and
the `-g<sha>` suffix is what lets promotion PRs list the commits being promoted.
Everything between the depth and the `-g<sha>` suffix is free of `-`, which
some consumers of these tags rely on.

The `compute-image-tags` composite action in this repository computes them:

```yaml
- uses: actions/checkout@v4
  with:
    fetch-depth: 0 # the depth needs the whole first-parent history
- uses: apollographql/argocd-config-updater/compute-image-tags@v1.25.0
  id: tags
- uses: docker/build-push-action@v6
  if: steps.tags.outputs.publish == 'true'
  with:
    push: true
    tags: |
      registry/image:${{ steps.tags.outputs.mutable }}
      registry/image:${{ steps.tags.outputs.immutable }}
```

It tags a push to the default branch with the branch's name and a
`pull_request` with `pr-<number>`; any other event sets `publish` to `false`.
The action is released together with the rest of this repository, so pin it to
the same exact version tag you would use for the updater.

#### Optional: skipping builds of an identical tree

The action also outputs `tree`, the git tree hash of the checkout. A workflow
can use it as a content key: push a `tree-<hash>` tag with every build, and
when a later build finds that tag already in the registry (typically the
default-branch build right after a squash merge of an up-to-date branch), point
the new mutable and immutable tags at the existing image instead of rebuilding.
The updater behaves the same either way, since it only changes a pinned tag when
the mutable tag's digest changes.

```yaml
- uses: apollographql/argocd-config-updater/compute-image-tags@v1.25.0
  id: tags
- id: existing
  if: steps.tags.outputs.publish == 'true'
  run: |
    if docker manifest inspect "registry/image:tree-${{ steps.tags.outputs.tree }}" >/dev/null 2>&1; then
      echo "found=true" >> "$GITHUB_OUTPUT"
    fi
- uses: docker/build-push-action@v6
  if: steps.tags.outputs.publish == 'true' && steps.existing.outputs.found != 'true'
  with:
    push: true
    tags: |
      registry/image:${{ steps.tags.outputs.mutable }}
      registry/image:${{ steps.tags.outputs.immutable }}
      registry/image:tree-${{ steps.tags.outputs.tree }}
- if: steps.tags.outputs.publish == 'true' && steps.existing.outputs.found == 'true'
  run: |
    docker buildx imagetools create \
      --tag "registry/image:${{ steps.tags.outputs.mutable }}" \
      --tag "registry/image:${{ steps.tags.outputs.immutable }}" \
      "registry/image:tree-${{ steps.tags.outputs.tree }}"
```

`docker buildx imagetools create` copies the manifest, so this also works for
multi-platform images. The hash covers the whole checkout, so in a repository
that builds several images any commit rebuilds all of them.

## Promoting values between apps

Top-level sections can have a `promote` block with a `from` key naming a
different top-level section. If the action is run with `update-promoted-values`
set (and, if provided, `promotion-target-regexp` matches the section's name),
then the automation will copy values from the other block to the target block.
By default, the copied values are `gitConfig.ref` and `dockerImage.tag`; you can
specify a different set of paths via `promote.yamlPaths`. This is applied after
updating mutable refs and tags.

### Describing promotions

If `generate-promoted-commits-markdown` is also set, the action sets the
`promoted-commits-markdown` output to a Markdown description of what is being
promoted, suitable for use as the body of a promotion PR. For each target
environment and each set of apps that are promoting the same thing, it lists the
commits that changed the Helm chart (the commits affecting `gitConfig.path`
between the old and new `gitConfig.ref`) and the commits that changed the Docker
image (based on the `-g<sha>` suffixes of the image's tags between the old and
new `dockerImage.tag`).

By default, each commit is listed as a bare link to the commit. If
`describe-promoted-commits` is set (this is a temporary input for rolling out
this behavior gradually; it will become the only behavior), each commit is
listed like one of these:

```
- @author org/repo#1234 ([commit](https://github.com/org/repo/commit/SHA))
- @author [Title of the commit](https://github.com/org/repo/commit/SHA)
```

- The author is the GitHub user associated with the commit, as a mention (so
  that people can find and are notified about PRs promoting their changes). Apps
  such as `renovate[bot]` are named but not mentioned. If GitHub does not
  associate the commit with a user, the author name from the git commit is shown
  instead.
- If the commit's title (the first line of its message) says which PR it came
  from, the commit is described by a reference to that PR, which GitHub displays
  as the PR's title. This is the case for commits that GitHub creates when
  merging a PR, whose titles either end with ` (#1234)` or look like
  `Merge pull request #1234 from org/branch`. The reference is qualified with
  the repository name so that it links to the right PR when the promotion PR is
  in a different repository.
- Otherwise, the commit is described by its title. Titles longer than 120
  characters are truncated.
- If the action is unable to look up the commit, it is listed as a bare link to
  the commit.

The action also sets the `promoted-commits-commit-message` output, which is the
same description in a form intended for the message of the commit that performs
the promotion. It leaves out the machine-readable metadata comment that
`promoted-commits-markdown` starts with, and it always lists commits as bare
links, even if `describe-promoted-commits` is set. This is because the promotion
commit is typically re-created whenever the promotion PR is updated, and each
new commit would notify the people it mentions and add an entry to the timeline
of each PR it refers to.

Looking up commits uses the GitHub API (via `github-token`). Results are saved
in the `api-cache` file, if provided, so that each commit is only looked up
once.

# Caveat

This package is designed specifically to meet the needs of Apollo's ArgoCD
installation. We are making it publicly available under the MIT license to serve
as an example/starting point for other organizations with similar needs, but we
do not intend to generalize it in ways that are not relevant to our
installation, or to provide any support.
