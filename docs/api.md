# The API

[← back to the README](../README.md)

Everything the app does over HTTP, and how to drive it yourself.

There is a console at **`/docs`** — Swagger UI, served from this origin, with
your session already attached. It is linked from the account menu. This page is
the reading version: what the endpoints are for, and the handful of decisions
that will otherwise surprise you.

## The short version

```bash
# 1. Sign in. The token comes back in a response header.
TOKEN=$(curl -si https://print.example/api/auth/sign-in/username \
  -H 'content-type: application/json' \
  -d '{"username":"ayla","password":"…"}' \
  | grep -i '^set-auth-token:' | cut -d' ' -f2 | tr -d '\r')

# 2. Use it.
curl -s https://print.example/api/stories \
  -H "authorization: Bearer $TOKEN" | jq '.stories[] | {ref, title, status}'
```

## Authentication

There is **no public sign-up and no API key for an account**. One exists only
where an invitation was accepted, and the API uses the same session as the
browser. Two ways to carry it:

| | |
| --- | --- |
| **Session cookie** | What a browser already holds. `Try it out` at `/docs` works with no setup at all. |
| **Bearer token** | Any sign-in response carries `set-auth-token`. Send it back as `Authorization: Bearer <token>`. |

The bearer token **is** the session token. That has consequences worth knowing
before you paste one into a script:

- Signing out revokes it, at the same instant it revokes the cookie. So does an
  admin revoking access, and so does a password reset.
- It carries exactly the authority of the account it came from — no more, and
  no less. There is no scope, no read-only variant and no long-lived key.
- It lasts as long as a session does: **twenty minutes of inactivity**. A
  script that runs longer than that between calls has to sign in again — which
  is the intended answer for anything unattended.
- Unlike the cookie it is not `HttpOnly` and not `SameSite`-protected. It lands
  in shell history, in CI logs and in `ps` output. For anything that runs
  unattended, sign in fresh rather than reusing the token from the browser you
  are sitting in, and sign out when the job is done.

Nothing else is a way in to these endpoints. There is no `?token=` parameter,
no basic auth, and no header that names a user. An instance can also have a
[request token](#the-request-token), which opens a few endpoints of its own and
none of these.

## What you can reach

| | | |
| --- | --- | --- |
| `GET` | `/api/health` | Can the app serve? The only endpoint with no session. |
| `GET` | `/api/stories` | Your tickets. The printer owner's is everyone's, and `?uploader=<id>,<id>` narrows it to particular people. |
| `GET` | `/api/stories/{id}` | One ticket. |
| `DELETE` | `/api/stories/{id}` | Withdraw your own request. |
| `POST` | `/api/stories/{id}/advance` | Move it one step along. *Printer owner.* |
| `POST` | `/api/stories/{id}/decline` | Say no, with a `reason` (up to 200 characters) if you like. *Printer owner.* |
| `POST` | `/api/stories/{id}/flag` | Flag a model problem, with a reason. *Printer owner.* |
| `DELETE` | `/api/stories/{id}/flag` | Clear the flag. *Printer owner.* |
| `GET` `POST` | `/api/stories/{id}/comments` | The conversation on a ticket. |
| `POST` | `/api/stories/{id}/priority` | Set how much it matters: low, medium or high. Yours, or any as the printer owner. |
| `POST` | `/api/stories/{id}/requeue` | Print your own ticket again from the same file, changing what you like. |
| `GET` | `/api/notifications` | Your Activity feed. |
| `POST` | `/api/notifications/read` | Mark one read, or all of them. |
| `GET` | `/api/catalog` | The materials and colours on offer right now, and which sites — if any — this instance imports from. |
| `POST` | `/api/upload` | Upload a model and open a request. Multipart. |
| `POST` | `/api/import/files` | What a link to a model offers: the model and its printable files. `501` unless the instance imports. |
| `POST` | `/api/import` | Open a request from one of those files instead of an upload. |
| `GET` | `/api/models/{id}` | The model's bytes. |
| `GET` `POST` | `/api/stories/{id}/sliced` | The sliced file on a ticket, and [attaching one](#attaching-a-sliced-file); `/uploads/{uploadId}`, `/check`, `/file` and `/picture` go with it. *Admins, where there is a printer*, as are the next three. |
| `POST` | `/api/printer/ready` | "Plate clear, printer ready": `{ "plateEmpty": true, "resinReady": true, "tankReady": true }`. For one start, for 30 minutes. |
| `POST` | `/api/stories/{id}/print` | Start the sliced file named by `sha256`. `202`; `GET` says how it goes, and `409` why not. |
| `POST` | `/api/stories/{id}/print/cancel`, `/close` | Call off one that is still being sent; close one the printer never answered. |
| `POST` | `/api/camera/views` | Begin to watch the printer: `{ view: { id, endsAt } }`. `429` with two open already, `503` with six in all. *Where there is a camera*, as are the next three. |
| `DELETE` | `/api/camera/views/{id}` | Stop. |
| `GET` | `/api/camera/views/{id}/live`, `/still` | The video, an MP4 without an end; or one JPEG, once a second at most. `410` when the view is over: open another. |
| `GET` | `/api/camera/views/{id}/printing` | What the printer is doing, and which ticket it is if you may open it. |
| `GET` | `/api/replays` | Replays of prints that had something of yours on the plate. `?after=` takes `nextCursor`. |
| `GET` | `/api/replays/{id}/video` | One of them, with `Range`. |
| `GET` | `/api/library` | The shared library, newest first. `?q=` searches titles; `?retired=true` finds an admin the retired ones. |
| `POST` | `/api/library` | Add a model: multipart with a file, or JSON with a `storyId` whose file to copy. *Admins.* |
| `GET` | `/api/library/{id}` | One entry. An admin also gets `file.mesh`, as on a ticket: how many edges are open, shared by more than two triangles or flipped; and `sha256`, `version` and `versions`, as under [the request token](#replacing-a-file). |
| `PATCH` | `/api/library/{id}` | Change what it says, or retire and restore it with `retired`. *Admins.* |
| `PUT` | `/api/library/{id}/model` | [Replace its file](#replacing-a-file). *Admins.* |
| `POST` | `/api/library/{id}/versions` | Put an earlier file back: `{ "version": 2 }`, and a `note` if you like. Makes a new version. *Admins.* |
| `POST` | `/api/library/{id}/request` | Open a request for it: an upload's fields, without the file. |
| `GET` | `/api/library/{id}/model` | The entry's bytes. |
| `GET` | `/api/library/{id}/picture` | A still picture of it, as a PNG. `404` when it cannot be drawn. |
| `GET` | `/api/search/thumbnail` | A picture on the page that searches other sites. Takes only addresses that page wrote. |
| `GET` | `/api/openapi.json` | This surface, machine-readable. |
| | `/api/auth/*` | Every Better Auth endpoint — sign-in, passkeys, admin, reset. |

`{id}` is the numeric id — `4`, not `PPP-104`. The display ref comes back on
every ticket as `ref`.

## Five things that will otherwise surprise you

**1. There is no "set the status" endpoint.** The flow is
`Requested → Accepted → Printing → Delivery → Done`, forwards, one step at a
time, and `advance` derives the next state rather than taking one. That is the
point: an endpoint accepting a target status is an invitation to skip a step,
and the board's whole claim is that it shows where work actually is. One thing
takes a ticket back: a print recorded as failed or cancelled, with
[the operator token](#the-operator-token), returns it to `Accepted`. `Declined`
is reachable only from `Requested` — once the printer owner has said yes,
saying no is a conversation rather than a state change.

**2. `404` and `403` mean different things, deliberately.** A ticket you may
not see is `404`, because a `403` would confirm it exists — the same rule the
pages follow. An *action* you may not take is `403`, because these endpoints
are listed in `/api/openapi.json` and pretending they are missing would help
nobody and confuse an honest client whose ticket is fine.

**3. Withdrawing is the requester's, and it is not the printer owner's.**
Seeing every story is the widest scope in the app and it still does not include
deleting somebody's request. And it only works while nobody has acted on it —
`Requested` or `Declined`. Past that you get `409` and the name of the person
to ask.

**4. Writes refuse a foreign `Origin`.** CSRF here rests on `SameSite=Lax` plus
an Origin check, which is Better Auth's model and the app keeps to it. A
request with *no* `Origin` header is fine — that is `curl`, and it is not a
browser being driven by somebody else's page. A request with the wrong one is
`403`.

**5. Uploads are multipart, and the bytes decide.** `.stl` and `.3mf` only, at
most 250 MB, validated against the file's actual content rather than its name —
an STL renamed `.3mf` is refused. Nothing reaches storage until the file has
been inspected and no ticket exists until the object is in place, so a rejected
upload leaves nothing behind. The uploader comes from the session: an
`uploaderId` or a `status` in the body is ignored.

Material and colour values come from the owner's live catalogue, not a fixed
API enum. `GET /api/catalog` lists the pairs on offer right now — the same read
the request form makes — as `{ materials: [{ name, colors: [{ name, hex, style,
mode }] }] }`. The server checks the pair again when the upload arrives, so a
retired or removed choice is refused even if an older client still posts it.

```bash
curl -s https://print.example/api/upload \
  -H "authorization: Bearer $TOKEN" \
  -F file=@clip.stl \
  -F title='Cable clip' -F material=PETG -F colorName=Slate \
  -F quantity=2 -F tip='A beer' -F note='Teal if you have it'
```

A request from the library is the same request with the file already on the
server. The same checks run and the ticket starts `Requested`; leave the title
or `modelPageUrl` out and they come from the entry. Each entry also carries
`page` and `requestPage`, the addresses a person would open, so a search built
on `GET /api/library` can link straight to the form.

```bash
curl -s "https://print.example/api/library?q=clip" -H "authorization: Bearer $TOKEN"
curl -s https://print.example/api/library/7/request \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"material":"PETG","colorName":"Slate","quantity":2,"tip":"A beer"}'
```

An entry that has been retired since answers `409`.

## The request token

For a script of the owner's that finds models and asks for prints on people's
behalf. It is not a session and not an account: it can put a model in the
library, improve one it put there, and put a request in somebody's queue, and an
admin still has to say yes.
Off unless the instance sets `REQUEST_TOKEN` — see
[A token for your own script](deployment.md#a-token-for-your-own-script).
Without it, everything below is `404`.

Send it as **`X-Request-Token`**. It is not a bearer token, and it is `401`
everywhere outside `/api/helper`; a session, an admin's included, is `401`
inside.

| | | |
| --- | --- | --- |
| `GET` | `/api/helper/people` | `{ people: [{ id, name, email }] }`: everybody whose access is not suspended. |
| `GET` | `/api/helper/options` | `{ materials: [{ name, resin, colors: [{ name, hex, style, mode }] }], tips: [{ label, preferred }], buildVolume, resinEstimates: { time, cost } }`. `buildVolume` is `{ width, depth, height }` in millimetres, or null. With no tips on offer, any is accepted. |
| `GET` | `/api/helper/library` | `{ models, nextCursor }`, as `/api/library`, current entries only. Takes `q`, `limit` and `before`. |
| `GET` | `/api/helper/library/{id}` | One current entry, the `sha256` of its file as it is stored now, its `version`, and `versions`: `[{ version, createdAt, note, sha256 }]`, newest first. `note` is null for version 1. |
| `PATCH` | `/api/helper/library/{id}` | Change `title`, `designer`, `license` or `sourceUrl` of an entry the token added. One left out keeps its value; anything else in the body is `400`. `{ model }`, with the entry as `GET` gives it. |
| `PUT` | `/api/helper/library/{id}/model` | [Replace the file](#replacing-a-file) of an entry the token added. `{ model }`, the same. |
| `POST` | `/api/helper/library` | Add a file, with the multipart fields of `/api/library`: `file`, `title`, and optionally `designer`, `license`, `sourceUrl`. `201` with `{ model }`. |
| `GET` | `/api/helper/requests?person={id}` | `{ requests, nextCursor }`: one person's tickets, newest first. Takes `limit` and `before`. |
| `GET` | `/api/helper/requests/{id}` | One ticket. |
| `POST` | `/api/helper/requests` | Open one: `personId`, `libraryId` and the fields of `/api/library/{id}/request`. `201` with `{ request }`. |

A request is a ticket as `/api/stories` gives it, with `person: { id, name,
email }` for whose it is. An unknown person and a suspended one are both `404`,
a retired entry is `409`, and the rest is refused as it is for anybody.

```bash
curl -s https://print.example/api/helper/library \
  -H "x-request-token: $REQUEST_TOKEN" \
  -F file=@clip.stl -F title='Cable clip' -F license='CC BY 4.0'
curl -s https://print.example/api/helper/requests \
  -H "x-request-token: $REQUEST_TOKEN" -H 'content-type: application/json' \
  -d '{"personId":"…","libraryId":7,"material":"PETG","colorName":"Slate","quantity":1,"tip":"A beer"}'
```

There is no endpoint here to approve, start, move, decline, flag, withdraw, comment,
retire, put an earlier file back, invite or download, and an entry somebody else
added is `403`. The audit trail names the token, and who the
request was for; the admins are told it was added for that person, and the
person is told it was requested for them.

### Replacing a file

For a design that is being improved. The entry keeps its number and its links;
the new file is inspected as an upload is, and the size, dimensions, surface and
picture are taken from it. The old file is kept, and tickets already made from
the entry keep their own copy. The request is the same at
`/api/library/{id}/model` for an admin.

```bash
now=$(curl -s https://print.example/api/helper/library/7 \
  -H "x-request-token: $REQUEST_TOKEN" | jq -r .sha256)
curl -s -X PUT https://print.example/api/helper/library/7/model \
  -H "x-request-token: $REQUEST_TOKEN" \
  -F file=@clip-v2.stl -F expectedSha256="$now" -F note='Thicker hinge'
```

- **`expectedSha256` is the file you improved on**, as you read it before you
  started. If the entry has another by then, the answer is `409`: read it again,
  and see what changed before sending yours. Of two sent at the same moment, one
  is `409`.
- **`note` is one line** of at most 200 characters on what changed.
- **The file it already has** is a `200` with the entry as it is. No version is
  made and the note is not kept.

### Attaching a sliced file

Only where the instance has a printer
([Starting prints from a ticket](deployment.md#starting-prints-from-a-ticket));
`404` elsewhere. For a script that slices accepted requests: it can attach the
result, and an admin still has to check it, confirm the printer and press start.
There is no endpoint for the token to do any of those.

| | | |
| --- | --- | --- |
| `GET` | `/api/helper/requests/{id}/sliced` | `{ ref, status, modelSha256, maxBytes, pieceBytes, sliced, upload }`. `modelSha256` is the ticket's model as it is stored now. `sliced` is what is attached, with `outOfDate` when the model has changed since. `upload` is an unfinished one. |
| `POST` | `/api/helper/requests/{id}/sliced` | Open an upload: `filename`, `size`, `modelSha256` (what you sliced) and `sha256` (of the sliced file). `201` with `{ upload: { id, received, pieceBytes, … } }`. The same file again gives the same upload, to go on from `received`, or `200` with `upload: null` when it is attached already. |
| `PUT` | `…/sliced/uploads/{uploadId}?offset=N` | The next piece, as the raw body: at most `pieceBytes` (8 MB), starting where the last one ended. `{ received }`. |
| `POST` | `…/sliced/uploads/{uploadId}` | All of it is there. `{ sliced }`. |

```bash
api=https://print.example/api/helper/requests/4/sliced
auth="x-request-token: $REQUEST_TOKEN"
sha() { shasum -a 256 "$1" | cut -d' ' -f1; }

up=$(curl -sf "$api" -H "$auth" -H 'content-type: application/json' -d "{
  \"filename\": \"part.goo\", \"size\": $(wc -c <part.goo),
  \"modelSha256\": \"$(sha part.stl)\", \"sha256\": \"$(sha part.goo)\" }")
id=$(jq -r '.upload.id // empty' <<<"$up")          # empty: attached already
if [ -n "$id" ]; then
  at=$(jq .upload.received <<<"$up"); piece=$(jq .upload.pieceBytes <<<"$up"); size=$(jq .upload.size <<<"$up")
  while [ "$at" -lt "$size" ]; do
    at=$(tail -c +$((at + 1)) part.goo | head -c "$piece" |
      curl -sf -X PUT "$api/uploads/$id?offset=$at" -H "$auth" --data-binary @- | jq .received) || exit 1
  done
  curl -sf -X POST "$api/uploads/$id" -H "$auth"
fi
```

- **`modelSha256` is the file you sliced.** Hash the one you had, not what `GET`
  says: if the ticket has another model by now, the answer is `409`.
- **A piece out of step** is `409` with `received`, which is where to go on. That
  is also how to find out whether a piece arrived when its answer did not.
- **The file is read to its end when you finish.** `422` if it is not the file
  you announced, or not a whole `.goo` of version 3.0, and it is removed.
- **A new file takes the place of the one before**, unchecked. `409` unless the
  ticket is `Accepted`, and while its print is being started. `507` when sliced
  files take all the room they may.

## The operator token

For a tool that an admin tells what to do: a slicing and printing helper on
their own machine. It approves, attaches, passes on what they saw at the printer,
starts, and follows the print. Off unless the instance sets `OPERATOR_TOKEN` — see
[A token for a printing tool](deployment.md#a-token-for-a-printing-tool). Without
it everything below is `404`. Without `PRINTER_ADDRESS` all but the first three rows
are. [Replays](#sending-a-replay) need a camera, and not a printer.

Two headers on every request: **`X-Operator-Token`**, and **`X-On-Behalf-Of`** with
the id of the admin who said so. An id that is not an active admin's is `403`. The
token is `401` outside `/api/operator`, and a session or the request token is `401`
inside.

| | | |
| --- | --- | --- |
| `GET` | `/api/operator/admins` | `{ admins: [{ id, name, email }] }`: whom it can act for. The only one without `X-On-Behalf-Of`. |
| `GET` | `/api/operator/requests/{id}` | `{ request, files }`: the ticket, and what `GET …/sliced` says. |
| `POST` | `…/{id}/approve` | `Requested` to `Accepted`, and no other step. `{ request, moved }`; `moved` is null when it was accepted already. |
| `GET` `POST` | `…/{id}/sliced`, `…/sliced/uploads/{uploadId}` | [Attach a sliced file](#attaching-a-sliced-file), as with the request token. |
| `POST` | `…/{id}/sliced/check` | An admin looked through that file: `{ "sha256": "…", "lookedThrough": true }`. |
| `POST` | `/api/operator/printer/ready` | An admin looked at the printer: `{ "plateEmpty": true, "resinReady": true, "tankReady": true, "confirmedAt": "…" }`. All four, and it starts nothing. |
| `POST` | `…/{id}/print` | Start that file: `{ "sha256": "…", "requestId": "…" }`. `202`, or `409` with why not. `GET` says how it goes; `start.taskId` is the printer's id for the print. |
| `POST` | `…/{id}/job` | A print that was sent from outside the site: `filename` on the printer, `modelSha256`, `sha256`, `taskId`, `layers`, `exposureS`, and optionally `layerHeightMm`, `bottomExposureS`, `bottomLayers`, `printSeconds`, `volumeMl`. A record; the ticket does not move. |
| `POST` | `/api/operator/prints` | The same for a plate that holds [several requests](#several-requests-on-one-plate). `{ print }`. |
| `POST` | `…/{id}/job/printing` | `{ "taskId": "…" }`. Printing, if the printer is printing it, and with it everything else on its plate. `{ job, moved }`. |
| `POST` | `…/{id}/job/finished` | `{ "taskId": "…" }`. `Printing` to `Delivery`, if the printer completed it. For a print started here too. `{ job, moved }`. |
| `POST` | `…/{id}/job/done` | An admin saw the print and it came out right: `{ "taskId": "…", "cameOutRight": true }`. `Delivery` to `Done`. `{ job, moved }`. |
| `POST` | `…/{id}/job/ended` | It failed or was cancelled: `{ "taskId": "…", "outcome": "failed", "reason": "Came off the plate" }`. Also after `job/finished`. `Printing` or `Delivery` back to `Accepted`. `{ job, moved }`. |

```bash
api=https://print.example/api/operator
op() { curl -sf "$api/$1" -H "x-operator-token: $OPERATOR_TOKEN" -H "x-on-behalf-of: $ADMIN_ID" "${@:2}"; }
say() { op "$1" -H 'content-type: application/json' -d "$2"; }

op requests/4/approve -X POST
say requests/4/sliced/check "{\"sha256\":\"$SHA\",\"lookedThrough\":true}"
# Once they have stood at the printer and said all three:
say printer/ready '{"plateEmpty":true,"resinReady":true,"tankReady":true,"confirmedAt":"2026-01-31T09:30:00-06:00"}'
# When they say start. Keep the id, and repeat it if no answer comes:
id=$(uuidgen); say requests/4/print "{\"sha256\":\"$SHA\",\"requestId\":\"$id\"}"
task=$(op requests/4/print | jq -r .start.taskId)     # once it prints
say requests/4/job/finished "{\"taskId\":\"$task\"}"   # once the printer has
# When they have it in their hand and say that it is good:
say requests/4/job/done "{\"taskId\":\"$task\",\"cameOutRight\":true}"
```

- **Asking twice is safe, but for `printer/ready`.** Under a `requestId` it has
  seen, the answer is that start, however it ended: `202` while it is under way and
  `200` after. To try again after a failure, take a new one. The others find what
  they did the first time and change nothing. `printer/ready` is a new look each
  time: it takes the place of the confirmation before it, with half an hour from
  its own `confirmedAt`. Once a start or a `job/printing` has used one, a look from
  before that is `409`.
- **`confirmedAt` is when they looked**, with a time zone. Refused when it is more
  than five minutes ago, so that a script cannot live on one look. The half hour
  counts from it. It is refused too when the printer began any print after it, or
  in the two minutes before, also one started at its own screen and stopped again.
  The printer is asked when, by its own clock, about every print it lists that was
  not there at an earlier look. If it does not say clearly, or lists more than 400
  of those, the look does not count, and an admin has to confirm on the ticket's
  page. All of that is asked again when the confirmation is used.
- **A print from outside needs a look as well.** Confirm the plate before sending
  the file. Once the printer has begun it, attach the record under its task id and
  ask for `job/printing`, within the half hour and **before anything else that has
  the app ask the printer**. The app cancels a confirmation as soon as it sees that
  the printer has printed, and until `job/printing` it does not know that this
  print is yours. Asking to start any ticket does that, and so do
  `printer/ready`, `job/finished` and `job/ended` for another print, and
  `job/printing` for another task. So does anything else printed in between. The
  ticket then has to be moved by hand.
- **`job/finished` is what the printer says.** This task, of this file, complete at
  its last layer, by its status or by the record it keeps. `409` while it still
  prints, when it was stopped or ended early, and when it reports another print and
  has no record of this one.
- **`job/done` is what a person says.** A printer reports a failed print as complete
  as well, so its word goes no further than `Delivery`. Send `cameOutRight` only
  when the admin named has seen this print. If it failed, that is `job/ended`, and
  after it `job/done` is refused.
- **`job/ended` takes the ticket back to `Accepted`**, from `Printing` or
  `Delivery`, and nothing else does. It is refused while the printer is printing
  that print or has it paused, whichever outcome is sent: a paused one may go on, so
  stop it at the printer first. A printer that is off, or has another print, is no
  obstacle. The next try needs a look at the plate of its own. After `job/finished`
  the site's sliced file may be gone, and then it has to be attached and checked
  again. The requester is told that there will be another try, and not the reason.
- **A record that was a mistake can be sent again.** Attach the same `taskId` with
  the right figures, or to the right ticket, and it is on that one alone. That goes
  for one that another print replaced as well. It does not once the printer was seen
  printing it, nor while it is attached to another ticket that is `Printing` or in
  `Delivery`: somebody may have moved that one by hand for this very print.
- **Each request that asks the printer opens a connection to it**, and it has few.
  Every ten seconds or more is often enough.
- **A field that is not in the table is `400`**, and so is one left out. Every
  refusal by a rule is on the audit log.

#### Several requests on one plate

Send the same fields as for `…/{id}/job`, with a `plate` in place of `modelSha256`:
every request that has a piece on it, its model's digest, and how many copies.

```bash
say printer/ready '{"plateEmpty":true,"resinReady":true,"tankReady":true,"confirmedAt":"2026-01-31T09:30:00-06:00"}'
# Send the file and start it. Once the printer has begun, under its own id for the print:
say prints "{\"taskId\":\"$task\",\"filename\":\"plate.goo\",\"sha256\":\"$SHA\",\"layers\":1200,\"exposureS\":2.5,\"plate\":[
  {\"request\":4,\"modelSha256\":\"$MODEL_4\",\"copies\":1},{\"request\":7,\"modelSha256\":\"$MODEL_7\",\"copies\":2}]}"
say requests/4/job/printing "{\"taskId\":\"$task\"}"    # 4 and 7, both
say requests/7/job/ended "{\"taskId\":\"$task\",\"outcome\":\"failed\",\"reason\":\"Came off the plate\"}"
say requests/4/job/finished "{\"taskId\":\"$task\"}"
say requests/4/job/done "{\"taskId\":\"$task\",\"cameOutRight\":true}"
```

- **They begin together.** `job/printing` for any one of them moves every one, on
  one look at the plate, or none. Attaching is all or none as well. A refusal says
  which ticket it is about, and is on the audit log for each.
- **They end one by one.** `job/finished`, `job/done` and `job/ended` are about the
  ticket in the path. `job.plate` in every answer has how the others stand.
- **A plate goes out of date.** When one of its requests has another file, or was
  withdrawn, declined or flagged, none of them moves. When one was attached to
  another print, the whole plate lost its place. Attach the print again with those
  that are left.
- **A ticket is on a plate once**, with all its copies. The copies are kept as they
  were given, and are not held against the quantity that was asked for.
- The site's own **Start print** is for one ticket.

A session can send a `requestId` as well, to `POST /api/stories/{id}/print`, with the
same effect: a name used before gives the start it was used for, `202` while that is
under way and `200` once it has ended. There it can be left out.

There is one thing that the look on the ticket's page does not catch. It has no
`confirmedAt`: it counts from the press of the button, and the printer is read right
then. **A print that was started and stopped again between somebody's look and their
press goes unnoticed.**

### Sending a replay

A short video of a whole print, for the tickets that were on the plate. Where there is
a `CAMERA_URL`; without one it is `404`.

| | | |
| --- | --- | --- |
| `POST` | `/api/operator/replays` | `{ "taskId": "…", "size": 18941641, "sha256": "…" }`. `201` with `upload: { id, received, pieceBytes }`, or `200` when that file is here already. |
| `PUT` | `/api/operator/replays/{id}?offset=0` | The next piece, `pieceBytes` at most. `409` has `received`: go on from there. |
| `POST` | `/api/operator/replays/{id}` | That was all. The file is checked, and can be watched. |
| `DELETE` | `/api/operator/replays/{id}` | Take it away, finished or not. |

```bash
size=$(wc -c < replay.mp4); sum=$(sha256sum replay.mp4 | cut -d' ' -f1)
open=$(op replays -H 'content-type: application/json' \
  -d "{\"taskId\":\"$task\",\"size\":$((size)),\"sha256\":\"$sum\"}")
id=$(jq -r '.upload.id // empty' <<<"$open"); step=$(jq -r '.upload.pieceBytes // 0' <<<"$open")
if [ -n "$id" ]; then
  for ((at = $(jq .upload.received <<<"$open"); at < size; at += step)); do
    tail -c +$((at + 1)) replay.mp4 | head -c "$step" |
      op "replays/$id?offset=$at" -X PUT -H 'content-type: application/octet-stream' --data-binary @-
  done
  op "replays/$id" -X POST
fi
```

- **The record of the print decides who may watch**: whoever may open one of the
  tickets on its plate. After the record was corrected, send the same file again and
  the replay goes by the new one. A ticket whose record goes has the replay no longer.
  One with no ticket left is removed, and an upload with none is `409` when you finish it.
- **The print has to be on record first**: started from the site, or
  attached with `prints` or `…/job`.
- **Without a `PRINTER_ADDRESS`** there are no such records. Then `taskId` is any name
  of yours for the print, and `"tickets": [4, 7]` has to name every ticket on the plate.
  One that is still `Requested`, or was declined, is refused. Elsewhere `tickets` is `400`.
- **One print has one replay.** Another file for the same `taskId` takes the place of
  the one before, once it is whole.
- It has to be an MP4 with one H.264 picture track, no sound and a length. Anything
  else is `422` and is removed. An upload that is not finished within a day is too.

## Errors

One shape, everywhere, and the message is written for a person:

```json
{ "error": "PPP-104 is already printing — ask Ruben instead." }
```

| | |
| --- | --- |
| `400` | The request did not parse, or a field failed validation. |
| `401` | No session, or the account has been suspended. Under `/api/helper`, no request token or the wrong one. |
| `403` | Authenticated, but not allowed — or a foreign `Origin` on a write. |
| `404` | No such thing, **or** not one you may see. |
| `409` | Real, yours, and not in a state where that makes sense. |
| `413` `422` | Upload too large, or not an acceptable model. |
| `500` | Our fault. The message never carries detail — no stack, no query. |

`500` bodies are deliberately uninformative. The detail is in the server log,
where it belongs.

## Paging

`GET /api/stories` returns at most 25 by default (100 maximum) and a
`nextCursor`. Feed it back as `?before=`:

```bash
curl -s "https://print.example/api/stories?status=Printing&limit=50" \
  -H "authorization: Bearer $TOKEN"
```

A cursor rather than an offset, because a ticket created mid-page makes
`skip`/`take` repeat a row or drop one. `status` may be repeated
(`?status=Requested&status=Printing`) or comma-separated.

## Where the rules actually live

Both front doors — the server-rendered forms and these endpoints — call
[`src/lib/stories.ts`](../src/lib/stories.ts). Who may move a ticket, from
which state, who gets told and what goes in the audit trail is decided there
and nowhere else, so the API cannot quietly enforce less than the UI does.
`npm run verify:api` drives the JSON surface against every rule
`npm run verify:queue` drives through the forms.

The boundary itself — 401 vs 403, the Origin check, and the list of fields that
may go on the wire — is [`src/lib/api.ts`](../src/lib/api.ts). Nothing spreads
a database row into a response: every field is named, which is why adding a
column tomorrow cannot leak it.

## The document, and the console

`/api/openapi.json` is OpenAPI 3.1, assembled per request from two halves: the
app's own paths, and Better Auth's, generated by the library so they cannot
drift when a plugin is added. Request bodies are converted from the same Zod
schemas the handlers validate with, so the document cannot promise a rule the
server does not enforce.

Both it and `/docs` need a session. They describe an invite-only tool to the
people already inside it, and an unauthenticated endpoint is not the place to
publish a map of your authority model.

Swagger UI is **vendored, not loaded from a CDN** —
`npm run vendor:swagger` copies it out of `node_modules` into `public/docs/`,
which `predev` and `prebuild` run for you. Three reasons: the app's
`script-src 'self'` would refuse a CDN, a deployment on an isolated VLAN has no
outbound internet, and a CDN is a third party in the request path of a tool
that is otherwise entirely first-party.

Generating a client is the usual thing:

```bash
curl -s https://print.example/api/openapi.json -H "authorization: Bearer $TOKEN" > openapi.json
npx @openapitools/openapi-generator-cli generate -i openapi.json -g typescript-fetch -o ./client
```

## What is not here

- **No webhooks.** Nothing calls *you*. If you want to know when a ticket moves,
  poll `/api/notifications`.
- **No bulk endpoints.** Five people and one printer; a loop is fine.
- **No API keys, scopes or service accounts**, beyond the one
  [request token](#the-request-token). Every other call is made *as* a person,
  and the audit trail names them. That is the property worth keeping, which is
  why the token has a name of its own there rather than borrowing somebody's.
- **No CORS headers.** The API is same-origin, and a bearer token from another
  origin cannot get past the preflight. Fetching it from a page you host
  elsewhere is not a supported thing to do.
