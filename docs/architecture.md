# Architecture and design decisions

[← back to the README](../README.md)

How the pieces work, and the places where this app deliberately departs from
the design handoff it was built from.

## The viewer

Story detail renders the actual uploaded geometry with three.js — `STLLoader`
for `.stl`, `ThreeMFLoader` for `.3mf` — auto-framed, drag to rotate, with an
idle spin that stops on first touch and never starts under
`prefers-reduced-motion`.

The files have Z pointing up and three.js has Y, so the model is turned before
it is measured and framed. Neither loader does that itself.

The handoff's lighting rig is kept exactly: hemisphere, a key at (3,5,4) and a
cool rim behind. It reads well on filament colours from near-black to bone
white, which is the whole job. The ground and grid moved to this palette,
because the print bed should look like the app it sits in.

Every colour the viewer draws with, lamps included, is a theme variable in
`globals.css`, read with `getComputedStyle`; a missing one is reported rather
than guessed. The lamps have tokens of their own, so a darker theme does not
mean a darker lamp. Tokens only code reads sit in an `@theme static` block,
because Tailwind drops theme variables that no class uses.

It declines anything over **50 MB** (`VIEWER_MAX_BYTES`) and says so, with the
model's size drawn against that limit so "180 MB" means something. That is not
a limit on what may be uploaded — the cap is 250 MB — it is a limit on what a
laptop can be asked to rebuild: the viewer downloads the whole file and expands
every triangle into typed arrays, and past that size the tab stops answering
for long enough that people assume the app has broken.

The decision is made from the stored `fileSize`, **before anything is fetched**.
That ordering is the point: a check after the download would still have pulled
a quarter of a gigabyte across the office and only then given up. The refusal
is amber rather than red because nothing has failed — the file is whole, it
prints, and Download and Open in PrusaSlicer are both built for meshes this
size where a browser is not.

Three details worth knowing:

- **The bytes come through the app.** `/api/models/[id]` streams the file from
  disk. There is nothing else it could do — files are not in the web root and
  there is no storage service to hand out a URL for — but it was the right shape
  even when an object store was in the way, because it keeps `connect-src` at
  `'self'` and the viewer needs no CSP relaxation. Verified with zero violations
  in a real browser.
- **It is scoped like the story.** Same `storyScope` fragment, so a client
  asking for someone else's model gets 404, not 403.
- **three.js is imported dynamically**, inside the effect. It is fetched when
  someone opens a ticket, or asks for a preview in the library, and never on
  the board or the queue.

The trade: every viewer load moves the whole file through Next. At 250 MB and a
handful of people that is fine. If this ever faces a wider audience, serve
`$DATA_ROOT/uploads` from the reverse proxy directly and widen `connect-src` to
that origin — but note that the ownership check in `authz.ts` is what makes a
model private, so anything bypassing the route has to carry that check with it.

## Uploads

`POST /api/upload` is a route handler rather than a server action, so the
browser can watch a real XHR progress bar — a large model over office wifi is
too long for a spinner.

Nothing is written to disk until the bytes have been inspected, and no story row
exists until the file is in place: a rejected upload leaves nothing behind, and a
story never points at a file that was not written. The write itself is atomic —
temp file, `fsync`, rename, `fsync` the directory — because the row created
immediately afterwards claims the file is whole, and a filesystem gives none of
that away for free.

`src/lib/models.ts` decides what is acceptable, against the bytes rather than
the filename:

- **Binary STL is identified structurally** — 80-byte header, uint32 triangle
  count, exactly 50 bytes per triangle. If `84 + count × 50` does not equal
  the file length it is not a binary STL. This check runs *first*, because
  some tools write the word `solid` into a binary STL's header and a naive
  sniffer reads that as the ASCII format.
- **3MF must be a zip containing a model part**, and the archive is guarded
  against inflating to an implausible size.
- **Extension and content must agree.** An STL renamed `.3mf` is refused even
  though both are printable.
- **Storage keys are generated, never derived from the filename** — that is
  how path traversal and object overwrites happen. The display name lives in
  a database column.

Bounding boxes are measured from the actual mesh, honouring the 3MF `unit`
attribute. Nothing is inferred beyond that — see the estimate decision above.

The box is stored twice: as text for reading (`dims`, whole millimetres) and as
three numbers to a tenth (`sizeX`, `sizeY`, `sizeZ`). The numbers are what a
model is held to the printer's build volume with, if the owner has set one
(`checkFit` in `src/lib/build-volume.ts`). Not fitting is **a warning, never a
refusal**: a model can be scaled or tilted in the slicer, and the app does not
know which. It is worked out when the ticket is read, so a changed build volume
applies to the tickets already waiting. A ticket from before the numbers were
stored has none and shows no warning; its rounded text is not used instead.

What the mesh encloses is measured too (`src/lib/mesh-volume.ts`). Summing
triangles gives a number for any mesh, right or wrong, so the answer is one of
three: a figure (`volumeMm3`), a range (`volumeMinMm3`, `volumeMaxMm3`), or why
there is neither (`volumeUnknown`).

- **Along every edge the triangles must run as often one way as the other.** A
  hole or a flipped triangle fails that, and the volume is not known (`open`).
  Corners are matched on equal coordinates, with no tolerance, and there is no
  guess at how large the hole is.
- **Each shell is measured by itself** and its size taken, so a part that is
  inside out is not subtracted from the others. An edge used four times joins
  nothing, for that reason: two parts that touch along it stay two. Parts back
  to back with whole faces left in between cannot be told apart that way and are
  not known (`overlap`).
- **Space that is inside twice is in doubt.** It may be a cavity in a part or
  two parts run together, and slicers do not agree on it. So the most counts it
  once and the least not at all; a cavity is never counted as solid without the
  other end beside it. Up to **5%** apart, the middle is given as one figure,
  which is then at most 2.6% out. Further apart it is a range. If the least is
  under half of the most, it is not known (`overlap`).
- **That space is sampled**, down 256 × 256 columns, each at a fixed random
  place in its cell. The columns measure the whole model too, whose volume the
  triangles give exactly, and count only when they are within 1% of it. When
  they are not, or the mesh crosses them too often, the boxes around the shells
  bound it instead: cruder, but certain. A shell that passes through itself is
  not caught then.
- **A mesh over two million triangles is not checked** (`too_large`), nor one of
  over two thousand shells. The tables take about 55 bytes a triangle, so 110 MB
  at that size; the columns come after them and take at most 32 MB. A
  model of 1.3 million triangles takes under two seconds. At the most an upload
  can hold it would be several times that, for an optional figure.
- In a 3MF, units and transforms apply, and anything skipped, unreadable or
  beyond plain triangles (a lattice, a surface, an object marked as not
  printed) makes the whole file unknown (`unreadable`).

The same pass counts the edges that do not join two triangles as a closed
surface does: used by one (`meshOpenEdges`), by more than two
(`meshSharedEdges`), or by two that face opposite ways (`meshFlippedEdges`).

- **It is a note to the admins and never a refusal.** Slicers close small holes
  by themselves and the app cannot tell which will. So whoever slices the model
  sees the counts, on a ticket still to be printed, on a library entry and as
  `file.mesh` in the API; whoever asked for it does not.
- **A clean model shows nothing**, and so does one from before this was counted.
  One that was not checked says so and why (`meshUnchecked`): the limits above
  hold here too, and hardly any more memory is used than the volume took. Past
  about 700,000 triangles, a file whose triangles hardly touch each other is not
  counted either.
- **It is about edges and nothing else.** Walls too thin to print, or parts that
  run through each other, are not flaws of this kind and are not mentioned.

Both are measured once, on arrival. `scripts/remeasure-volumes.ts` reads every
file again, for when this gets better
([Measuring the models again](deployment.md#measuring-the-models-again)). The
library stores the edges and no volume: that is measured when an entry is
requested.

`npm run verify:models` covers all of this with 182 checks, including a PDF and
an ELF binary renamed `.stl`, an STL that lies about its triangle count, a
traversal path inside a 3MF, and a zip bomb.

### How big a model may be, and the limit that was not real

The cap is **250 MB**, raised from the handoff's 50 MB because real work went
past it — multi-object plates and scanned meshes — and the app's answer was
"decimate the mesh", which is asking somebody to damage their model to fit an
arbitrary number.

Raising it turned up something worse: **the 50 MB was never real either.** Next
truncates a request body at 10 MB whenever middleware is in play, and this app
runs middleware on every route to mint the CSP nonce. Anything past 10 MB
arrived short, `request.formData()` threw on the truncated body, and the
uploader was told *"That upload did not arrive intact"* — which reads like a
network fault and sends people to look in the wrong place. It survived the
whole life of the app because every fixture in every suite is a few hundred
bytes; nothing had ever uploaded a big file. `verify:upload` now sends a 12 MB
model on every run, which is the cheapest thing that would have caught it.

Three numbers, in `src/lib/upload-limits.ts`, deliberately in one place because
the form, the validator, the OpenAPI document and the framework config all need
to agree:

| | |
| --- | --- |
| `MAX_UPLOAD_BYTES` | 250 MB — the file itself |
| `MAX_REQUEST_BYTES` | `× 1.2` — the whole multipart body, and the transport ceiling. It has to be the more generous of the two, or a file just over the cap gets truncated into a parse error instead of an honest "too large" |
| `MAX_INFLATED_BYTES` | `× 3` — what a 3MF may inflate to, scaled off the cap so raising one cannot leave the other behind |

### Why the memory is bounded by a queue rather than a stream

`request.formData()` buffers the entire body before a line of this app's code
runs, so peak memory is decided by how many large uploads overlap — not by
anything the validator does. The security audit named the two answers: a
streaming parse, or a size-based queue. This is the queue: at most two uploads
are handled at once (`MAX_CONCURRENT_UPLOADS`), a third waits rather than being
refused, and only a long queue gets a `503`.

The streaming parse is the better answer and it is not reachable from here. It
needs the file to stop arriving as multipart at all — a raw body with the wish
in a header, or a two-phase upload — because by the time a route handler can
see the request, the framework has already buffered it. That is a protocol
change touching the form, the API, the OpenAPI document and two suites, and it
is worth doing the day the queue is the thing that hurts.

## Storage is a directory

Model files live in `$DATA_ROOT/uploads`, at the path their `storageKey` names.
`src/lib/storage.ts` is six operations — `mkdir`, an atomic write, a read
stream, `unlink`, `copyFile`, and a path resolver — and that is the whole of it.

It used to be MinIO behind the S3 API, and the S3 part was never doing any work.
Every byte was already proxied through the app, because the deployment published
no port for storage and a signed URL would have pointed somewhere the browser
could not reach. The app made six calls. Those six calls are the six operations
above.

What the object store cost in exchange was a container, a credential pair, a
healthcheck, two AWS SDK packages, and eventually a supply-chain problem: MinIO
withdrew its community images *and* binaries, so the project mirrored one image
and then compiled its own, which still carried 63 HIGH/CRITICAL advisories that
no upgrade fixed because upstream's newest release shipped byte-identical
vulnerable dependencies. For five people and one printer, putting a few hundred
megabytes of STL onto a disk the app already had mounted, that was a great deal
of machinery to keep alive. [Deployment](deployment.md) tells that story from the
operator's side.

Three decisions inside it are worth knowing:

- **Writes are atomic, deliberately.** Temp file, `fsync`, rename, `fsync` the
  directory. S3 gave that away for free — an object appeared whole or not at all
  — and a filesystem does not, while the story row created immediately afterwards
  claims the file is complete.
- **Mode 644 under 755 directories**, not owner-only. Postgres' data directory
  being mode 700 is why the README carries a paragraph explaining you cannot back
  it up as yourself; one such trap is enough. Models are not secret at rest —
  they are gated at the route by `storyScope`. The cost is that *removing* the
  tree needs root or a container, which is the lesser annoyance: backups happen
  often and deletions once. Both modes live in `storage-layout.ts` because the
  app and the one-shot migration have to agree and once did not.
- **Keys are resolved, not prefix-matched.** `storageKey` comes from a database
  column, so `pathFor` resolves it and refuses anything that lands outside the
  root — the same reasoning `safe-redirect.ts` sets out at length. Keys are
  generated UUIDs, so it should never fire; the cost of being wrong is writing
  outside the volume.

## The library

Models an admin has checked, that anyone signed in may request. The rules are in
`src/lib/library.ts`, and most of them are about who owns a file.

**Every file has one owner.** A ticket's file is under `models/`, an entry's
under `library/`. Adding from a ticket copies the bytes, and so does requesting,
the way *Print again* already did, so nothing needs a reference count and each
side can let go without asking the other:

| | the ticket's file | the entry's file |
| --- | --- | --- |
| a ticket is withdrawn | deleted | untouched |
| an entry is retired, or put back | untouched | untouched |
| an entry's file is replaced | untouched | kept, as an earlier version |

Retiring sets a date rather than deleting, so it can be undone, and there is no
delete. The cost is disk: a copy per ticket, every file an entry has had, and a
retired model stays until somebody removes the row and its files by hand.
Removing an entry's row takes its `libraryVersion` rows with it, so note their
keys first.

**A file is replaced, never changed.** The entry's row names the file it has now,
with a version number and a note. The files it had before are in
`libraryVersion`, each under its own key with its digest. Only those: an entry
that was never replaced has no row there, so one added by an older image is
version 1 without anything having to say so.

- **Two people at once.** Whoever replaces a file names the one they mean by its
  SHA-256. That is compared with the file on the disk, and then the update names
  the key and version it was compared for. Postgres makes the second of two
  updates wait for the first and look again, find no such row, and the caller is
  told to read the entry again.
- **All or nothing.** The new file is written first, under a key no row names.
  The update, the row for the old file and the audit row are one transaction, and
  if it fails the new file is removed.
- **What is measured** comes from the new file: name, type, size, dimensions,
  edges, picture. An earlier version keeps none of it and is measured again when
  it is put back, so measuring better later needs no second pass over them.
- **Putting one back** copies it into a new version. The list only grows, and no
  two versions share a file.
- **Pictures.** One is kept under its model's key, so a new file starts without
  the old one's. The pages also put the version in the address of the picture and
  the model: within one page a browser reuses an image it has already loaded
  without asking.
- **A retired entry** can be given a new file, by an admin, and stays retired.
  Mending it is a reason to have taken it off.

**Adding from a ticket takes the bytes and nothing else.** A title or a filename
can name the person who asked, so the entry says only what the admin sent, its
filename is made from its own title, and the row does not record which ticket it
was. The audit trail does, for the admins. One thing cannot be stripped without
rewriting the model: a `.3mf` can carry its author's name inside. The form says
so.

**A request from the library is an upload in every respect.** It goes through
`checkWish` and `openRequest` with the bytes, not past them with a copied file,
so it is inspected again, starts `Requested`, and a rule added to intake later
applies to it the same day.

**The grid shows a picture of every model, and one in 3D at a time.** The viewer
downloads the whole file and holds a WebGL context, and browsers drop contexts at
about sixteen, so a page of two dozen live previews would cost hundreds of
megabytes and then break. So each card has a still picture, some thirty
kilobytes, loaded as it scrolls into view. The picture is the button for the 3D
view; opening one closes the last and stops its download.

The server draws the pictures itself, in `src/lib/picture.ts`: a software
rasterizer with a depth buffer, and a PNG written with Node's own `zlib`. No GPU,
no headless browser, no new package, and no image from a browser to trust. They
are seen with Z up, from the front, a little to one side and above, close to
where the 3D view opens.

- **When.** On adding, from the triangles read to measure the model, once the
  entry is saved: a drawing that fails costs the picture and nothing else. A
  model that has none, because it is older than the pictures or the app stopped
  halfway, is drawn the first time a page asks. Nothing needs running after an
  upgrade.
- **Where.** Beside the model, under its key with `.png` added. There is no
  column for it. `deleteModel` removes both; somebody removing a file by hand
  should take both too. Deleting only the `.png` has it drawn again.
- **Who.** `/api/library/[id]/picture` makes the check the model's own route
  makes. A browser may keep its copy but must ask before using it, so a retired
  entry's picture goes when the entry does.
- **What it may cost.** Triangles are read one at a time and never collected, so
  a drawing holds about 10 MB whatever the model. A binary STL already on the
  disk is read a megabyte at a time. The other formats have to be held whole, so
  those wait for one of the upload slots. Drawings asked for by pages are made
  one at a time, the rest wait, and each gives the thread back every few
  milliseconds. One that takes over fifteen seconds is given up.
- **When there is none.** The card has the plain button it had before, and the
  model is not tried again until the app restarts. That is so for a 3MF or an
  ASCII STL over two million triangles, and for a mesh with nothing to show.

## Importing from a link

Where a deployment switches it on, a request can start from a link to a model
on Printables or Thingiverse instead of from a file on the requester's disk. The server lists
the model's `.stl` and `.3mf` files, the requester picks one, and the server
fetches it. [Deployment](deployment.md#importing-from-a-link) covers switching
it on; this is how it is built.

**It is a second door onto the same room.** Everything that turns bytes into a
ticket — inspecting them, the atomic write, the row, the notification, the
audit event — used to live in the upload route, because that was the only way
a model arrived. It moved to `src/lib/intake.ts`, and both doors now hand it a
name and some bytes. The reasoning is the service layer's, unchanged: a rule
that lives in the caller holds only for the caller that remembered it. An
imported file is refused for exactly the reasons an uploaded one is, by the
same lines of code, and what the site *called* the file counts for nothing.

**The requester chooses the model; the code chooses the host.** This is the one
place the app makes a request to somebody else's server because a signed-in
person asked, so the question that shapes it is whose choice the address is:

1. The pasted link is parsed for a model id and thrown away
   (`src/lib/import-source.ts`). Only digits survive. The host is compared
   whole, after parsing — `printables.com.evil.example` and
   `printables.com@evil.example` both contain the right letters.
2. The listing is asked of one fixed endpoint, with the id as a GraphQL
   variable rather than part of a URL.
3. The download link comes back from that endpoint and is fetched only if it
   is on the one origin Printables serves files from. Anything else is refused
   before a connection is opened.
4. Redirects are an error. A redirect is the far end choosing a new address,
   which is the thing being prevented.

The listing is fetched again at import time rather than trusted from the
browser, so a client can name a file only by id, and only one that belongs to
the model it named. The download is cut off at the size the listing gave —
which was already held to the upload cap — so a file larger than advertised is
refused as it arrives rather than after it has been buffered.

**Two things it shares with an upload, on purpose.** The wish is validated
before anything is fetched: a colour that is off the shelf should not cost a
200 MB download to discover. And the fetch takes one of the same two slots an
upload does (`src/lib/upload-slots.ts`), because it holds the same memory; two
gates of two would have been a gate of four.

**Thingiverse bends two of those rules, each as little as it can**
(`src/lib/thingiverse.ts`). Its API is a REST one, so the id goes in a path:
the digits that survived step 1, and nothing else. And it answers a download
with a redirect to its file host, so that one call may be redirected, once, to
`https://cdn.thingiverse.com`, compared as an origin before anything connects.
The API's own `download_url` is not used; the address is built from the file's
id. A redirect from anything else, or a second one, is an error as before.

That API also needs a token, the operator's, in `THINGIVERSE_TOKEN`. One
function sends it, as a header, to the API's origin only, and so does
[a search](#searching-other-sites). `fetch` is never left
to follow the redirect: the second request is built from nothing, so there is
no header to strip. An error from the first is logged by name and cause rather
than whole, and a token that could not be a header is refused before `fetch`
can quote it back. Naming the source without a token stops the app. Ticked in
**Settings** and then deprived of its token, it answers `501` instead, because
the page that unticks it has to keep working.

The client knows nothing of tickets or uploads, so that something other than an
import — a search, say — can use it.

**The browser never talks to either site.** It posts the link to this app and
gets the listing back, which is why `connect-src 'self'` did not have to move.

**It is off by default, and Printables' API is not a published one.** Printables has no
documented public API; this speaks the GraphQL endpoint its own website uses.
That is the honest weak point, and it is handled by failing in words: the
answer is parsed against a schema, and a shape that does not match is a `502`
saying the API may have changed and to upload the file instead. Nothing falls
back to guessing. `Story.sourceUrl` records the model's page — rebuilt from
the API's own id and slug, never copied from what was typed — and is checked
again before it is rendered, because it becomes an `href`.

Only those two. MakerWorld answers a server's request for a model page with a
browser challenge, and by the account of the tools that do fetch from it, hands
files only to a signed-in session. That is not something a server can do on a
requester's behalf without pretending to be a browser.

`npm run verify:import` drives all of it against stand-ins
(`scripts/stubs/printables-stub.mjs` and `thingiverse-stub.mjs`), because most
of the above is refusals and a refusal can only be tested against a far end
willing to misbehave.

## Searching other sites

Where `SEARCH_SOURCES` names a site, the library's search box has a second
button, and `/library/search` shows the library's matches and then each site's.
[Deployment](deployment.md#searching-other-sites) covers switching it on.

**Each site answers for itself.** The page asks them all at once and draws one
section per site as it arrives (`<Suspense>`), so the library's matches never
wait. A site has eight seconds. One that is slow, down, or answering nonsense
is an answer like any other, `{ ok: false, why }`, and its section names it and
says what happened. The sections are also how a result stays under the name of
the site it came from, which Thingiverse's terms ask for.

**What goes out is the words.** `src/lib/site-search.ts` sends them with the
instance's own credential and the app's name, to three fixed addresses, with
redirects an error. Who is asking is used to count and goes no further. Neither
the words nor an address are logged: MyMiniFactory takes its key in the address.

**What comes back is not believed.** Every model is parsed against a schema,
and one that does not fit is left out. Its page has to be on the site's own
origin, or is built here from the id. Text is held to one line and a length,
without the invisible characters that reverse what is around them.

**Free, as far as each site says.** Cults3D is asked for free designs only, and
one that comes back with a price is dropped. MyMiniFactory marks what is in its
store, and those are dropped. Thingiverse's API lists no price at all.

**Pictures pass through the app**, because the browser may only load its own:
`img-src` did not move. A route that fetches an address from a request is the
classic way to be made to fetch any address, so `/api/search/thumbnail` takes
only one that a search signed, on one of the sites' picture hosts by exact name,
with no redirect, up to 2 MB, and passes it on only if its first bytes are a
raster image's. SVG is refused.

**Asked as little as will do.** An answer is kept for ten minutes, for
everybody, and two people asking at once share one request. Each site is asked
at most 60 times in five minutes and 400 in a day, and one person may start 20
searches in five minutes. A site that answers `429` is left alone for as long
as it says. All of it is in memory and starts again with the app.

**Requesting is importing.** On a Thingiverse result, where importing from
there is on, **Request** opens `/upload?link=…`, which puts the link in the box.
**Find the files** then looks it up; opening the address does not, because a
link on any other page could open it too. The others hand no files to an app
like this, so they open on their own site.

**Not Printables.** It can be imported from, one model at a time and by link,
and is not searched. It has no published API, and the terms of Prusa's websites,
printables.com among them, rule out automated extraction of their contents.
Searching is much nearer to that than fetching the one model somebody chose.

`npm run verify:search` drives it against `scripts/stubs/search-stub.mjs`.

## Starting prints

`PRINTER_ADDRESS` lets an admin send an accepted ticket's sliced file to a resin
printer and start it. The protocol is SDCP V3 (`src/lib/sdcp.ts`): JSON over a
WebSocket, and the file over HTTP in pieces of 256 KB, which a real
printer took far faster than the megabyte the protocol allows. What matters is not
sending a command but when not to, and that is `src/lib/printing.ts`.

**A person has to have looked.** The printer is idle with the last print still
hanging from its plate, and no sensor says otherwise. So a start stands on a
confirmation, which counts once, for half an hour, and until the printer is seen
to have printed. Seen means that its list of prints, its last task's id or its
count of film lifts is not what it was when the plate was confirmed. That is what
recordings of real printers show; the protocol does not promise any of it, which
is why the half hour is short.

**Everything is checked twice, and the second time counts.** Once when Start is
pressed, for an answer there and then, and again when the file has arrived,
minutes later. What cannot be read, or is a code nobody knows, is a no. Real
printers report states the published list does not have.

**The command goes out once.** A start is a row that moves through `sending`,
`commanding` and `printing`. One transaction makes it `commanding` and spends the
confirmation, holding the ticket's row, and only then is the command sent. If the
answer is lost the row is `unknown`, and there is no code that sends it again:
what happens next is reading. The ticket moves when the printer reports that file
under a task it did not have before, or shows it in its list of prints. After
two and a half minutes of an idle printer that has printed nothing the start is
called failed. Anything less clear waits for an admin to close it.

**The database keeps two people apart**, not the code: one index allows one start
under way in the whole table, another one use of a confirmation, and a constraint
refuses a command without one.

**The file never is in memory.** It comes in pieces of 8 MB at most, because the
middleware makes Next hold a request's body, and because a proxy may refuse a
larger one. It goes to the disk as it comes, is hashed and read from there, and
leaves 256 KB at a time. The reader (`src/lib/goo.ts`) walks a `.goo` from
layer to layer and never allocates by a number the file gives.

**Sending outlives the request that asked for it.** It is minutes long, so the
answer is a 202 and the page asks how it is getting on. There is no job queue: a
row whose process has not been heard from for three minutes was cut off by a
restart. If it was sending, nothing was started and nothing will be. If it was
past that, it is `unknown`.

**A tool may do the same, by the same functions.** `OPERATOR_TOKEN` opens
`/api/operator` to a tool on the owner's machine. `withOperatorToken` turns
`X-On-Behalf-Of` into that admin's `Actor`, with `via` set, and hands it to the
functions the browser's buttons use. `via` gives and takes no right. It puts the
token on the audit row, and asks for two things a person at a button need not say:
when they looked at the plate, and a name for the start, so that a retry is not
another one.

**A look that is told afterwards is held against the printer's own list.** The
button's look counts from the moment it is pressed, and the printer is read right
then. So a print started and stopped between somebody's look and their press goes
unnoticed there. A tool's is from minutes before, and a print started and stopped at the
printer's screen in between would be part of what is read. So the app asks when
each print began that an earlier confirmation did not already have. The printer
dates them by its own clock, so the look is moved into that clock by the time on
the status it sent. Two minutes are left for the clocks to disagree. A date that is
missing, impossible, in another unit or in the future refuses the look. The same is asked again
when the confirmation is about to be spent.

**What a ticket's print is doing is the printer's to say.** `src/lib/print-job.ts`
keeps one row for each print by the printer's task id (`printJob`), for one that was
sent from elsewhere and for how any of them ended, and one for each request on its
plate (`printJobTicket`), with that request's file, copies and result. It moves a ticket to Printing or to
Delivery only after asking the printer about that task and that file. It reports a
failed print as complete too, so Done takes a person's word that this one is not.

**A failed print is the one thing that takes a ticket back.** `assertTransition`
knows only steps forwards, and still does. `assertPrintReturn` is beside it, for
`notePrintEnded` alone: from Printing or Delivery to Accepted, in the transaction
that writes how the print ended, with a `story.returned` row. A paused print has not
ended. The next start goes by the same rules as the first, and the confirmation this
one used stays spent.

**A plate begins as one and ends by the piece.** One empty plate, one file and one
start are the same for everything on it, so `markPrinting` moves all its tickets in
one transaction or none. After that each has its own state, because one piece can
fail while the rest are good. `plateSize` is how many it was attached with: a
withdrawn request takes its row along, and fewer rows than that before the start
mean that the plate is out of date. A start from the site has one ticket.

**A task is on record once.** The task id is unique in the table. A record that the
printer was never seen printing can be attached again, and moves. The rows of all
the tickets it concerns are held meanwhile, in the order of their numbers, so that
it cannot count for the one as it goes to the other, and no two wait for each other.

`npm run verify:printer` and `npm run verify:operator` drive it against
`scripts/stubs/printer-stub.mjs`, which counts the commands it is given.

## Watching the printer

`CAMERA_URL` names a go2rtc that has the printer's camera. `src/lib/camera.ts` passes
on what it has, and `src/lib/replays.ts` keeps videos of whole prints.

**The app stands in between, and is not a proxy.** A browser never learns where the
camera is, and nothing a browser sends becomes part of an address. The app asks for two
things only, `api/stream.mp4` and `api/frame.jpeg` of the one stream in the
environment, with a client that follows no redirect. What comes back is looked at
first: one H.264 track and no sound, or a whole JPEG.

**One MP4 without an end, rather than HLS or WebRTC.** HLS leaves no connection to
close: whether anybody is still watching has to be guessed from requests that stop.
WebRTC goes around the app, so it could not check anybody after the start, and it does
not pass an HTTP tunnel. Here one connection from a browser is one to the camera, and
when either closes the other does. A script feeds it to the `<video>`, through
`MediaSource`, or `ManagedMediaSource` on an iPhone. It drops what is behind when it has
fallen back more than a few seconds. Where that cannot be done, there is a still every
two seconds.

**Whoever watches has a view.** It is a line in memory with an end, opened before
anything is asked of the camera, and named in every request. Views are what is counted
and what runs out. After a restart there are none, and a page is told `410`, as it is
when its time is up. There is one app process, as for `upload-slots.ts`; with two, each
would count its own.

**An answer that takes minutes is checked while it is given.** The usual gate looks
once, when a request comes in. `src/lib/relay.ts` asks again every ten seconds whether
the session is there and may still watch, and ends the answer when not. It is also the
one place where a source is closed, whoever ended it: the browser, the end of the view,
fifteen seconds of silence from the camera, or a browser that reads nothing. It takes
from the source only what is read, so a slow browser costs no memory. A replay goes
through it too.

**A replay is seen by whoever may open one of its tickets.** That is `storyScope`, on a
table that joins the two, and there is no second rule. The same scope picks the titles
that are said beside it. One plate is one row and one file, by the printer's id for the
print, however many tickets were on it. Those tickets are the ones on the print's record,
and only without a printer the ones that the sender names. When the record is moved to
another ticket, the first one loses the replay, and the new one has it once it is sent
again. How a print ended is said by the viewer's own tickets, and left out where those
differ.

**The policy gets one directive, where there is a camera.** `media-src 'self' blob:` is
for the live view: in Chrome a `MediaSource` can only be given to a `<video>` as an
address of that kind. Without `CAMERA_URL` the policy is what it was, to the byte.

`npm run verify:camera` drives it against `scripts/stubs/camera-stub.mjs`, which counts
the connections it has open. Whether a video plays is looked at in Chrome.

## Single sign-on

Where a deployment switches it on, people sign in through an OpenID Connect
provider the host runs, beside or instead of the password.
[Deployment](deployment.md#single-sign-on) covers switching it on and
[authentication](authentication.md#single-sign-on) the rules; this is where
the pieces live and how a sign-in passes through them.

**It is Better Auth's `generic-oauth` plugin, with the app's checks around
it.** No second auth stack and no table of its own: a linked identity is an
`account` row with `providerId: "oidc"`, as a password is one with
`credential`. What the app adds sits in three files:

| File | What it holds |
| --- | --- |
| [`src/lib/auth-methods.ts`](../src/lib/auth-methods.ts) | Pure configuration and rules: which methods are on (`authMethods`), the provider's settings (`oidcConfig`), who may be given an account (`mayProvision`), what `/reauth` offers somebody (`reauthWays`), which endpoints are closed (`disabledAuthPaths`). No request, no database — so `verify:sso` checks them in every mode. |
| [`src/lib/oidc-flow.ts`](../src/lib/oidc-flow.ts) | What the plugin does not check: the discovery document (`discoveryProblems`, `currentDiscovery`), the issuer-and-subject key (`ssoAccountId`, `normalIssuer`), how long ago somebody authenticated (`authTimeVerdict`, `ssoAuthenticatedAt`), whether an answer confirms it is still them (`reauthVerdict`), the profile step that replaces the plugin's (`ssoProfile`), and the one answer for an unverified address (`sameAnswerForUnverified`). |
| [`src/lib/auth.ts`](../src/lib/auth.ts) | Where both are wired into Better Auth: the plugin's configuration, `hooks.before` (closed paths, posted ID tokens, who may use `/link-social`, the per-sign-in discovery check, the re-authentication mark), `validateUserInfo` (the gate, and `linkRule` for linking), and the database hooks that drop tokens and date sessions. |

The screens are thin: `SsoButton` (`src/components/sso-button.tsx`) on the
sign-in, invitation and `/reauth` pages; the owner's *Connect* and
*Disconnect* on `/me` (`src/app/me/sso-panel.tsx`, `src/app/me/actions.ts`).

**A sign-in through the provider, step by step:**

1. **The button** posts to `/api/auth/sign-in/social` with `provider: "oidc"`,
   where to land, and — on `/reauth` — a flag saying this is a
   re-authentication.
2. **`hooks.before`** refuses a closed path or a posted `idToken`, fetches the
   discovery document and checks it, and refuses with 503 if it fails. For a
   re-authentication it marks the flow in its server-side state and sets
   `prompt=login` and `max_age=0` itself. With `OIDC_CONFIRM_WITHOUT_AUTH_TIME`
   it also records whose session asked, and on the way back reads whose session
   the browser holds, for step 7.
3. **The plugin** (after retrying discovery, if the start-up read failed)
   stores state, a PKCE verifier and a nonce, and answers with the
   provider's authorization URL. The browser goes there.
4. **At the provider** the person signs in, or is waved through on the
   session it holds, and is sent back to `/api/auth/callback/oidc`.
5. **The auth route** (`src/app/api/auth/[...all]/route.ts`) runs the request
   inside `withSsoRequest`, a per-request store.
6. **Better Auth** checks state against the browser, exchanges the code with
   the PKCE verifier and the client secret, and verifies the ID token:
   signature, issuer, audience, expiry, nonce.
7. **`ssoProfile`** holds the token's `iss` to `OIDC_ISSUER`, requires a
   `sub`, applies `reauthVerdict` if the flow was marked, asks userinfo
   only if the token has no address (and only about the same `sub`), and
   puts when the person authenticated into the request's store.
   `mapProfileToUser` keeps the address, a strict `email_verified` and a name,
   and nothing else.
8. **The identity is looked up** under `<issuer>|<sub>` (`accountSubject`):
   - **found:** that account is signed in;
   - **an account has the address:** Better Auth links only on a verified
     address, and asks `validateUserInfo` first, whose `linkRule` refuses the
     owner;
   - **nobody has it:** `validateUserInfo` asks `mayProvision`, and
     `user.create.before` stamps the role and inviter from the invitation.
9. **Database hooks** null the provider's tokens on the `account` row, record
   `auth.sso_linked` for every new link (a new account's included), and date the new session from the
   request's store rather than from now.
10. **The auth route** rewrites an unverified-address refusal into the one
    answer, and the browser lands where it was going — or on `/signin`
    (`/reauth`, `/me`) with an `?error=` code the page explains.

The owner's *Connect* is the same path entered through `/link-social`
instead: the server action runs it after `requireFreshAuth`, step 2 also
checks that the caller is the owner on a fresh session and not already
connected, every connection is marked as a re-authentication, and step 8 is
Better Auth's link path: the address must be verified and be the owner's own,
and `linkRule` requires the browser that came back to be signed in as the
account that started it.

**Why the profile step is replaced rather than wrapped.** The plugin's own
`getUserInfo` decodes the ID token for an address, and falls back to userinfo
with whatever access token it holds, merging what comes back without
comparing subjects. Replacing it is the only place to hold the issuer, the
subject and `auth_time` to what this app needs before an account is looked
up, and it is small enough to read in one sitting.

**Why the session hook needs a per-request store.** Better Auth creates the
session after the profile step, through a hook that sees only the session
row. The profile step is the only place `auth_time` is known, so it leaves the
answer in an `AsyncLocalStorage` scope the auth route opens around every
request, and the session hook reads it back.

`npm run verify:sso` runs it end to end against a stand-in provider
(`scripts/stubs/oidc-stub.mjs`), for the reason `verify:import` has one: most
of what matters is what the app refuses, and only a far end willing to
misbehave can show that.

## Decisions taken against the handoff

The handoff contradicts itself in two places and leaves three things open.
All five are settled, and recorded here so nobody has to re-derive them:

| Question | Decision |
| --- | --- |
| Tip pill radius — README §3 says `8px`, the prototype renders `999px` | **8px.** The tokens reserve `999px` for "avatars, dots and status chips only", so two written sources beat the render. |
| *Printing* column label — README §2 says amber `#79541a`, the prototype uses teal `#0b4340` | **Amber.** The tokens call amber "warning / in-progress only", and Printing is the in-progress state. It also makes the live column findable. |
| Where declined stories go — `Declined` is not in the flow, so it has no column | **Off the board entirely.** The board is for work that is still moving; the profile at `/me` carries the whole history, declined included. |
| The whole-board empty state, which the handoff says to ask about | **Minimal.** One quiet panel saying what is true, with the Upload button already above it. No invented onboarding. |
| Print-time estimates | **Dropped**, except for resin. See below. |

### The one stat that changed

The handoff's admin profile card is "Printer time given". There is no honest
number behind it once print-time estimates are gone, so rather than invent
one it counts something real — how much geometry has actually come off the
plate, in bytes. Swap it back the day a slicer is wired in and the hours are
known rather than assumed.

### Why there is no print-time estimate

A figure derived from the bounding box is a guess dressed as a measurement —
it cannot know infill, layer height, wall count or the printer's speeds, and
it is worst on exactly the models people care about. The handoff's definition
of done says nothing should claim to know what the printer is doing, and a
number someone might plan their afternoon around is the kind of claim it warns
about.

So the app shows only what it measured: **dimensions and file size**. A story
in *Printing* says `on the bed` and nothing more.

**Resin is the exception**, because the objection does not hold there. A masked
resin printer cures a whole layer at once, so the time is the number of layers
times the seconds each takes. Infill, walls and shape do not come into it, nor
does how many copies share the plate. Height is measured, and the layer height
and seconds are the owner's own settings. Material follows from the enclosed
volume, since resin prints are solid unless somebody hollows them. So a ticket
in a material **the owner has marked as resin** shows a rough time and cost
(`src/lib/resin.ts`), held to these rules:

- Nothing is read into a material's name. The mark is on the material, is
  copied onto the ticket when it is opened, and is never set by a migration.
- Every setting and measurement has to be there. With one missing that figure
  is not shown; there is no default and no zero. A volume that is a range gives
  a cost that is one, and where it is not known the ticket says why.
- Each says beside it what it assumes: one plate, the height as the file lies,
  a solid model. A slicer's figure is better, and the ticket says so.
- They are worked out when read and stored nowhere, so a corrected setting
  applies to the tickets already waiting. Once a print is out they are gone.

"Printer time given" stays as it is: a rough figure per ticket is not a total
worth keeping.

To add a real one for filament, run `prusa-slicer --export-gcode` in a background job after
upload and read `; estimated printing time` out of the G-code. `src/lib/models.ts`
says so at the point where the old heuristic used to live.

## The API, and why there is a service layer

Everything the queue can do is reachable over JSON as well as through the
forms — see [the API](api.md). Adding that changed the shape of the code in
one significant way, and it is the part worth knowing about.

The admin actions used to live entirely in `src/app/actions/stories.ts`: read
the `FormData`, check the role, check the transition, write the row, notify the
uploader, write the audit event, redirect. Copying that into a route handler
would have meant two implementations of four rules, and the second one only has
to forget once. So the operations moved to **`src/lib/stories.ts`**, which
takes an `Actor` and decides for itself who may do what. The server actions
became adapters — `FormData` in, redirect out — and the route handlers are
adapters too: JSON in, status code out.

The practical test of that is `npm run verify:api`, which drives the JSON
surface against every rule `npm run verify:queue` drives through the forms, and
gets the same answers.

Three decisions inside it that look odd on purpose:

- **The API answers 403 where a page answers 404.** Everywhere else, a surface
  you may not reach returns 404 so that a 403 cannot confirm it exists. That
  reasoning does not survive publishing an OpenAPI document:
  `/api/stories/{id}/advance` is listed at `/api/openapi.json`, so hiding it is
  theatre — and it would tell an honest client their ticket had vanished when
  the truth is that they are not the printer owner. Whether a *ticket* exists
  is still hidden, through the same `storyScope` fragment.
- **There is no endpoint that sets a status.** `advance` derives the next state
  rather than accepting one. An endpoint taking a target status is an
  invitation to skip a step, and the board's whole claim is that it shows where
  work actually is.
- **Nothing spreads a database row onto the wire.** `src/lib/api.ts` names
  every field it emits. That is what keeps `storageKey` — the file's path under
  `MODELS_ROOT` — out of every response without anyone having to remember to
  strip it, and it is what makes a column added tomorrow private by default.

**One caller is not a person.** `REQUEST_TOKEN` lets the owner's script add to
the library, change what it added there and open requests for people. It is a type of its own,
`RequestToken` in `src/lib/scope.ts`, not an `Actor` with a made-up id: a rule
that takes an `Actor` does not compile with it, and the few that accept it say
so. Opening a ticket takes both, whose it is and who is doing it, which are the
same person everywhere else. There is no user row behind the token, so the
trail has no `actorId` for it and says `request token` where an address goes. An
entry it added is marked `tokenAdded`, which is what lets it change that one and
no other. Entries from before the mark were marked from the trail, and one the
trail is not clear about is not marked.

The document at `/api/openapi.json` is assembled per request from two halves:
the app's own paths, written out, with request bodies converted from the same
Zod schemas the handlers validate with; and Better Auth's, generated by the
library so they cannot drift when a plugin is added or a version bumped.

The console at `/docs` is a plain HTML route rather than a page, because
Swagger UI's stylesheet expects to own the document and the root layout owns
this one — four self-hosted webfonts, a diner palette and a paper texture.
Swagger UI itself is copied out of `node_modules` at build time by
`scripts/vendor-swagger.ts`: a CDN would be refused by `script-src 'self'`,
would be unreachable on a NAS with no outbound internet, and would put a third
party in the request path of an otherwise entirely first-party tool.

## The audit page, and why it grew panels

`/admin/audit` was always defended with the same argument: for one printer and
five colleagues, a screen the owner glances at beats threshold alerts nobody
tunes and everybody learns to ignore. That argument has a hole in it — it only
works if somebody looks, and a reverse-chronological wall of rows is not
something anyone opens twice.

So three panels sit above the log, in `src/lib/dashboard.ts`. They answer the
questions a person arrives with, none of which a log answers by being scrolled:
**is anything being refused**, **where is work piling up**, and **what should I
buy**.

Two rules held while building them, and they are the interesting part:

- **Aggregation only.** No column exists because of this page, and nothing is
  recorded for it. Everything is derived from rows that were already there — the
  stage medians, for instance, are reconstructed from the `from` field every
  `story.status_changed` was already carrying. A dashboard that needs its own
  schema has stopped being a view and started being a feature.
- **Events from the trail, work from the tables.** The refusals panel reads
  `AuditEvent`; the material, colour and size panel reads `Story`. The audit
  trail is a log, not a warehouse, and querying it for things the domain tables
  already know is how a log slowly turns into a schema nobody meant to design.

No charting library. A CDN would be refused by `script-src 'self'`, would be
unreachable on a NAS with no outbound internet, and it is four bars — the same
reasoning that vendored Swagger UI rather than linking it.

## The feature-request track ('frr')

A second backlog lives at `/frr`: anyone files a feature request, and the owner
triages it through the same board, queue, status flow, conversation,
notifications and audit trail as a print — see
[Feature requests](feature-requests.md).

It is built as a deliberate **parallel** of the print backlog, not folded into
it. There is a `FeatureRequest`/`FeatureComment` pair of tables and a
`src/lib/features.ts` service that mirrors `stories.ts` operation-for-operation;
`Story`, the upload, the viewer and the JSON API are untouched, with no `kind`
flag threading feature logic through them. The pure rules sit beside the print
ones in `scope.ts` — `featureScope`, `FEATURE_FLOW`, `assertFeatureTransition`,
`featureRef` — and are kept parallel rather than merged into one generic helper
on purpose: the print rules are load-bearing and exercised directly by the
suites, so a shared cleverness a change to one backlog could bend for the other
is a worse trade than a little duplication. The *shape* is identical, which is
what makes the owner handle a request exactly as they handle a print.

Where the two backlogs meet is shared infrastructure, extended additively: one
`Notification` row can point at a story or a feature (a nullable `featureId`,
and the Activity feed routes to `/story` or `/frr` on whichever is set), and the
audit trail gained `feature.*` verbs. Neither change alters how a print behaves.
`npm run verify:frr` drives the whole track the way `verify:queue` drives the
print one.

## Later additions, kept thin

Several features that came after are deliberately additions on top of the two
backlogs rather than new subsystems, each covered by the verify suite for its
side:

- **Withdraw reaches `Accepted`, and a past print can be re-queued.** The
  withdraw window widened from `Requested`/`Declined` to include `Accepted`
  (before the bed is committed). `requeueStory` clones an old ticket into a
  fresh `Requested` one, copying the file server-side (`copyModel`) to a new
  object so the two own independent bytes. The wish can be changed on the
  way: the control leads to `/story/{id}/again`, the request form filled in
  with the old ticket, and `POST /api/stories/{id}/requeue` takes the changed
  fields and validates the merged wish exactly as an upload's.
- **`/history`** is a scoped read of the finished prints (`Delivery`/`Done`/
  `Declined`) through the same `storyScope`, filtered by status/material/date,
  with the re-queue control on each row. `/board` and `/me` are untouched.
- **The benefits (tips) are owner-managed data**, not a constant: a `Benefit`
  table the owner edits at `/admin/benefits`, seeded with the original five.
  `Story.tip` stays a plain string so a past request survives an edit, and the
  upload endpoint validates the tip against the current *active* list — the
  catalogue, not the form, is authoritative.
- **Materials and colours are owner-managed data**, with ordered
  `CatalogMaterial` and `CatalogColor` rows. The upload page reads only active
  combinations and the upload endpoint repeats that lookup authoritatively.
  A story snapshots the labels, representative hex, CSS swatch, and swatch
  mode, and whether the material was marked as resin, so later catalogue edits or deletion do not rewrite history. Swatch
  mode is explicit data (`solid`, `gradient`, or `whatever`), never inferred
  from an editable label.
- **A feature request's priority is editable in any status, and both `/frr`
  views filter** by priority/status/category. The filter is ANDed onto
  `featureScope`, so it can only ever narrow a caller's own set.
- **A print request has a priority**, as a feature request has had since
  FRR-104 — and built as the parallel of that, not a shared piece: its own
  `StoryPriority` enum and `changeStoryPriority` in `stories.ts`, drawn with
  the same `PRIORITY_CHIP`. Set on the request form, changeable on the ticket
  by the requester or the owner, and over `POST /api/stories/{id}/priority`.
  Two deliberate differences from the feature side: it is only editable while
  the ticket is on the rail (a finished print has nothing left to order, and
  editing it afterwards would rewrite what was asked for), and the board card
  marks it only when it is *not* medium, so the mark means something. The
  queue's *Waiting on you* reads high first, oldest first within a priority.
- **Prints by person** (`/admin/prints`) is the owner's answer to "what has
  this person sent me". It adds no new read: the list is `listStories` with an
  `uploaderIds` filter ANDed onto `storyScope` like every other filter, so the
  same parameter on `GET /api/stories` gives a client their own tickets or
  nothing. The roster with a count per person (`listPeopleWithPrints`) is the
  one new query, and it refuses anyone but the owner in the service — a count
  beside each colleague's name is a view into other people's work. The
  selection is a query string of ids, each person a link that toggles itself,
  so there is no form control and nothing to hydrate.
- **An optional free-text print-settings field** rides along on a request and
  shows on the ticket for the owner. The structured / access-gated "advanced
  mode" is deferred.

## What is deliberately not built

- **Slack, or any chat, for notifications.** They go to the Activity panel and,
  where mail is configured and the person has not switched it off, to their
  inbox — `notify()` is the one place both are decided. Nothing posts to chat.
- **Editing the emails from the app.** The owner can see every message as it
  is sent, at `/admin/mail`; the wording and the look live in
  `src/lib/email.ts`.
- **A designed whole-board empty state.** There is a minimal one that says what
  is true rather than showing a blank page, but the handoff asks for a design
  decision here — treat it as a placeholder.

## Layout

```
prisma/
  schema.prisma          auth tables (Better Auth's shapes) + domain models
  migrations/            one directory per change; each must leave the previous image working
  seed.ts                bootstraps the first admin, prints its setup link (or, SSO-only, whether the owner is connected)
  reset-token.ts         set-password token format, shared with the app
src/lib/
  auth.ts                Better Auth config — the invite gate lives here
  auth-client.ts         browser client (username, passkey, admin)
  auth-rules.ts          username and password rules, shared with the forms
  auth-methods.ts        which ways in are on, and who may be given an account
  oidc-flow.ts           what single sign-on checks beyond the library: discovery, issuer, subject, auth_time
  authz.ts               requireUser/requireAdmin, notify, the printer owner
  scope.ts               pure authorisation rules: scopes, the two status flows
  reauth.ts              "sign in again" before handing out access
  invites.ts             invite lifecycle, and the claim an account is opened under
  password-reset.ts      minting, reading and restoring set-password links
  tokens.ts              CSPRNG tokens, digests, initials
  email.ts               Resend → SMTP → nothing; every message the app sends, and its previews
  audit.ts               the append-only trail
  dashboard.ts           the three panels above the audit log
  stories.ts             every operation on a print ticket — the rules, once
  features.ts            every operation on a feature request — the 'frr' track
  benefits.ts            the owner-managed benefits (tip) catalogue
  catalog.ts             request schemas, priorities and catalogue types, shared with the browser
  catalog-data.ts        live material/colour reads and the authoritative lookup
  models.ts              upload validation + mesh measurement
  build-volume.ts        whether a measured model fits the printer — pure
  mesh-volume.ts         what a mesh encloses, or that it cannot be known — pure
  resin.ts               rough time and cost of a resin print — pure
  intake.ts              bytes into a ticket — shared by upload and import
  library.ts             the shared library: adding, replacing a file, retiring, requesting
  library-picture.ts     when a library model's picture is drawn, and where it is kept
  picture.ts             triangles into a PNG: the rasterizer — pure
  library-upload.ts      a multipart request with a model for the library: a new entry's, or an entry's new one
  request-token.ts       REQUEST_TOKEN: read, refused when too short, compared
  helper.ts              what the request token may ask for
  operator-token.ts      OPERATOR_TOKEN: the same, and refused when it is the request token
  operator.ts            what the operator token may ask for, and in whose name
  printer-address.ts     PRINTER_ADDRESS: a host; an IP must be private at startup, a name when it is used
  sdcp.ts                the printer's protocol: reading it, sending a file, and one command
  goo.ts                 whether a sliced file is one, whole, and what it says of itself
  sliced.ts              attaching a sliced file to a ticket, and checking it
  sliced-retention.ts    when a sliced file is removed
  printing.ts            the plate's confirmation and the start: every condition, and what became of it
  print-job.ts           one print by the printer's id: seen printing, finished, or noted as failed
  camera-source.ts       CAMERA_URL and the rest: read, and refused by name
  camera.ts              the live view: who may watch, how many, and what is asked of go2rtc
  relay.ts               passing a source to one browser, for as long as both are there and it may
  now-printing.ts        what the printer says it is doing, asked seldom
  replays.ts             videos of whole prints: taking one in, who may see it, sending it out
  replay-retention.ts    when a replay is removed
  mp4.ts                 whether a file is a video that browsers play, and how long it is
  byte-range.ts          one Range header — pure
  import.ts              fetching a model from a link, and what it refuses
  import-http.ts         what the clients for those sites share: limits, and failing in words
  import-source.ts       what counts as a link, and which sources are on
  thingiverse.ts         the Thingiverse API: its token, and the one redirect allowed
  search-source.ts       which sites are searched, what is sent, which hosts pictures come from — pure
  site-search.ts         asking them: timeouts, memory, limits, and the pictures
  upload-slots.ts        how many models are held in memory at once
  upload-limits.ts       the three size limits, in one place
  storage.ts             model files on disk: atomic writes, generated keys
  storage-layout.ts      file and directory modes, shared with the migration
  slicer-token.ts        the short-lived credential in an "Open in PrusaSlicer" link
  notifications.ts       the Activity feed, scoped by recipient
  api.ts                 the JSON boundary: 401/403, Origin, wire format
  openapi.ts             the OpenAPI 3.1 document, app half + Better Auth half
  csp.ts                 Content-Security-Policy builder + nonce
  safe-redirect.ts       redirect targets, decided by a URL parser
  client-ip.ts           whose address the audit trail believes
  contributors.ts        who is credited on /about; generated by `npm run contributors`
  db.ts, runtime.ts      the Prisma client; build-phase detection
src/i18n/                the request's language and its messages — see docs/i18n.md
  locales.ts             what a language code is, and the order a request's language is chosen in
  catalogue.ts           the languages: every file in messages/, found by the bundler; each laid over English
  request.ts             next-intl's per-request config: the chosen language and its catalogue
  server.ts              getClientMessages: one screen's groups, for its NextIntlClientProvider
  client-groups.ts       which message groups each screen sends its client components
messages/                one file per language the app offers; en.json is the source of truth
src/app/
  signin/  reauth/       sign-in; the re-authentication prompt
  invite/[token]/        the registration page and its server action
  set-password/          where a reset link lands; sets no session
  welcome/               passkey enrolment after registration
  board/                 the rail: tickets still moving, scoped per role
  queue/                 the printer owner's queue, urgent first
  upload/                the request form: dropzone, wish, XHR progress
  story/[id]/            a ticket: viewer, facts, priority, conversation
  story/[id]/again/      the request form again, filled in from an old ticket
  library/               the shared library: the grid, an entry, its request form, adding; search/ asks other sites too
  watch/                 the printer, live
  replays/               videos of earlier prints: the list, and one of them
  history/               finished prints, filterable, with "Print again"
  me/                    your own tickets and the profile card; your language; the owner's single sign-on panel
  about/                 what the app is, its licence and source, who made it
  frr/                   the feature-request track: board, new, queue, [id]
  docs/                  the Swagger console (a route, not a page)
  actions/               server actions — thin adapters over src/lib
src/app/admin/           the printer owner's pages; 404 for anyone else
  invites/               the guest list: invite, reset, suspend
  prints/                prints by person
  catalog/               materials and colours on the shelf
  benefits/              the benefits catalogue
  audit/                 the dashboard and the log
src/app/api/
  auth/[...all]/         every Better Auth endpoint, inside the per-request SSO store
  upload/                the multipart door onto intake.ts
  import/                the link door: list a model's files, import one
  stories/               list, read, withdraw
  stories/[id]/…         advance, decline, flag, comments, priority, requeue, sliced, print
  printer/               "plate clear, printer ready"
  operator/              the operator token's: approve, attach, check, confirm, start, and how it ended
  catalog/               what can be asked for right now
  models/[id]/           the model's bytes, scoped like the ticket
  library/               list and add; [id]/ reads, edits, requests and serves one, replaces its file and puts one back
  search/thumbnail/      a picture from a search result
  helper/                the request token's routes, and the only ones that take it
  notifications/         the Activity feed
  openapi.json/          the document
  health/                the only endpoint with no session
src/components/          shared pieces: cards, chips, the viewer, the pickers, the SSO button
scripts/
  deploy-wizard.sh       on the host: pick an image, read the upgrade notes, verify, deploy, roll back
  release-wizard.sh      in a checkout: a release from the changelog to the published images
  full-test.sh           the whole local run: gates, a fresh stack, every suite
  tests/                 the three shell scripts above and the slicer helper, tested in sandboxes
  verify-models.ts       validator vs. hostile fixtures
  verify-auth.ts         registration, sign-in and password reset
  verify-sso.ts          single sign-on, and everything a provider can get wrong
  passwords-off-probe.ts verify:sso's child process: the server side with AUTH_METHODS=oidc
  provider-confirms-probe.ts verify:sso's other child: the auth endpoints with OIDC_CONFIRM_WITHOUT_AUTH_TIME=true
  verify-upload.ts       upload -> board -> ticket, and printing again
  verify-import.ts       a model from a link, and every way the far end can misbehave
  stubs/                 stand-ins for Printables, Thingiverse, the searched sites, an OIDC provider, a printer and its camera
  verify-queue.ts        the queue, the flow, priority, prints by person
  verify-frr.ts          the feature-request track, filed and triaged
  verify-benefits.ts     the owner-managed benefits catalogue
  verify-catalog.ts      the owner-managed material/colour catalogue
  verify-library.ts      the shared library, and which copy of a file outlives what
  _race.ts               two changes to one entry that are certain to overlap, for the two suites that need them
  picture-probe.ts       verify:library's child process: the queue for pictures
  verify-search.ts       searching other sites, and what they can get wrong
  verify-helper.ts       the request token, what it may change, and what it cannot do
  verify-api.ts          the JSON API, the document and the console
  verify-passkey.ts      WebAuthn in a real browser
  security-probe.ts      OWASP-mapped security probes
  check-secrets.ts       credential shapes in tracked files; also the pre-commit hook
  check-links.ts         internal markdown links and anchors
  use-container-env.ts   points the host-side suites at the running stack
  vendor-swagger.ts      copies Swagger UI into public/docs at build time
  export-storage.ts      the one-shot copy of models out of the old object store
  update-contributors.ts regenerates src/lib/contributors.ts from main's history
  prusa-open.sh          the "Open in PrusaSlicer" helper: fetches the model, opens the slicer
  install-slicer-handler.sh, .ps1   registers ppp:// for it, on Linux and on Windows
  screenshot.ts          the main screens to PNG
```
