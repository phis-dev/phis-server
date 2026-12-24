# Content Contract

This document defines how a Site's content -- the words and pictures on its Pages and Areas, and the
entries of its content types -- is written, held back and published, apart from the structure that
places it.

## Two kinds of thing

A Page or an Area is two things that are published apart:

- **Structure** is the revision tree: layouts, widgets, their placement and their configuration. A
  Builder writes it as a Working Draft and submits it; a Publisher publishes it (`site_page_scopes`,
  `site_area_scopes`, their revisions). A Page's title and description are structure: an Author does not
  change them.
- **Content** is what a Widget shows: a text, a Markdown or HTML body, an image. It lives in
  `site_content` and its versions. An Author, a Publisher or a Builder writes a draft of it; a
  Publisher publishes it.

Publishing a Page or an Area shell publishes its structure and every text on it whose current version is
not the published one, in one transaction (below). If others wrote some of those versions of texts that are
already live, the publish is refused until the Publisher confirms them by version or leaves them out.
Publishing a text publishes that text alone, on whatever structure is live. An Area's Module selection
carries no text.

Content types that are not placed by a Widget -- `news`, `blog` -- are content only. They follow the
same draft, submission and publish rules below and have no structure of their own; a Page that shows
them (a list, a detail route) is ordinary structure. Every kind is declared once in
`SITE_CONTENT_ENTRY_KINDS` (`src/db/site-content-entries.ts`) -- its type number and the translation
contexts of its fields -- and is served under its kind: `/api/site/editor/entries/<kind>` (save, list,
delete), `/submit`, `/publish`, and the public read `/api/v1/entries/<kind>`. The editor's list sorts by
`?sortKey=` (`title`, `author` -- the name the list shows --, `category` -- its label --, `publishedAt` or `expiresAt`) with `?sortOrder=ascend|descend`,
the translation lists' parameters; an unknown key keeps the default order, and the entry id breaks ties. An entry's link is a stored
target under `meta.linkTarget` (REFERENCES.md), indexed as Content references with every save and
released with the entry.

## Binding a Widget to its content

- A Widget declares the config field that is its content through `contentBinding`
  (`storage: text | html | markdown | asset`, `sourceField`). Nothing else in its config is content.
- The content row that answers for a Widget is found by the Widget's instance id:
  `site_content.instance_id` holds the `PhiCmsInstanceId` of the one Widget the row belongs to, unique
  per Site. Revision trees carry neither the content id nor a version pin.
- Instance ids are stable where the structure is replaced: a preset node's id derives from its Module,
  preset key and node key, and a draft node's id from the revision that created it. Deleting a Site
  override, restoring an older revision or publishing a new one therefore leaves the binding intact.
- The bound field is not stored in the revision tree once the Widget has content. A structure save
  that carries it compares it with the version it was read from (below): a changed value is a content
  write, an unchanged one writes nothing, and either way the Widget is stored with the field removed.
  Reads put the stage's value back, as `resolvedContent` and, in the current stage, into the field
  itself so that an editor shows and diffs it.
- A Widget the Site created (a draft-origin instance) gets its content row with the first structure
  save that carries a value for it. That first version is the Builder's placeholder and is not published.
  Until then, as just inserted and still empty, the tree keeps the binding, nothing is written, and the
  live Site draws nothing for it.
- A preset node is the Module's until somebody writes content for it. Without a row its field stays in
  the tree -- the preset's shipped value, or a Site override's copy of it -- and follows structure. A
  row for a preset node is created by a content write only, never by a structure save; from then on the
  node is bound like any other. Where a preset node's row has no published version yet, the live Site
  shows the preset's shipped value.

## Drafts, versions and the published stage

- Every save appends a `site_content_versions` row and moves `current_version_id` to it. A save whose
  value equals the current version's appends nothing.
- `published_version_id` is the version the Site shows. It moves only by a publish.
- Readers state their stage. The live Site reads the **published** stage: a Widget the Site created
  whose row has no published version shows nothing, so a Builder's placeholder text is never live until
  somebody publishes it. Builder, Editor, draft previews and revision reviews read the **current**
  stage.
- Restoring a structure revision restores structure only. Content keeps its own history: going back to
  an earlier version is a save of that version's value as a new version.

## Concurrent writers

Every content write states the version it builds on (`null` for a row that does not exist yet): a
Widget content write as `baseVersionId`, a content type's save as `versionId` -- the key the editor's
rows answer the draft's version under, so a Form bound to a row sends it back unasked. A write whose base is not the row's `current_version_id` is refused with `409` and writes
nothing; the writer reloads and decides. Structure reads hand the current version id out with each
bound Widget (`contentVersionId`) so that a structure save carries its base too.

A structure save (`POST /api/site/cms/page`, `/api/site/cms/page/create`, `/api/site/cms/area`) answers
`contentVersions`, an object from Widget id to content version id for every bound Widget of the saved tree
that has content, written or not; it is empty when there is none. The writer states these on its next save
without reading the draft again. Each is the row's current version, except for a value left as read while
somebody else saved: that Widget keeps the version read, so a later change to it is refused with `409`.

An `asset` content can show **no image**: a version without an asset, written by `PUT
/api/site/editor/content` with `value: null`, or by a structure save that states `null` in the bound field of
a Widget that has content. It is saved, submitted and published like any other version. A structure save
that leaves the field out writes nothing.

One save does more: where the stored tree it builds on holds an `asset` Widget of the Site unbound, the
published tree does not bind it either, and a content row of it exists, the live Site shows nothing of that
row -- a picture removed long ago may still be its published version. The save that binds the Widget takes the
published and submitted version off the row and, where it states no picture, writes "no image". The current
version then goes live with the next publish of the Page or shell, as a new one does.

## Publishing with texts

The texts of a Page or shell are the content rows bound to the `contentBinding` Widgets of the revision
going live. A preset node without a row has nothing to publish; the preset's value shows.

`POST /api/site/cms/page/publish` and `/area/publish` state `texts`:

- `current` -- the Builder's Publish. Every text whose current version is not the published one goes live.
  A text that was never published always goes with the Page. A published text whose current version was
  written by somebody else (or by nobody recorded: import, deleted account) has to be named in
  `confirmedVersionIds`, or in `withheldContentIds`, which keeps its published version live and its draft
  and submission as they are. Otherwise the publish answers `409` with `code: "texts_by_others"` and
  `texts: [{ contentId, instanceId, versionId, storage, preview, writtenBy, writtenAt }]`, and writes
  nothing. `storage` is `text`, `html`, `markdown` or `asset`, whose `preview` is the asset id, or `null`
  for no image. A save
  in between makes a new version, which is asked about again. Withholding a never-published text or one of
  the Publisher's own is refused with `400`, `code: "withheld_text_not_allowed"`, and `contentId`.
- `submitted` -- the release of a submission: `revisionId` is the submitted revision,
  `confirmedVersionIds` exactly the versions `GET /api/site/editor/releases` listed for it, and for a Page
  `pendingPath` the listed pending path or `null`. Any difference is `409`, `code: "submission_changed"`.
  A Working Draft saved after the submission stays open.

A text a Publisher took off the live Site (`DELETE .../editor/content/publish`) is withdrawn, not never
published: neither kind of publish puts it back, a submission on it stays waiting in a row of its own, and
only publishing the text itself (`POST .../editor/content/publish`) does. `GET .../editor/content` and
`GET .../editor/texts` answer `withdrawn` per text.

A publish of a Page whose only change is a new address (no Working Draft) moves the address and nothing
else: no text goes along and the published tree is neither checked nor written again. Releasing such a
submission publishes the texts its entry listed.

Both answer `{ revisionId, contents, withdrawnContents }`, each a list of `{ contentId, instanceId,
versionId }`: the texts put live, and the withdrawn texts of the tree that stay offline, with their current
version. The
scope row is locked, then the content rows by ascending id; structure and texts move together or not at
all. A submission on a text the new structure removes is cleared, and a deletion publishes no text. A Site
import and an Area revert publish structure alone and decide about content themselves.

Restoring a revision restores structure only: publishing it publishes today's texts, not the texts of
that time. Reset to preset publishes and withdraws no text.

## Submission

A submission puts forward what is to be released. Drafts nobody submitted are visible to everybody who
edits and are not queued.

- **A text.** `site_content.submitted_version_id` is the version put forward. Submitting names the current
  version; a later save leaves the submission on that version. Publishing clears it, withdrawing clears it
  without publishing. `POST /api/site/editor/content/submit` and `/publish` take
  `{ items: [{ contentId, versionId }] }`, act on all or none and answer `{ items }`; a refusal names the
  `contentId`.
- **A Page, an Area's structure or Module selection, a Navigation, a Theme.** The scope's
  `submitted_revision_id` (an Area also `submitted_module_revision_id`) points at the revision put forward;
  `meta_json.submitted = { at, byUserId }` says who and when. `POST .../submit` (`/api/site/cms/page`,
  `/area`, `/area/modules`, `/navigation`, `/theme`) takes the publish address and `revisionId`, the open
  Working Draft -- or, for a Page with only a new address waiting, its published revision -- and answers
  `{ revisionId, contents }`. With a Page or shell it submits the current version of every text of its tree
  that differs from the published one, others' included. A new submission replaces the old one.
- A save after a submission writes a new revision and makes it the Working Draft: the submitted one is
  never written again, and it cannot be deleted from the history.
- `DELETE .../submit` sends back or withdraws: the pointer and the submissions of every text in that tree,
  one an Author submitted apart included. It answers `{ withdrawn }`, and `409 submission_changed` when
  another revision is submitted than the one named. Nothing is deleted.
- Discarding a Draft withdraws the submission with it; publishing clears it; restoring leaves it standing.
- The release of a Module selection, Navigation or Theme submission states `submitted: true` in the body of
  its publish, beside `revisionId`: it publishes only while that revision is the submitted one, and
  otherwise answers `409`, `code: "submission_changed"`. Without it the publish is the Builder's.
- The draft reads answer `submission: { revisionId, at, by } | null`, also where no draft is open, and so
  does `GET /api/site/cms/theme`. `GET /api/site/cms/area/modules/draft?areas=public,app` answers
  `{ areas }`, one entry per Area in the order asked: `area` and what `?area=` answers for it.

The queue (`GET /api/site/editor/releases`) lists one item per submitted `page`, `area`, `navigation` and
`theme`, with `revisionId`, `submittedAt`, `submittedBy` and `draftAhead`; a `page` or `area` carries its
`texts` (the submitted versions of its tree and the never-published ones that go live with it) and
`emptyTexts`, the Widgets that would show nothing after
the release: a Site-created one with no words at all, or one whose image is cleared. A Page adds `pendingPath` and `change` (`new`,
`update`, `delete`, `address`). `content` items are the submitted texts in no listed tree, `entry` items
the submitted entries.

## Texts list

`GET /api/site/editor/texts?state=&area=&search=&page=&pageSize=&sortKey=&sortOrder=` lists every Widget
text of the Site -- text, Markdown and HTML rows -- with its current words, state (`published`, `draft`,
`submitted`, `withdrawn`), `withdrawn` (true for a text taken off the live Site; with a submission standing
its state is `submitted`), place, writer and date, answering `{ rows, total, page, pageSize }`. `sortKey` is `text`,
`state`, `writtenBy` or `writtenAt` (the default, newest first). Texts a Module ships appear once changed.

`meta.place` on a content row says where the last write showed it: a Site Page by its `pageScopeId` (reads
answer its present `path`), a Module's Page by `ownerModuleId` and `presetKey`, or an Area. Nothing renders
by it.

## Terms

An entry of a content type is filed under **terms**: tags and, for now, one category. Both are rows of
`site_content_terms` -- one per term of one kind on one Site, with an address (`slug`) and a label -- and
`site_content_term_links` says which entry carries which. `vocabulary` tells them apart: `1` a tag, `2` a
category. The links repeat the Site, the kind and the vocabulary, so two foreign keys hold a link to its own
Site and kind, and a partial unique index allows one category per entry. Several categories later is
dropping that index; nothing else changes.

- **Tags** are the Author's. A save states the entry's tags whole; the terms behind them are found or made
  by their address, and a tag nobody carries leaves the offer by itself.
- **Categories** are kept as their own list per kind (`/api/site/editor/entries/<kind>/categories`), the
  Publisher's to change. Shaped like the entries route: `PUT` states one whole -- with an `id` that
  category, without one a new one -- and `DELETE ?id=` removes one, filing its entries under none. Filing
  an entry under one is curation (below), never a save.
- A label is source text; the public read translates it under the kind's context for its vocabulary
  (`news tag`, `blog category`). The address is the term's identity and is answered as written.

## Curation

Who an entry is attributed to and what it is filed under are the Publisher's
(`PATCH /api/site/editor/entries/<kind>/curation`): a byline is a public statement about a person, and a
category is the Site's order. Both live on the entry rather than a version, so they are seen at once.

- `site_content.author_user_id` names a member of the Site whose core roles let them write entries. A new
  entry starts with its writer; a Publisher names somebody else or nobody. A member who leaves the Site
  leaves the byline empty and the entry in place.
- A reader is shown the name the person chose (`user_profiles.display_name`) or their first and last name,
  and their avatar only while it is a Public, ready image. Never an address: a person without a name to
  show is no byline. The same name rule serves threads, groups and revisions (`userDisplayNameSql`).

`GET /api/v1/entries/<kind>` answers a kind's published entries, newest first; `limit` cuts the list and
`categories=3,7,none` keeps the entries filed under any of those category ids, `none` standing for no
category. Both apply in the read, the filter before the cut, so a list of ten still finds ten. A list
with anything but ids and `none` in it is refused.

`GET /api/v1/entries/<kind>/<slug>` answers one published entry with its author and terms, and with
`include=related` the entries closest to it -- the same category counts two, every shared tag one, the
newest wins among equals. A detail Page asks this once for all of its parts.

## Rights

| Act | Widget content (`text`, `html`, `markdown`, `asset`) | Content types (`news`, `blog`) |
|---|---|---|
| Read drafts | Maintainer, Builder, Author, Publisher | Maintainer, Author, Publisher |
| Save a draft, submit | Maintainer, Builder, Author, Publisher | Maintainer, Author, Publisher |
| Publish, withdraw | Maintainer, Publisher | Maintainer, Publisher |

| Act on structure (Page, shell, Module selection, Navigation, Theme) | Who |
|---|---|
| Save, discard, restore, submit | Maintainer, Builder |
| Send back or withdraw a submission | Maintainer, Builder, Publisher |
| Publish | Maintainer, Publisher |

Core Admin passes every check through the central override. Authors may write any draft, not only their
own; the version check above keeps two writers from overwriting each other unseen. Every version
records who wrote it.

Site translations (`tr_site_lang`) are live the moment they are written, so writing them is a publish:
`Maintainer | Publisher`. Global translations are the operator's.

## Lifecycle

- A row bound to a draft-origin instance is deleted once no page or area revision of the Site contains
  a Widget with that instance id; until then a revision could be restored to it.
- A row bound to a preset-origin instance survives the deletion of every revision -- resetting a Site
  override removes structure, not the texts written for the preset's nodes. It goes with the Site.
- Deleting content deletes its versions, their text rows and its reference-index rows.

## Caching

Moving `published_version_id` moves the Site read marker, as moving a published revision does. Saves
and submissions do not: the live Site holds nothing of a draft.

## Reset

Resetting a Page or an Area to its Module's preset deletes the Site's override -- the scope's revisions
and pointers (`DELETE /api/site/cms/page/override`, `/api/site/cms/area/override`); for an Area that is
its structure only, and its Module selection stays as it is (DB.md, `site_area_scopes`). Nothing is
published, and nothing has to be: with no override left, the preset answers at once. Because that changes
what is live, it is the Publisher's act, and it is offered in Revisions only, beside the history it
discards. Content bound to the preset's own nodes stays and is shown by the preset; Widgets the Site
added go with the override. An operator resets a Module's Page from the command line with `phis page reset`
([CLI.md](./docs/CLI.md#page)), which runs the same database function.

A Builder's toolbar never resets. Its command discards the open Working Draft and shows what is
published again. A Module selection has no reset at all: its draft is changed or published.
